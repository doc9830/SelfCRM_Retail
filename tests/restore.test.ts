import { afterEach, describe, expect, it } from 'vitest'
import express from 'express'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createApiRouter } from '../server/api.js'
import { LoginLimiter, SESSION_COOKIE, createSession } from '../server/auth.js'
import { createBackupArchive } from '../server/backup.js'
import { openDatabase, openDatabaseHandle } from '../server/db.js'
import type { ServerConfig } from '../server/env.js'
import {
  parseBackupArchive,
  restoreDatabaseArchive,
  validateBackupDatabase,
} from '../server/restore.js'
import { runSetup } from '../server/setup.js'
import { createProduct, listPoints } from '../server/store.js'
import { getUserByLogin } from '../server/users.js'

// Восстановление проверяется на настоящих файлах: архив, отдельная база-
// источник и рабочая база, которую заменяем через handle. Так тест ловит
// ошибки закрытия SQLite и подмены соединения, которые не видны на :memory:.

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'selfcrm-restore-test-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // На Windows файл может быть ещё занят — временный каталог не критичен.
    }
  }
})

function buildDatabase(file: string, login: string, password: string, productName: string) {
  const db = openDatabase(file)
  const admin = runSetup(db, {
    adminName: `Администратор ${login}`,
    adminLogin: login,
    adminPassword: password,
    pointName: `Точка ${login}`,
  })
  const point = listPoints(db)[0]
  const product = createProduct(db, {
    name: productName,
    sku: `SKU-${login}`,
    unit: 'шт',
    price: 100,
    cost: 50,
    minStock: 0,
    kind: 'product',
  })
  return { db, admin, point, product }
}

function productNames(db: DatabaseSync): string[] {
  return (db.prepare('SELECT name FROM products ORDER BY name').all() as Array<{ name: string }>).map(
    (row) => String(row.name),
  )
}

