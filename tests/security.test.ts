import { afterEach, describe, expect, it } from 'vitest'
import express from 'express'
import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { deflateRawSync } from 'node:zlib'
import { createApiRouter } from '../server/api.js'
import {
  LoginLimiter,
  SESSION_COOKIE,
  createSession,
  hashPassword,
  sessionCookie,
} from '../server/auth.js'
import { crc32 } from '../server/backup.js'
import { openDatabase } from '../server/db.js'
import type { ServerConfig } from '../server/env.js'
import { parseBackupArchive } from '../server/restore.js'
import { CONTENT_SECURITY_POLICY, securityHeaders } from '../server/security.js'
import { runSetup } from '../server/setup.js'
import { createPoint, listPoints } from '../server/store.js'
import { insertUser } from '../server/users.js'
import { DEFAULT_USER_PERMISSIONS } from '../shared/permissions.js'
import type { Customer } from '../shared/types.js'

// Отдельный набор проверок «снаружи»: заголовки, CSRF, инъекции, лимиты,
// код установки, cookie и ZIP-архив. Тесты не заменяют аудит, но фиксируют
// защитные механизмы, чтобы их случайно не отключили будущими правками.

const baseConfig: ServerConfig = {
  port: 0,
  host: '127.0.0.1',
  dataDir: '',
  dbFile: ':memory:',
  secureCookie: false,
  backupDir: '',
  backupIntervalHours: 0,
  backupKeep: 7,
  setupToken: null,
}

const servers: Server[] = []
const databases: DatabaseSync[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const db of databases.splice(0)) {
    try {
      db.close()
    } catch {
      // Уже закрыта в конкретном тесте.
    }
  }
})

function trackDatabase(db: DatabaseSync): DatabaseSync {
  databases.push(db)
  return db
}

async function startApi(
  db: DatabaseSync,
  config: ServerConfig = baseConfig,
): Promise<{ server: Server; origin: string; baseUrl: string }> {
  const app = express()
  app.disable('x-powered-by')
  app.use(securityHeaders(config))
  app.use('/api', createApiRouter({ db, config, limiter: new LoginLimiter() }))
  const server = await new Promise<Server>((resolve, reject) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started))
    started.on('error', reject)
  })
  servers.push(server)
  const address = server.address() as AddressInfo
  const origin = `http://127.0.0.1:${address.port}`
  return { server, origin, baseUrl: `${origin}/api` }
}

async function startHeadersOnly(config: ServerConfig): Promise<{ origin: string }> {
  const app = express()
  app.disable('x-powered-by')
  app.use(securityHeaders(config))
  app.get('/', (_req, res) => res.type('text/plain').send('ok'))
  const server = await new Promise<Server>((resolve, reject) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started))
    started.on('error', reject)
  })
  servers.push(server)
  const address = server.address() as AddressInfo
  return { origin: `http://127.0.0.1:${address.port}` }
}

function headers(cookie: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Cookie: cookie, 'Content-Type': 'application/json', ...extra }
}

function makeAdmin(db: DatabaseSync) {
  const admin = runSetup(db, {
    adminName: 'Администратор',
    adminLogin: 'admin',
    adminPassword: 'password123',
    pointName: 'Точка А',
  })
  const point = listPoints(db)[0]
  const cookie = `${SESSION_COOKIE}=${createSession(db, admin.id).token}`
  return { admin, point, cookie }
}

function rawZipEntry(name: string, data: Buffer): Buffer {
  const compressed = deflateRawSync(data)
  const nameBuffer = Buffer.from(name, 'utf8')
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0x0800, 6) // UTF-8
  local.writeUInt16LE(8, 8) // deflate
  local.writeUInt32LE(crc32(data), 14)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(nameBuffer.length, 26)
  return Buffer.concat([local, nameBuffer, compressed])
}

