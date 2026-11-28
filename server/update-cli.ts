import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { APP_VERSION, SCHEMA_VERSION } from '../shared/version.js'
import { saveBackupArchive } from './backup.js'
import { openDatabase, readMeta } from './db.js'
import { loadConfig } from './env.js'
import { parseBackupArchive } from './restore.js'

// Служебные команды для host-updater. Они запускаются в новом образе до
// старта приложения, поэтому не импортируют Express и не открывают порты.
// Формат вывода — одна JSON-строка, чтобы shell/Python могли разобрать
// результат без хрупкого grep по русскому тексту.

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function readSchema(file: string): number {
  if (!existsSync(file)) return 0
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const value = readMeta(db, 'schema_version')
    const version = Number(value ?? 0)
    return Number.isFinite(version) && version >= 0 ? Math.trunc(version) : 0
  } catch {
    // Пустая/повреждённая база: preflight всё равно покажет 0, а migrate
    // создаст схему. Не скрываем это, но и не падаем на чтении meta.
    return 0
  } finally {
    db.close()
  }
}

function assertNotNewer(schema: number, file: string): void {
  if (schema > SCHEMA_VERSION) {
    fail(
      `База ${file} создана более новой версией SelfCRM Retail ` +
        `(схема ${schema}, этот образ поддерживает ${SCHEMA_VERSION}). ` +
        'Обновляйтесь на версию не ниже той, которая создала базу.',
    )
  }
}

function freeMegabytes(dir: string): number {
  try {
    const stats = statfsSync(dir)
    return Math.floor((Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024))
  } catch {
    return -1
  }
}

function preflight(): void {
  const config = loadConfig()
  mkdirSync(config.dataDir, { recursive: true })
  const schema = readSchema(config.dbFile)
  assertNotNewer(schema, config.dbFile)
  const freeMb = freeMegabytes(config.dataDir)
  const minimum = config.updateMinFreeMb ?? 512
  if (freeMb >= 0 && freeMb < minimum) {
    fail(`Недостаточно свободного места: ${freeMb} МБ, нужно не меньше ${minimum} МБ.`)
  }
  console.log(
    JSON.stringify({
      ok: true,
      appVersion: APP_VERSION,
      schemaVersion: schema,
      appSchemaVersion: SCHEMA_VERSION,
      dbFile: config.dbFile,
      freeMb,
      backupDir: config.backupDir,
    }),
  )
}

function backup(): void {
  const config = loadConfig()
  if (!existsSync(config.dbFile)) fail(`База не найдена: ${config.dbFile}`)
  mkdirSync(config.backupDir, { recursive: true })
  const db = new DatabaseSync(config.dbFile)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    // Важно: НЕ вызываем openDatabase(), иначе схема мигрирует до снятия
    // резервной копии. VACUUM INTO читает базу в её текущем виде.
    const path = saveBackupArchive(db, config.backupDir)
    console.log(JSON.stringify({ ok: true, path }))
  } finally {
    db.close()
  }
}

function migrate(): void {
  const config = loadConfig()
  const before = readSchema(config.dbFile)
  assertNotNewer(before, config.dbFile)
  const db = openDatabase(config.dbFile)
  try {
    const after = Number(readMeta(db, 'schema_version') ?? 0)
    console.log(
      JSON.stringify({
        ok: true,
        before,
        after,
        appSchemaVersion: SCHEMA_VERSION,
        dbFile: config.dbFile,
      }),
    )
  } finally {
    db.close()
  }
}

// Аварийный откат базы из ZIP-копии, снятой перед обновлением. Приложение
// должно быть остановлено: файл заменяется целиком, WAL/SHM удаляются.
function restoreBackup(fileArg: string | undefined): void {
  if (!fileArg) fail('Укажите путь к ZIP-архиву: update-cli restore-backup <file.zip>')
  const archiveFile = resolve(fileArg)
  if (!existsSync(archiveFile)) fail(`Архив не найден: ${archiveFile}`)
  const config = loadConfig()
  const parsed = parseBackupArchive(readFileSync(archiveFile))
  mkdirSync(config.dataDir, { recursive: true })
  const temporary = `${config.dbFile}.restore-${process.pid}`
  writeFileSync(temporary, parsed.database, { mode: 0o600 })
  renameSync(temporary, config.dbFile)
  for (const suffix of ['-wal', '-shm']) {
    try {
      unlinkSync(`${config.dbFile}${suffix}`)
    } catch {
      // Файла может не быть — это нормально.
    }
  }
  const restored = new DatabaseSync(config.dbFile)
  let schemaVersion = 0
  try {
    schemaVersion = Number(readMeta(restored, 'schema_version') ?? 0)
  } finally {
    restored.close()
  }
  console.log(
    JSON.stringify({
      ok: true,
      dbFile: config.dbFile,
      database: parsed.databaseName,
      schemaVersion,
    }),
  )
}

function printHelp(): void {
  console.log(`
SelfCRM Retail — служебные команды обновления

  update-cli preflight             проверить совместимость базы и свободное место
  update-cli backup                снять ZIP-копию базы до миграции
  update-cli migrate               применить миграции схемы
  update-cli restore-backup FILE   восстановить базу из ZIP (приложение остановлено)
  update-cli schema                показать версию схемы в файле базы

Команды вызываются из образа контейнера:
  docker run --rm -v "$PWD/data:/data" IMAGE node server-dist/server/update-cli.js preflight
`)
}

const [command, argument] = process.argv.slice(2)
try {
  switch (command) {
    case 'preflight':
      preflight()
      break
    case 'backup':
      backup()
      break
    case 'migrate':
      migrate()
      break
    case 'restore-backup':
      restoreBackup(argument)
      break
    case 'schema': {
      const config = loadConfig()
      console.log(JSON.stringify({ schemaVersion: readSchema(config.dbFile), dbFile: config.dbFile }))
      break
    }
    case '--help':
    case '-h':
    case undefined:
      printHelp()
      break
    default:
      fail(`Неизвестная команда: ${command}`)
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
