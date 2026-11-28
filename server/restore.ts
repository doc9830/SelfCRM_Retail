import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { finished } from 'node:stream/promises'
import { inflateRawSync } from 'node:zlib'
import { createSession, type CreatedSession } from './auth.js'
import { crc32 } from './backup.js'
import { openDatabase, readMeta, SCHEMA_VERSION } from './db.js'
import type { UserRecord } from './users.js'
import { HttpError, badRequest, nowIso, uid } from './util.js'

// Восстановление из ZIP-копии, скачанной в «Настройки → Резервная копия».
// Архив проверяется до замены базы, текущая база сохраняется отдельным
// снимком, а новое соединение подставляется в работающее приложение.
// Пароли, сессии и клиентские данные не покидают сервер: наружу отдаётся
// только сводка.

export const MAX_RESTORE_ARCHIVE_BYTES = 128 * 1024 * 1024
const MAX_DATABASE_BYTES = 512 * 1024 * 1024
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_ZIP_ENTRIES = 16

export interface BackupCounts {
  users: number
  points: number
  products: number
  documents: number
  sales: number
  salePayments: number
  customers: number
}

export interface BackupManifest {
  application: string
  createdAt: string
  schemaVersion: number
  counts: BackupCounts
}

export interface RestoredDatabaseInfo {
  schemaVersion: number
  counts: BackupCounts
}

export interface RestoreResult extends RestoredDatabaseInfo {
  createdAt: string
  safetyBackup: string
  accessLogin: string
  accessAdjusted: boolean
  session: CreatedSession
}

export interface RestoreOptions {
  database: DatabaseSync
  databaseFile: string
  archiveFile: string
  backupDir: string
  currentUser: UserRecord
  replaceDatabase: (next: DatabaseSync) => void
}

interface ZipEntry {
  name: string
  data: Buffer
}

const EMPTY_COUNTS: BackupCounts = {
  users: 0,
  points: 0,
  products: 0,
  documents: 0,
  sales: 0,
  salePayments: 0,
  customers: 0,
}

