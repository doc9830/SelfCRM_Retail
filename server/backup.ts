import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { deflateRawSync } from 'node:zlib'
import { readMeta } from './db.js'

// Резервная копия базы в ZIP. Снимок делается командой VACUUM INTO: SQLite
// сам собирает согласованную копию с учётом журнала WAL, поэтому приложение
// не нужно останавливать, а пользователи не теряют текущие операции.
// В архив попадают только файл базы и короткий манифест.

interface ZipEntry {
  name: string
  data: Buffer
  date: Date
}

let crcTable: Uint32Array | null = null

function makeCrcTable(): Uint32Array {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let value = i
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[i] = value >>> 0
  }
  return table
}

export function crc32(data: Buffer): number {
  if (!crcTable) crcTable = makeCrcTable()
  let value = 0xffffffff
  for (const byte of data) {
    value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8)
  }
  return (value ^ 0xffffffff) >>> 0
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear())
  return {
    time:
      (date.getHours() << 11) |
      (date.getMinutes() << 5) |
      Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

// Минимальный ZIP-писатель без внешних зависимостей. Файлов всего два,
// поэтому central directory собирается в памяти целиком.
function buildZip(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const compressed = deflateRawSync(entry.data)
    const checksum = crc32(entry.data)
    const stamp = dosDateTime(entry.date)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // имена в UTF-8
    local.writeUInt16LE(8, 8) // deflate
    local.writeUInt16LE(stamp.time, 10)
    local.writeUInt16LE(stamp.date, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, name, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(stamp.time, 12)
    central.writeUInt16LE(stamp.date, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)

    offset += local.length + name.length + compressed.length
  }

  const centralDirectory = Buffer.concat(centralParts)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralDirectory, end])
}

function stampForFile(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(
    date.getHours(),
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function tableCount(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as
    | { count: number }
    | undefined
  return Number(row?.count ?? 0)
}

export interface BackupArchive {
  filename: string
  buffer: Buffer
}

export interface BackupScheduleOptions {
  dir: string
  // 0 отключает автоматические копии (например, если бэкапом занимается
  // внешняя система).
  intervalHours: number
  keep: number
  log?: (message: string) => void
}

const BACKUP_FILE = /^selfcrm-retail-backup-\d{4}-\d{2}-\d{2}-\d{6}\.zip$/

// Автоматическая копия пишется в каталог данных и переживает пересборку
// контейнера. VACUUM INTO уже делает согласованный снимок, поэтому
// останавливать приложение не требуется.
export function saveBackupArchive(db: DatabaseSync, dir: string): string {
  const archive = createBackupArchive(db)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, archive.filename)
  writeFileSync(path, archive.buffer)
  return path
}

// Оставляем последние keep архивов. Ручные .db-копии и другие файлы не
// трогаем: скрипт восстановления может хранить рядом свои материалы.
export function pruneBackupArchives(dir: string, keep: number): string[] {
  if (keep < 1) return []
  let files: string[] = []
  try {
    files = readdirSync(dir).filter((name) => BACKUP_FILE.test(name))
  } catch {
    return []
  }
  const sorted = files
    .map((name) => {
      const path = join(dir, name)
      return { name, path, mtime: statSync(path).mtimeMs }
    })
    .sort((a, b) => b.mtime - a.mtime)
  const removed: string[] = []
  for (const file of sorted.slice(keep)) {
    try {
      unlinkSync(file.path)
      removed.push(file.name)
    } catch {
      // Недоступный файл не должен мешать резервному копированию.
    }
  }
  return removed
}

function latestBackupAgeMs(dir: string): number | null {
  try {
    const files = readdirSync(dir).filter((name) => BACKUP_FILE.test(name))
    if (files.length === 0) return null
    const latest = Math.max(...files.map((name) => statSync(join(dir, name)).mtimeMs))
    return Date.now() - latest
  } catch {
    return null
  }
}

// Планировщик живёт в том же процессе, что и API: отдельный cron в контейнере
// не нужен. Первая проверка откладывается, чтобы не задерживать запуск, и
// пропускается, если свежая копия уже есть — частые перезапуски не создают
// десятки одинаковых архивов.
export function startBackupScheduler(
  db: DatabaseSync,
  options: BackupScheduleOptions,
): () => void {
  const log = options.log ?? ((message) => console.log(message))
  if (options.intervalHours <= 0) {
    log('[backup] автоматические копии отключены')
    return () => {}
  }
  const intervalMs = options.intervalHours * 60 * 60 * 1000
  const run = () => {
    try {
      const age = latestBackupAgeMs(options.dir)
      if (age !== null && age < intervalMs) return
      const path = saveBackupArchive(db, options.dir)
      const removed = pruneBackupArchives(options.dir, options.keep)
      log(`[backup] создана копия ${path}`)
      if (removed.length > 0) log(`[backup] удалены старые копии: ${removed.join(', ')}`)
    } catch (error) {
      log(`[backup] не удалось создать копию: ${error instanceof Error ? error.message : error}`)
    }
  }

  const initial = setTimeout(run, 30_000)
  const timer = setInterval(run, intervalMs)
  initial.unref()
  timer.unref()
  return () => {
    clearTimeout(initial)
    clearInterval(timer)
  }
}

export function createBackupArchive(db: DatabaseSync): BackupArchive {
  const createdAt = new Date()
  const stamp = stampForFile(createdAt)
  const workDir = mkdtempSync(join(tmpdir(), 'selfcrm-backup-'))
  const snapshotPath = join(workDir, 'snapshot.db')

  try {
    // Путь создаётся нами и не содержит кавычек; экранирование всё равно
    // оставляем, чтобы правило было безопасным при будущих изменениях.
    db.exec(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`)
    const database = readFileSync(snapshotPath)
    const manifest = Buffer.from(
      JSON.stringify(
        {
          application: 'SelfCRM Retail',
          createdAt: createdAt.toISOString(),
          database: `selfcrm-retail-${stamp}.db`,
          schemaVersion: readMeta(db, 'schema_version') ?? '',
          counts: {
            users: tableCount(db, 'users'),
            points: tableCount(db, 'points'),
            products: tableCount(db, 'products'),
            documents: tableCount(db, 'documents'),
            sales: tableCount(db, 'sales'),
            salePayments: tableCount(db, 'sale_payments'),
            customers: tableCount(db, 'customers'),
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    return {
      filename: `selfcrm-retail-backup-${stamp}.zip`,
      buffer: buildZip([
        {
          name: `selfcrm-retail-${stamp}.db`,
          data: database,
          date: createdAt,
        },
        {
          name: 'manifest.json',
          data: manifest,
          date: createdAt,
        },
      ]),
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