describe('Архив резервной копии', () => {
  it('разбирает manifest.json и проверяет базу до восстановления', () => {
    const dir = tempDir()
    const source = buildDatabase(join(dir, 'source.db'), 'source-admin', 'password123', 'Кофе')
    const archive = createBackupArchive(source.db)
    source.db.close()

    const parsed = parseBackupArchive(archive.buffer)
    expect(parsed.manifest.application).toBe('SelfCRM Retail')
    expect(parsed.manifest.schemaVersion).toBeGreaterThanOrEqual(7)
    expect(parsed.manifest.counts.products).toBe(1)
    expect(parsed.databaseName).toMatch(/\.db$/)

    const staged = join(dir, 'staged.db')
    writeFileSync(staged, parsed.database)
    const validated = validateBackupDatabase(staged, parsed.manifest)
    expect(validated.counts.products).toBe(1)
    expect(validated.counts.users).toBe(1)
    expect(validated.schemaVersion).toBe(parsed.manifest.schemaVersion)
  })

  it('отклоняет мусор и архив с повреждённой контрольной суммой', () => {
    expect(() => parseBackupArchive(Buffer.from('не zip'))).toThrow(/ZIP-архив|ZIP/)

    const dir = tempDir()
    const source = buildDatabase(join(dir, 'source.db'), 'source-admin', 'password123', 'Чай')
    const archive = createBackupArchive(source.db)
    source.db.close()

    const damaged = Buffer.from(archive.buffer)
    const nameLength = damaged.readUInt16LE(26)
    damaged[30 + nameLength + 10] ^= 0xff
    expect(() => parseBackupArchive(damaged)).toThrow(/повреждён|распаковать/)
  })
})
describe('Восстановление базы', () => {
  it('заменяет рабочую базу и сохраняет доступ текущего администратора', () => {
    const dir = tempDir()
    const currentFile = join(dir, 'current.db')
    const handle = openDatabaseHandle(currentFile)
    runSetup(handle.db, {
      adminName: 'Текущий администратор',
      adminLogin: 'current-admin',
      adminPassword: 'current-password',
      pointName: 'Текущая точка',
    })
    const currentUser = getUserByLogin(handle.db, 'current-admin')
    expect(currentUser).not.toBeNull()
    createProduct(handle.db, {
      name: 'Товар до восстановления',
      sku: 'OLD',
      unit: 'шт',
      price: 10,
      cost: 5,
      minStock: 0,
      kind: 'product',
    })

    const source = buildDatabase(
      join(dir, 'source.db'),
      'archive-admin',
      'archive-password',
      'Товар из копии',
    )
    const archiveFile = join(dir, 'backup.zip')
    writeFileSync(archiveFile, createBackupArchive(source.db).buffer)
    source.db.close()

    const result = restoreDatabaseArchive({
      database: handle.db,
      databaseFile: currentFile,
      archiveFile,
      backupDir: join(dir, 'restore-backups'),
      currentUser: currentUser!,
      replaceDatabase: (next) => {
        handle.swap(next)
      },
    })

    expect(result.counts.products).toBe(1)
    expect(result.accessAdjusted).toBe(false)
    expect(result.accessLogin).toBe('current-admin')
    expect(result.session.token).not.toBe('')
    expect(existsSync(result.safetyBackup)).toBe(true)

    // handle.db — тот же объект-прокси, но уже с новым файлом.
    expect(productNames(handle.db)).toEqual(['Товар из копии'])
    const restoredAdmin = getUserByLogin(handle.db, 'current-admin')
    expect(restoredAdmin?.role).toBe('admin')
    expect(restoredAdmin?.password).toBe(currentUser!.password)
    const sessions = handle.db.prepare('SELECT COUNT(*) AS count FROM sessions').get() as {
      count: number
    }
    expect(Number(sessions.count)).toBe(1)
    handle.db.close()
  })

  it('выдаёт новый логин, если он занят в копии', () => {
    const dir = tempDir()
    const currentFile = join(dir, 'current.db')
    const handle = openDatabaseHandle(currentFile)
    runSetup(handle.db, {
      adminName: 'Текущий администратор',
      adminLogin: 'same-login',
      adminPassword: 'current-password',
      pointName: 'Текущая точка',
    })
    const currentUser = getUserByLogin(handle.db, 'same-login')!

    const source = buildDatabase(join(dir, 'source.db'), 'same-login', 'archive-password', 'Копия')
    const archiveFile = join(dir, 'backup.zip')
    writeFileSync(archiveFile, createBackupArchive(source.db).buffer)
    source.db.close()

    const result = restoreDatabaseArchive({
      database: handle.db,
      databaseFile: currentFile,
      archiveFile,
      backupDir: join(dir, 'restore-backups'),
      currentUser,
      replaceDatabase: (next) => {
        handle.swap(next)
      },
    })

    expect(result.accessAdjusted).toBe(true)
    expect(result.accessLogin).toBe('same-login-r2')
    expect(getUserByLogin(handle.db, result.accessLogin)?.password).toBe(currentUser.password)
    handle.db.close()
  })

  it('не трогает текущую базу, если архив повреждён', () => {
    const dir = tempDir()
    const currentFile = join(dir, 'current.db')
    const handle = openDatabaseHandle(currentFile)
    runSetup(handle.db, {
      adminName: 'Администратор',
      adminLogin: 'admin',
      adminPassword: 'password123',
      pointName: 'Точка',
    })
    const currentUser = getUserByLogin(handle.db, 'admin')!
    createProduct(handle.db, {
      name: 'Остаётся на месте',
      sku: 'KEEP',
      unit: 'шт',
      price: 10,
      cost: 5,
      minStock: 0,
      kind: 'product',
    })

    const archiveFile = join(dir, 'broken.zip')
    writeFileSync(archiveFile, 'это не архив')

    expect(() =>
      restoreDatabaseArchive({
        database: handle.db,
        databaseFile: currentFile,
        archiveFile,
        backupDir: join(dir, 'restore-backups'),
        currentUser,
        replaceDatabase: (next) => {
          handle.swap(next)
        },
      }),
    ).toThrow()

    expect(productNames(handle.db)).toEqual(['Остаётся на месте'])
    expect(getUserByLogin(handle.db, 'admin')).not.toBeNull()
    handle.db.close()
  })
})
  it('принимает ZIP через API и выдаёт cookie новой сессии', async () => {
    const dir = tempDir()
    const currentFile = join(dir, 'current.db')
    const handle = openDatabaseHandle(currentFile)
    const admin = runSetup(handle.db, {
      adminName: 'API администратор',
      adminLogin: 'api-admin',
      adminPassword: 'password123',
      pointName: 'Точка API',
    })
    createProduct(handle.db, {
      name: 'Старый товар',
      sku: 'OLD',
      unit: 'шт',
      price: 10,
      cost: 5,
      minStock: 0,
      kind: 'product',
    })

    const source = buildDatabase(join(dir, 'source.db'), 'archive-admin', 'password123', 'Новый товар')
    const archive = createBackupArchive(source.db)
    source.db.close()

    const config: ServerConfig = {
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbFile: currentFile,
      secureCookie: false,
      backupDir: join(dir, 'backups'),
      backupIntervalHours: 0,
      backupKeep: 7,
    }
    const app = express()
    app.use(
      '/api',
      createApiRouter({
        db: handle.db,
        config,
        limiter: new LoginLimiter(),
        replaceDatabase: (next) => {
          handle.swap(next)
        },
      }),
    )
    const server = await new Promise<Server>((resolve, reject) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started))
      started.on('error', reject)
    })

    try {
      const address = server.address() as AddressInfo
      const token = createSession(handle.db, admin.id).token
      const response = await fetch(`http://127.0.0.1:${address.port}/api/backup/restore`, {
        method: 'POST',
        headers: {
          Cookie: `${SESSION_COOKIE}=${token}`,
          'Content-Type': 'application/zip',
        },
        body: new Uint8Array(archive.buffer),
      })
      const payload = (await response.json()) as {
        ok: boolean
        accessLogin: string
        counts: { products: number }
      }

      expect(response.status).toBe(200)
      expect(payload.ok).toBe(true)
      expect(payload.accessLogin).toBe('api-admin')
      expect(payload.counts.products).toBe(1)
      expect(response.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=`)
      expect(productNames(handle.db)).toEqual(['Новый товар'])
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
      handle.db.close()
    }
  })


