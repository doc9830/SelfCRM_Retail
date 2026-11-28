import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { createApiRouter } from '../server/api.js'
import { LoginLimiter, SESSION_COOKIE, createSession, hashPassword } from '../server/auth.js'
import { auditOptions, pruneAudit, queryAudit, writeAudit } from '../server/audit.js'
import { openDatabase } from '../server/db.js'
import type { ServerConfig } from '../server/env.js'
import { runSetup } from '../server/setup.js'
import { DEFAULT_USER_PERMISSIONS, normalizePermissions } from '../shared/permissions.js'
import { insertUser } from '../server/users.js'
import type { PageResult } from '../shared/types.js'

const config: ServerConfig = {
  port: 0,
  host: '127.0.0.1',
  dataDir: '',
  dbFile: ':memory:',
  secureCookie: false,
  backupDir: '',
  backupIntervalHours: 0,
  backupKeep: 7,
}

interface AuditItem {
  id: string
  userId: string | null
  userLogin: string
  action: string
  entity: string
  entityId: string
  result: string
  details: string
  createdAt: string
}

let db: DatabaseSync
let server: Server
let baseUrl = ''
let adminCookie = ''
let sellerCookie = ''
let adminId = ''

function headers(cookie = adminCookie, extra: Record<string, string> = {}): Record<string, string> {
  return { Cookie: cookie, 'Content-Type': 'application/json', ...extra }
}

beforeEach(async () => {
  db = openDatabase(':memory:')
  const admin = runSetup(db, {
    adminName: 'Администратор',
    adminLogin: 'admin',
    adminPassword: 'password123',
    pointName: 'Точка',
  })
  adminId = admin.id
  adminCookie = `${SESSION_COOKIE}=${createSession(db, admin.id).token}`

  const seller = insertUser(db, {
    login: 'seller',
    name: 'Продавец',
    passwordHash: hashPassword('password123'),
    role: 'user',
    permissions: normalizePermissions(DEFAULT_USER_PERMISSIONS),
  })
  sellerCookie = `${SESSION_COOKIE}=${createSession(db, seller.id).token}`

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
})

describe('аудит действий', () => {
  it('пишет успешный и неуспешный вход, не сохраняя пароль', async () => {
    const failed = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'wrong-password' }),
    })
    expect(failed.status).toBe(401)

    const ok = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password123' }),
    })
    expect(ok.status).toBe(200)

    const data = (await (
      await fetch(`${baseUrl}/audit?action=auth.login`, { headers: headers() })
    ).json()) as PageResult<AuditItem>
    expect(data.total).toBe(2)
    expect(new Set(data.items.map((item) => item.result))).toEqual(new Set(['success', 'failure']))
    expect(data.items[0].userLogin).toBe('admin')
    expect(data.items.every((item) => !item.details.includes('wrong-password'))).toBe(true)
    expect(data.items.every((item) => !item.details.includes('password123'))).toBe(true)
  })

  it('фиксирует изменение каталога и отдаёт фильтры', async () => {
    const created = await fetch(`${baseUrl}/products`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        name: 'Аудируемый товар',
        sku: 'AUD-1',
        barcode: '',
        unit: 'шт',
        price: 100,
        cost: 50,
        minStock: 1,
        kind: 'product',
      }),
    })
    expect(created.status).toBe(201)
    const product = (await created.json()) as { id: string }

    const data = (await (
      await fetch(`${baseUrl}/audit?action=product.create&entity=product`, { headers: headers() })
    ).json()) as PageResult<AuditItem>
    expect(data.total).toBe(1)
    expect(data.items[0]).toMatchObject({
      userLogin: 'admin',
      action: 'product.create',
      entity: 'product',
      entityId: product.id,
      result: 'success',
    })
    expect(data.items[0].details).toContain('Аудируемый товар')

    const options = (await (await fetch(`${baseUrl}/audit/options`, { headers: headers() })).json()) as {
      actions: string[]
      users: Array<{ id: string }>
      points: Array<{ id: string }>
    }
    expect(options.actions).toContain('product.create')
    expect(options.users.some((user) => user.id === adminId)).toBe(true)
    expect(options.points).toHaveLength(1)
  })

  it('не пускает продавца в журнал и отдаёт XLS администратору', async () => {
    const denied = await fetch(`${baseUrl}/audit`, { headers: headers(sellerCookie) })
    expect(denied.status).toBe(403)

    const exportResponse = await fetch(`${baseUrl}/audit/export`, { headers: headers() })
    expect(exportResponse.status).toBe(200)
    expect(exportResponse.headers.get('content-type')).toContain('application/vnd.ms-excel')
    expect(await exportResponse.text()).toContain('Журнал действий')
  })

  it('скрывает секреты и удаляет записи старше 365 дней', async () => {
    writeAudit(db, {
      userId: adminId,
      userLogin: 'admin',
      action: 'settings.update',
      entity: 'settings',
      result: 'success',
      details: {
        password: 'secret-value',
        token: 'token-value',
        nested: { apiKey: 'key-value', note: 'видно' },
      },
    })
    const row = db
      .prepare("SELECT details FROM audit_log WHERE action = 'settings.update' ORDER BY created_at DESC LIMIT 1")
      .get() as { details: string }
    expect(row.details).toContain('[скрыто]')
    expect(row.details).toContain('видно')
    expect(row.details).not.toContain('secret-value')
    expect(row.details).not.toContain('token-value')
    expect(row.details).not.toContain('key-value')

    const old = '2020-01-01T00:00:00.000Z'
    db.prepare(
      `INSERT INTO audit_log (id, user_id, user_login, point_id, action, entity, entity_id, result, ip, user_agent, details, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, '', 'success', '', '', '{}', ?)`,
    ).run('old-audit', adminId, 'admin', 'old.action', 'old', old)
    expect(queryAudit(db, { page: 1, pageSize: 50 }).total).toBe(2)
    pruneAudit(db, 365)
    expect(queryAudit(db, { page: 1, pageSize: 50 }).total).toBe(1)
    expect(auditOptions(db).actions).not.toContain('old.action')
  })
})
