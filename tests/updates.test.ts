import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import express from 'express'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createApiRouter } from '../server/api.js'
import { LoginLimiter, SESSION_COOKIE, createSession } from '../server/auth.js'
import { openShift } from '../server/cash.js'
import { openDatabase } from '../server/db.js'
import type { ServerConfig } from '../server/env.js'
import { runSetup } from '../server/setup.js'
import type { UpdateHistoryItem, UpdateStatus } from '../shared/types.js'

// Проверки моста «интерфейс → host-updater»: приложение не имеет права
// обновлять себя само, поэтому тестируем именно запросы и защиту от
// случайного запуска при открытой кассе.

let db: DatabaseSync
let server: Server
let baseUrl = ''
let cookie = ''
let adminId: string
let dataDir = ''
let updatesDir = ''
let config: ServerConfig

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'selfcrm-update-data-'))
  updatesDir = mkdtempSync(join(tmpdir(), 'selfcrm-update-requests-'))
  db = openDatabase(':memory:')
  const admin = runSetup(db, {
    adminName: 'Администратор',
    adminLogin: 'admin',
    adminPassword: 'password123',
    pointName: 'Точка',
  })
  adminId = admin.id
  cookie = `${SESSION_COOKIE}=${createSession(db, admin.id).token}`
  config = {
    port: 0,
    host: '127.0.0.1',
    dataDir,
    dbFile: ':memory:',
    secureCookie: false,
    backupDir: join(dataDir, 'backups'),
    backupIntervalHours: 0,
    backupKeep: 7,
    allowUpdates: true,
    updatesDir,
    updateMinFreeMb: 0,
  }
  const app = express()
  app.use('/api', createApiRouter({ db, config, limiter: new LoginLimiter() }))
  server = await new Promise<Server>((resolve, reject) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started))
    started.on('error', reject)
  })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
})

afterEach(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
  db.close()
  rmSync(dataDir, { recursive: true, force: true })
  rmSync(updatesDir, { recursive: true, force: true })
})

function headers(): Record<string, string> {
  return { Cookie: cookie, 'Content-Type': 'application/json' }
}

function requests(): Array<Record<string, unknown>> {
  const dir = join(updatesDir, 'request')
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>)
  } catch {
    return []
  }
}

describe('обновления через интерфейс', () => {
  it('отдаёт версию без авторизации и состояние только администратору', async () => {
    const version = await fetch(`${baseUrl}/version`)
    expect(version.status).toBe(200)
    expect(await version.json()).toMatchObject({
      version: '1.5.2',
      schemaVersion: 13,
      updateEnabled: true,
    })

    const anonymous = await fetch(`${baseUrl}/update/status`)
    expect(anonymous.status).toBe(401)

    const status = await fetch(`${baseUrl}/update/status`, { headers: headers() })
    expect(status.status).toBe(200)
    const data = (await status.json()) as UpdateStatus
    expect(data.enabled).toBe(true)
    expect(data.phase).toBe('idle')
    expect(data.available).toBeNull()
  })

  it('создаёт запрос проверки, не останавливая кассу', async () => {
    openShift(db, { pointId: (db.prepare('SELECT id FROM points LIMIT 1').get() as { id: string }).id, authorId: adminId, openingCash: 0 })
    const response = await fetch(`${baseUrl}/update/check`, {
      method: 'POST',
      headers: headers(),
      body: '{}',
    })
    expect(response.status).toBe(202)
    const status = (await response.json()) as UpdateStatus
    expect(status.phase).toBe('checking')

    const files = requests()
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ action: 'check', requestedBy: 'admin' })
  })

  it('требует повторный пароль и пишет аудит установки', async () => {
    const wrong = await fetch(`${baseUrl}/update/start`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ password: 'wrong', version: '1.5.3' }),
    })
    expect(wrong.status).toBe(400)
    expect(requests()).toHaveLength(0)

    const ok = await fetch(`${baseUrl}/update/start`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ password: 'password123', version: '1.5.3' }),
    })
    expect(ok.status).toBe(202)
    const status = (await ok.json()) as UpdateStatus
    expect(status.phase).toBe('downloading')
    expect(status.targetVersion).toBe('1.5.3')
    expect(requests()[0]).toMatchObject({ action: 'update', version: '1.5.3' })

    const history = await fetch(`${baseUrl}/update/history`, { headers: headers() })
    expect(history.status).toBe(200)
    const items = (await history.json()) as UpdateHistoryItem[]
    expect(items[0]).toMatchObject({
      action: 'update',
      version: '1.5.3',
      result: 'requested',
      userName: 'Администратор',
    })
  })

  it('блокирует установку при открытой смене', async () => {
    const point = db.prepare('SELECT id FROM points LIMIT 1').get() as { id: string }
    openShift(db, { pointId: point.id, authorId: adminId, openingCash: 0 })
    const response = await fetch(`${baseUrl}/update/start`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ password: 'password123', version: '1.5.3' }),
    })
    expect(response.status).toBe(409)
    expect(requests()).toHaveLength(0)
  })

  it('не принимает произвольную версию и выключенные обновления', async () => {
    const bad = await fetch(`${baseUrl}/update/start`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ password: 'password123', version: '../../etc/passwd' }),
    })
    expect(bad.status).toBe(400)

    config.allowUpdates = false
    const disabled = await fetch(`${baseUrl}/update/check`, {
      method: 'POST',
      headers: headers(),
      body: '{}',
    })
    expect(disabled.status).toBe(403)
  })
})
