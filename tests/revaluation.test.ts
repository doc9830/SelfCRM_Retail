import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { createApiRouter } from '../server/api.js'
import { LoginLimiter, SESSION_COOKIE, createSession, hashPassword } from '../server/auth.js'
import { openDatabase } from '../server/db.js'
import type { ServerConfig } from '../server/env.js'
import { runSetup } from '../server/setup.js'
import { createProduct, getProduct } from '../server/store.js'
import { insertUser } from '../server/users.js'
import { DEFAULT_USER_PERMISSIONS } from '../shared/permissions.js'
import type { Product } from '../shared/types.js'

// Переоценка — массовая операция. Проверяем, что она меняет только цену,
// откатывает весь список при ошибке и не доступна без права «Изменять товары».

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

let db: DatabaseSync
let server: Server
let baseUrl = ''
let cookie = ''
let first: Product
let second: Product

function makeProduct(name: string, price: number): Product {
  return createProduct(db, {
    name,
    sku: name.toUpperCase(),
    unit: 'шт',
    price,
    cost: Math.round(price / 2),
    minStock: 1,
    kind: 'product',
  })
}

beforeEach(async () => {
  db = openDatabase(':memory:')
  const admin = runSetup(db, {
    adminName: 'Администратор',
    adminLogin: 'admin',
    adminPassword: 'password123',
    pointName: 'Точка',
  })
  cookie = `${SESSION_COOKIE}=${createSession(db, admin.id).token}`
  first = makeProduct('Чай', 100)
  second = makeProduct('Кофе', 200)

  const app = express()
  app.use('/api', createApiRouter({ db, config, limiter: new LoginLimiter() }))
  server = await new Promise<Server>((resolve, reject) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started))
    started.on('error', reject)
  })
  const address = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${address.port}/api`
})

afterEach(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
  db.close()
})

function headers(auth = cookie): Record<string, string> {
  return { Cookie: auth, 'Content-Type': 'application/json' }
}

async function revalue(items: unknown[], auth = cookie): Promise<Response> {
  return fetch(`${baseUrl}/products/revaluation`, {
    method: 'PATCH',
    headers: headers(auth),
    body: JSON.stringify({ items }),
  })
}

describe('Переоценка товаров', () => {
  it('меняет цены списка и не трогает закупку и остальные поля', async () => {
    const response = await revalue([
      { id: first.id, price: 150.5 },
      { id: second.id, price: 180 },
    ])
    expect(response.status).toBe(200)
    const data = (await response.json()) as { products: Product[] }
    expect(data.products.map((product) => product.price)).toEqual([150.5, 180])

    const stored = getProduct(db, first.id)
    expect(stored?.price).toBe(150.5)
    expect(stored?.cost).toBe(first.cost)
    expect(stored?.name).toBe(first.name)
    expect(stored?.sku).toBe(first.sku)
  })

  it('откатывает весь список, если один товар не найден', async () => {
    const response = await revalue([
      { id: first.id, price: 120 },
      { id: 'missing-product', price: 90 },
    ])
    expect(response.status).toBe(404)
    expect(getProduct(db, first.id)?.price).toBe(100)
  })

  it('отклоняет дубли, пустой список и отрицательную цену', async () => {
    const duplicate = await revalue([
      { id: first.id, price: 120 },
      { id: first.id, price: 130 },
    ])
    expect(duplicate.status).toBe(400)

    const empty = await revalue([])
    expect(empty.status).toBe(400)

    const negative = await revalue([{ id: first.id, price: -1 }])
    expect(negative.status).toBe(400)
    expect(getProduct(db, first.id)?.price).toBe(100)
  })

  it('не пускает пользователя без права изменять каталог', async () => {
    const manager = insertUser(db, {
      login: 'manager',
      name: 'Менеджер',
      passwordHash: hashPassword('password123'),
      role: 'user',
      permissions: { ...DEFAULT_USER_PERMISSIONS, points: 'all' },
    })
    const managerCookie = `${SESSION_COOKIE}=${createSession(db, manager.id).token}`

    const response = await revalue([{ id: first.id, price: 120 }], managerCookie)
    expect(response.status).toBe(403)
    expect(getProduct(db, first.id)?.price).toBe(100)
  })
})