describe('Заголовки безопасности', () => {
  it('ставятся на все ответы и запрещают встраивание и inline-скрипты', async () => {
    const { origin } = await startHeadersOnly(baseConfig)
    const response = await fetch(`${origin}/`)
    expect(response.status).toBe(200)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('x-frame-options')).toBe('DENY')
    expect(response.headers.get('referrer-policy')).toBe('same-origin')
    expect(response.headers.get('permissions-policy')).toContain('camera=()')
    expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin')
    expect(response.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(response.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY)
    expect(response.headers.get('content-security-policy')).toContain("script-src 'self'")
    expect(response.headers.get('content-security-policy')).not.toContain("script-src 'self' 'unsafe-inline'")
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    // Без TLS HSTS не отправляется: браузер всё равно его проигнорирует.
    expect(response.headers.get('strict-transport-security')).toBeNull()
    expect(response.headers.get('x-powered-by')).toBeNull()
    // Приложение не открывает CORS: чужие сайты не могут читать API.
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('включает HSTS при HTTPS/Secure-cookie', async () => {
    const { origin } = await startHeadersOnly({ ...baseConfig, secureCookie: true })
    const response = await fetch(`${origin}/`)
    expect(response.headers.get('strict-transport-security')).toContain('max-age=31536000')
  })
})

describe('API: CSRF, инъекции и лимиты', () => {
  it('отклоняет изменяющие запросы с чужого Origin, Referer и Sec-Fetch-Site', async () => {
    const db = trackDatabase(openDatabase(':memory:'))
    const { cookie, point } = makeAdmin(db)
    const { origin, baseUrl } = await startApi(db)
    const payload = { name: 'Покупатель', phone: '+7 999 000-00-11' }

    const foreign = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers: headers(cookie, { Origin: 'https://evil.example' }),
      body: JSON.stringify(payload),
    })
    expect(foreign.status).toBe(403)

    const fetchSite = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers: headers(cookie, { 'Sec-Fetch-Site': 'cross-site' }),
      body: JSON.stringify(payload),
    })
    expect(fetchSite.status).toBe(403)

    const nullOrigin = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers: headers(cookie, { Origin: 'null' }),
      body: JSON.stringify(payload),
    })
    expect(nullOrigin.status).toBe(403)

    const referer = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers: headers(cookie, { Referer: 'https://evil.example/page' }),
      body: JSON.stringify(payload),
    })
    expect(referer.status).toBe(403)

    const sameOrigin = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers: headers(cookie, { Origin: origin }),
      body: JSON.stringify(payload),
    })
    expect(sameOrigin.status).toBe(201)
    expect(point.id).toBeTruthy()
  })

  it('не подставляет SQL-инъекцию в поиск и не ломает таблицы', async () => {
    const db = trackDatabase(openDatabase(':memory:'))
    const { cookie } = makeAdmin(db)
    const { baseUrl } = await startApi(db)

    const evilName = "Robert'); DROP TABLE customers;--"
    const created = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers: headers(cookie),
      body: JSON.stringify({ name: evilName, phone: '+7 999 000-00-12' }),
    })
    expect(created.status).toBe(201)

    const injection = await fetch(
      `${baseUrl}/customers?query=${encodeURIComponent("'; DROP TABLE customers;--")}`,
      { headers: headers(cookie) },
    )
    expect(injection.status).toBe(200)
    const found = (await injection.json()) as Customer[]
    expect(Array.isArray(found)).toBe(true)
    expect(found.some((customer) => customer.name === evilName)).toBe(false)

    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'customers'")
      .get() as { name?: string } | undefined
    expect(table?.name).toBe('customers')

    const all = await fetch(`${baseUrl}/customers?limit=500`, { headers: headers(cookie) })
    const customers = (await all.json()) as Customer[]
    expect(customers.some((customer) => customer.name === evilName)).toBe(true)
  })

  it('не даёт прототип-загрязнению через JSON-тело', async () => {
    const db = trackDatabase(openDatabase(':memory:'))
    const { cookie } = makeAdmin(db)
    const { baseUrl } = await startApi(db)
    const body =
      '{"__proto__":{"selfcrmPolluted":"yes"},"constructor":{"prototype":{"selfcrmPolluted":"yes"}},"name":"Проверка"}'

    const response = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers: headers(cookie),
      body,
    })
    expect(response.status).toBe(201)
    expect((Object.prototype as Record<string, unknown>).selfcrmPolluted).toBeUndefined()
    expect(({} as Record<string, unknown>).selfcrmPolluted).toBeUndefined()
  })

  it('ограничивает размер JSON и понятно отвечает на битый JSON', async () => {
    const db = trackDatabase(openDatabase(':memory:'))
    const { cookie } = makeAdmin(db)
    const { baseUrl } = await startApi(db)

    const large = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers: headers(cookie),
      body: JSON.stringify({ name: 'x'.repeat(1_100_000) }),
    })
    expect(large.status).toBe(413)

    const broken = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers: headers(cookie),
      body: '{"name":',
    })
    expect(broken.status).toBe(400)
    expect((await broken.json()) as { error: string }).toHaveProperty('error')
  })

  it('не отдаёт данные без сессии и не пускает продавца в админку', async () => {
    const db = trackDatabase(openDatabase(':memory:'))
    const { point } = makeAdmin(db)
    const { baseUrl } = await startApi(db)

    for (const path of ['/customers', '/users', '/backup', '/settings']) {
      const response = await fetch(`${baseUrl}${path}`)
      expect(response.status).toBe(401)
    }

    const seller = insertUser(db, {
      login: 'seller',
      name: 'Продавец',
      passwordHash: hashPassword('seller-pass-1'),
      role: 'user',
      permissions: { ...DEFAULT_USER_PERMISSIONS, points: [point.id] },
    })
    const sellerCookie = `${SESSION_COOKIE}=${createSession(db, seller.id).token}`

    for (const path of ['/users', '/backup']) {
      const response = await fetch(`${baseUrl}${path}`, { headers: headers(sellerCookie) })
      expect(response.status).toBe(403)
    }
    const settings = await fetch(`${baseUrl}/settings`, {
      method: 'PATCH',
      headers: headers(sellerCookie),
      body: JSON.stringify({ fiscalEnabled: true }),
    })
    expect(settings.status).toBe(403)

    const customers = await fetch(`${baseUrl}/customers`, { headers: headers(sellerCookie) })
    expect(customers.status).toBe(200)
  })

  it('ограничивает перебор пароля и отдаёт безопасный cookie', async () => {
    const db = trackDatabase(openDatabase(':memory:'))
    makeAdmin(db)
    const { baseUrl } = await startApi(db)

    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password123' }),
    })
    expect(login.status).toBe(200)
    const setCookie = login.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Strict')
    expect(setCookie).not.toContain('Secure')

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: 'admin', password: 'wrong-password' }),
      })
      expect(response.status).toBe(401)
    }
    const blocked = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'wrong-password' }),
    })
    expect(blocked.status).toBe(429)

    const correctAfterBlock = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password123' }),
    })
    expect(correctAfterBlock.status).toBe(429)

    const secure = sessionCookie('token', 60, true)
    expect(secure).toContain('HttpOnly')
    expect(secure).toContain('SameSite=Strict')
    expect(secure).toContain('Secure')
    expect(sessionCookie('token', 60, false)).not.toContain('Secure')
  })

  it('не подставляет логин в SQL-запрос входа', async () => {
    const db = trackDatabase(openDatabase(':memory:'))
    makeAdmin(db)
    const { baseUrl } = await startApi(db)
    const response = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: "admin' OR 1=1 --", password: 'x' }),
    })
    expect(response.status).toBe(401)
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'")
      .get() as { name?: string } | undefined
    expect(table?.name).toBe('users')
  })
})