function normalizeCounts(value: unknown): BackupCounts {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...EMPTY_COUNTS }
  const source = value as Record<string, unknown>
  const count = (key: keyof BackupCounts): number => {
    const number = Number(source[key])
    return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : 0
  }
  return {
    users: count('users'),
    points: count('points'),
    products: count('products'),
    documents: count('documents'),
    sales: count('sales'),
    salePayments: count('salePayments'),
    customers: count('customers'),
  }
}
// Читаем local headers, а не central directory: свой архив пишется именно так,
// и для двух файлов это проще. Флаг 0x0008 (размер после данных) не
// поддерживается — наш архиватор его не использует, а неизвестный формат
// лучше отклонить, чем угадывать границы файлов.
function readZipEntries(buffer: Buffer): ZipEntry[] {
  const entries: ZipEntry[] = []
  let offset = 0
  let entryCount = 0

  while (offset + 4 <= buffer.length) {
    const signature = buffer.readUInt32LE(offset)
    if (signature === 0x02014b50 || signature === 0x06054b50) break
    if (signature !== 0x04034b50) {
      throw badRequest('Файл не похож на ZIP-архив SelfCRM Retail')
    }
    if (offset + 30 > buffer.length) throw badRequest('Архив обрывается в заголовке файла')

    const flags = buffer.readUInt16LE(offset + 6)
    const method = buffer.readUInt16LE(offset + 8)
    const checksum = buffer.readUInt32LE(offset + 14)
    const compressedSize = buffer.readUInt32LE(offset + 18)
    const size = buffer.readUInt32LE(offset + 22)
    const nameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const dataStart = nameStart + nameLength + extraLength

    if (flags & 0x0001) throw badRequest('Архив защищён паролем — такие копии не поддерживаются')
    if (flags & 0x0008) throw badRequest('Архив использует неподдерживаемый формат ZIP')
    if (compressedSize === 0xffffffff || size === 0xffffffff) {
      throw badRequest('Архив ZIP64 не поддерживается: создайте копию в SelfCRM Retail')
    }
    if (nameLength === 0 || dataStart + compressedSize > buffer.length) {
      throw badRequest('Архив повреждён: не удалось прочитать файл')
    }

    const name = buffer.subarray(nameStart, nameStart + nameLength).toString('utf8')
    if (
      !name ||
      name.includes('/') ||
      name.includes('\\') ||
      name.includes('\0') ||
      name === '.' ||
      name === '..'
    ) {
      throw badRequest('В архиве недопустимое имя файла')
    }

    entryCount += 1
    if (entryCount > MAX_ZIP_ENTRIES) {
      throw badRequest('В архиве слишком много файлов для копии SelfCRM Retail')
    }

    const compressed = buffer.subarray(dataStart, dataStart + compressedSize)
    const wanted = name === 'manifest.json' || name.toLowerCase().endsWith('.db')
    if (wanted) {
      if (size > MAX_DATABASE_BYTES) throw badRequest('Файл базы в архиве слишком большой')
      let data: Buffer
      if (method === 0) {
        data = Buffer.from(compressed)
      } else if (method === 8) {
        try {
          data = inflateRawSync(compressed, {
            maxOutputLength:
              name === 'manifest.json' ? MAX_MANIFEST_BYTES : MAX_DATABASE_BYTES,
          })
        } catch {
          throw badRequest('Не удалось распаковать архив: файл повреждён или слишком большой')
        }
      } else {
        throw badRequest('Архив использует неподдерживаемый метод сжатия')
      }
      if (data.length !== size) throw badRequest('Архив повреждён: неверный размер файла')
      if (crc32(data) !== checksum) throw badRequest('Архив повреждён: не совпала контрольная сумма')
      if (name === 'manifest.json' && data.length > MAX_MANIFEST_BYTES) {
        throw badRequest('Манифест копии слишком большой')
      }
      entries.push({ name, data })
    }

    offset = dataStart + compressedSize
  }

  return entries
}

export function parseBackupArchive(buffer: Buffer): {
  manifest: BackupManifest
  database: Buffer
  databaseName: string
} {
  if (buffer.length === 0) throw badRequest('Архив пуст')
  if (buffer.length > MAX_RESTORE_ARCHIVE_BYTES) {
    throw new HttpError(413, 'Архив больше 128 МБ — загрузите копию меньшего размера')
  }

  const entries = readZipEntries(buffer)
  const manifestEntries = entries.filter((entry) => entry.name === 'manifest.json')
  const databaseEntries = entries.filter((entry) => entry.name.toLowerCase().endsWith('.db'))
  if (manifestEntries.length === 0) {
    throw badRequest('В архиве нет manifest.json — это не копия SelfCRM Retail')
  }
  if (manifestEntries.length > 1) {
    throw badRequest('В архиве несколько manifest.json — копия неоднозначна')
  }
  if (databaseEntries.length === 0) throw badRequest('В архиве нет файла базы данных')
  if (databaseEntries.length > 1) {
    throw badRequest('В архиве несколько файлов базы — неясно, какой восстанавливать')
  }

  const manifestEntry = manifestEntries[0]

  let raw: unknown
  try {
    raw = JSON.parse(manifestEntry.data.toString('utf8'))
  } catch {
    throw badRequest('Манифест копии повреждён: это не JSON')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest('Манифест копии имеет неверный формат')
  }
  const manifest = raw as Record<string, unknown>
  if (manifest.application !== 'SelfCRM Retail') {
    throw badRequest('Архив создан другой программой, а не SelfCRM Retail')
  }
  const schemaVersion = Number(manifest.schemaVersion)
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
    throw badRequest('В манифесте не указана версия схемы базы')
  }
  if (schemaVersion > SCHEMA_VERSION) {
    throw badRequest(
      `Копия создана более новой версией SelfCRM Retail (схема ${schemaVersion}, поддерживается ${SCHEMA_VERSION}). Сначала обновите приложение`,
    )
  }

  const databaseEntry = databaseEntries[0]
  if (
    databaseEntry.data.length < 100 ||
    databaseEntry.data.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0'
  ) {
    throw badRequest('Файл в архиве не является базой SQLite')
  }

  return {
    manifest: {
      application: 'SelfCRM Retail',
      createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : '',
      schemaVersion,
      counts: normalizeCounts(manifest.counts),
    },
    database: databaseEntry.data,
    databaseName: databaseEntry.name,
  }
}