describe('Мастер первичной установки', () => {
  it('требует код и не даёт занять установку без него', async () => {
    const db = trackDatabase(openDatabase(':memory:'))
    const config: ServerConfig = { ...baseConfig, setupToken: 'test-setup-token' }
    const { baseUrl } = await startApi(db, config)

    const status = await fetch(`${baseUrl}/setup/status`)
    expect((await status.json()) as { setupTokenRequired: boolean }).toMatchObject({
      initialized: false,
      setupTokenRequired: true,
    })

    const form = {
      adminName: 'Администратор',
      adminLogin: 'admin',
      adminPassword: 'password123',
      adminPasswordRepeat: 'password123',
      pointName: 'Точка',
    }

    const noToken = await fetch(`${baseUrl}/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(form),
    })
    expect(noToken.status).toBe(403)

    const wrong = await fetch(`${baseUrl}/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...form, setupToken: 'wrong' }),
    })
    expect(wrong.status).toBe(403)

    const ok = await fetch(`${baseUrl}/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...form, setupToken: 'test-setup-token' }),
    })
    expect(ok.status).toBe(201)
    expect(ok.headers.get('set-cookie')).toContain(SESSION_COOKIE)
  })
})

describe('SQLite и ZIP-архив', () => {
  it('включает защитные прагмы SQLite', () => {
    const db = trackDatabase(openDatabase(':memory:'))
    const value = (pragma: string) => {
      const row = db.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown>
      return Object.values(row)[0]
    }
    expect(Number(value('trusted_schema'))).toBe(0)
    expect(Number(value('secure_delete'))).toBe(1)
    expect(Number(value('temp_store'))).toBe(2)
    expect(Number(value('foreign_keys'))).toBe(1)
  })

  it('отклоняет path traversal и опасные имена в ZIP', () => {
    for (const name of ['../evil.db', 'dir/evil.db', 'dir\\evil.db', 'evil\0.db', '..']) {
      expect(() => parseBackupArchive(rawZipEntry(name, Buffer.from('SQLite format 3\0')))).toThrow(
        /недопустимое имя|повреждён|ZIP/,
      )
    }
  })
})

describe('Конфигурация Docker', () => {
  it('запускает приложение не от root и ограничивает контейнер', () => {
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8')
    expect(dockerfile).toMatch(/^USER node$/m)
    expect(dockerfile).toMatch(/chown -R node:node \/data/)

    const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8')
    expect(compose).toMatch(/no-new-privileges:true/)
    expect(compose).toMatch(/cap_drop:/)
    expect(compose).toMatch(/read_only: true/)
    expect(compose).toMatch(/SELCRM_SETUP_TOKEN/)
  })
})