export function readBackupArchive(archiveFile: string): ReturnType<typeof parseBackupArchive> {
  let size = 0
  try {
    size = statSync(archiveFile).size
  } catch {
    throw badRequest('Загруженный архив не найден')
  }
  if (size === 0) throw badRequest('Загруженный архив пуст')
  if (size > MAX_RESTORE_ARCHIVE_BYTES) {
    throw new HttpError(413, 'Архив больше 128 МБ — загрузите копию меньшего размера')
  }
  return parseBackupArchive(readFileSync(archiveFile))
}

function countTable(db: DatabaseSync, table: string): number {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as
      | { count: number }
      | undefined
    return Number(row?.count ?? 0)
  } catch {
    return 0
  }
}

function tableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    name: string
  }>
  return new Set(rows.map((row) => String(row.name)))
}

// Проверка идёт на отдельном read-only соединении до закрытия рабочей базы.
// Если архив битый или это база другой программы, текущие данные вообще
// не трогаются.
export function validateBackupDatabase(
  databaseFile: string,
  manifest: BackupManifest,
): RestoredDatabaseInfo {
  const candidate = new DatabaseSync(databaseFile, { readOnly: true })
  try {
    // Проверяемая база может быть чужой: не даём её схеме вызывать
    // потенциально небезопасные функции SQLite.
    candidate.exec('PRAGMA trusted_schema = OFF')
    const integrity = candidate.prepare('PRAGMA integrity_check').all() as Array<
      Record<string, unknown>
    >
    const first = integrity[0] ? Object.values(integrity[0])[0] : null
    if (first !== 'ok') {
      throw badRequest(`Файл базы повреждён: ${String(first ?? 'integrity_check не прошёл')}`)
    }
    const foreignKeys = candidate.prepare('PRAGMA foreign_key_check').all() as unknown[]
    if (foreignKeys.length > 0) {
      throw badRequest('В файле базы нарушены связи между таблицами')
    }

    const tables = tableNames(candidate)
    for (const required of ['meta', 'users', 'sessions', 'points', 'warehouses', 'products']) {
      if (!tables.has(required)) {
        throw badRequest(`В файле базы нет таблицы «${required}» — это не база SelfCRM Retail`)
      }
    }

    const schemaVersion = Number(readMeta(candidate, 'schema_version') ?? '0')
    if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
      throw badRequest('В базе не указана версия схемы')
    }
    if (schemaVersion > SCHEMA_VERSION) {
      throw badRequest(
        `База создана более новой версией SelfCRM Retail (схема ${schemaVersion}, поддерживается ${SCHEMA_VERSION})`,
      )
    }
    if (manifest.schemaVersion > SCHEMA_VERSION) {
      throw badRequest('Манифест копии создан более новой версией приложения')
    }

    const admins = candidate
      .prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND active = 1")
      .get() as { count: number } | undefined
    if (Number(admins?.count ?? 0) < 1) {
      throw badRequest('В копии нет активного администратора')
    }

    return {
      schemaVersion,
      counts: {
        users: countTable(candidate, 'users'),
        points: countTable(candidate, 'points'),
        products: countTable(candidate, 'products'),
        documents: countTable(candidate, 'documents'),
        sales: countTable(candidate, 'sales'),
        salePayments: countTable(candidate, 'sale_payments'),
        customers: countTable(candidate, 'customers'),
      },
    }
  } finally {
    candidate.close()
  }
}

function removeSidecars(databaseFile: string): void {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      unlinkSync(`${databaseFile}${suffix}`)
    } catch {
      // Файла может не быть — это нормально.
    }
  }
}

function replaceFile(source: string, target: string): void {
  try {
    renameSync(source, target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // На Windows rename не перезаписывает существующий файл. Старая база
    // уже закрыта, а страховочная копия лежит рядом, поэтому замена безопасна.
    if (code === 'EEXIST' || code === 'EPERM') {
      unlinkSync(target)
      renameSync(source, target)
      return
    }
    throw error
  }
}

function safetyBackupName(date: Date): string {
  return `selfcrm-retail-before-restore-${date.toISOString().replace(/[:.]/g, '-')}.db`
}

// В восстановленной базе может не быть текущего администратора (копия с
// другого сервера). Сохраняем ему доступ: если UUID совпал — обновляем эту
// учётную запись, иначе добавляем отдельного администратора. Пароль берём
// из текущего соединения, чтобы после восстановления не потерять вход.
function ensureRecoveryAccess(
  db: DatabaseSync,
  currentUser: UserRecord,
): { userId: string; login: string; adjusted: boolean } {
  const existing = db.prepare('SELECT id, login FROM users WHERE id = ?').get(currentUser.id) as
    | { id: string; login: string }
    | undefined

  if (existing) {
    db.prepare(
      `UPDATE users
       SET name = ?, password = ?, role = 'admin', permissions = ?, active = 1
       WHERE id = ?`,
    ).run(
      currentUser.name,
      currentUser.password,
      JSON.stringify(currentUser.permissions),
      currentUser.id,
    )
    return {
      userId: currentUser.id,
      login: String(existing.login),
      adjusted: false,
    }
  }

  let login = currentUser.login
  let adjusted = false
  if (db.prepare('SELECT 1 FROM users WHERE login = ?').get(login)) {
    adjusted = true
    const base = currentUser.login
    for (let index = 2; index < 1000; index += 1) {
      const suffix = `-r${index}`
      const candidate = `${base.slice(0, Math.max(3, 32 - suffix.length))}${suffix}`
      if (!db.prepare('SELECT 1 FROM users WHERE login = ?').get(candidate)) {
        login = candidate
        break
      }
    }
  }

  const userId = uid()
  db.prepare(
    `INSERT INTO users (id, login, name, password, role, permissions, active, created_at)
     VALUES (?, ?, ?, ?, 'admin', ?, 1, ?)`,
  ).run(
    userId,
    login,
    currentUser.name,
    currentUser.password,
    JSON.stringify(currentUser.permissions),
    nowIso(),
  )
  return { userId, login, adjusted }
}

export function restoreDatabaseArchive(options: RestoreOptions): RestoreResult {
  if (options.databaseFile === ':memory:') {
    throw new HttpError(500, 'Восстановление недоступно для временной базы')
  }

  const archive = readBackupArchive(options.archiveFile)
  const workDir = mkdtempSync(join(dirname(options.databaseFile), '.selfcrm-restore-'))
  const stagedFile = join(workDir, 'restored.db')
  let safetyFile = ''

  try {
    writeFileSync(stagedFile, archive.database, { flag: 'wx' })
    const restored = validateBackupDatabase(stagedFile, archive.manifest)

    mkdirSync(options.backupDir, { recursive: true })
    const stamp = safetyBackupName(new Date())
    safetyFile = join(
      options.backupDir,
      existsSync(join(options.backupDir, stamp))
        ? `${basename(stamp, '.db')}-${uid().slice(0, 8)}.db`
        : stamp,
    )
    // Согласованный снимок текущей базы. Он остаётся на диске и после
    // успешного восстановления — это ручной откат одной командой.
    options.database.exec(`VACUUM INTO '${safetyFile.replace(/'/g, "''")}'`)

    let next: DatabaseSync | null = null
    let databaseClosed = false
    try {
      try {
        options.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        // Если checkpoint не удался, close всё равно завершит соединение;
        // страховочный снимок уже снят через VACUUM INTO.
      }
      try {
        options.database.close()
        databaseClosed = true
      } catch (closeError) {
        throw new HttpError(
          500,
          `Не удалось закрыть текущее соединение с базой: ${
            closeError instanceof Error ? closeError.message : String(closeError)
          }. Данные не изменены — перезапустите приложение`,
        )
      }
      replaceFile(stagedFile, options.databaseFile)
      removeSidecars(options.databaseFile)

      next = openDatabase(options.databaseFile)
      const access = ensureRecoveryAccess(next, options.currentUser)
      next.prepare('DELETE FROM sessions').run()
      const session = createSession(next, access.userId)
      const usersRow = next.prepare('SELECT COUNT(*) AS count FROM users').get() as {
        count: number
      }
      const counts = { ...restored.counts, users: Number(usersRow.count) }
      options.replaceDatabase(next)
      next = null

      return {
        ...restored,
        counts,
        createdAt: archive.manifest.createdAt,
        safetyBackup: safetyFile,
        accessLogin: access.login,
        accessAdjusted: access.adjusted,
        session,
      }
    } catch (error) {
      // Соединение не закрылось — файл базы не тронут, откатывать нечего.
      if (!databaseClosed) {
        throw error instanceof HttpError
          ? error
          : new HttpError(
              500,
              `Не удалось подготовить восстановление: ${
                error instanceof Error ? error.message : String(error)
              }. Данные не изменены`,
            )
      }
      // Возвращаем страховочный снимок на место, чтобы сервер не остался
      // без базы. Он же остаётся в restore-backups для ручного разбора.
      try {
        if (next) next.close()
      } catch {
        // Соединение могло не открыться.
      }
      try {
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          try {
            unlinkSync(`${options.databaseFile}${suffix}`)
          } catch {
            // Файла уже нет.
          }
        }
        copyFileSync(safetyFile, options.databaseFile)
        removeSidecars(options.databaseFile)
        const recovered = openDatabase(options.databaseFile)
        options.replaceDatabase(recovered)
      } catch (rollbackError) {
        throw new HttpError(
          500,
          `Не удалось восстановить базу и вернуть прежнюю. Страховочная копия: ${safetyFile}. Ошибка отката: ${
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
          }`,
        )
      }
      if (error instanceof HttpError) throw error
      throw new HttpError(
        500,
        `Не удалось заменить базу: ${
          error instanceof Error ? error.message : String(error)
        }. Прежняя база возвращена, страховочная копия: ${safetyFile}`,
      )
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

// Сохраняем загруженный архив на диск потоком: держать 128 МБ в памяти
// рядом с распакованной базой не нужно.
export async function receiveArchiveUpload(
  request: IncomingMessage,
  destination: string,
  limit = MAX_RESTORE_ARCHIVE_BYTES,
): Promise<number> {
  const announced = Number(request.headers['content-length'])
  if (Number.isFinite(announced) && announced > limit) {
    throw new HttpError(413, 'Архив больше 128 МБ — загрузите копию меньшего размера')
  }
  const stream = createWriteStream(destination, { flags: 'wx' })
  let writeError: Error | null = null
  stream.on('error', (error) => {
    writeError = error
  })
  let total = 0
  try {
    for await (const chunk of request) {
      if (writeError) throw writeError
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buffer.length
      if (total > limit) {
        throw new HttpError(413, 'Архив больше 128 МБ — загрузите копию меньшего размера')
      }
      if (!stream.write(buffer)) {
        await new Promise<void>((resolve, reject) => {
          stream.once('drain', resolve)
          stream.once('error', reject)
        })
      }
    }
    if (writeError) throw writeError
    if (total === 0) throw badRequest('Выберите ZIP-архив резервной копии')
    stream.end()
    await finished(stream)
    return total
  } catch (error) {
    stream.destroy()
    throw error
  }
}

