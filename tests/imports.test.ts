import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { createApiRouter } from '../server/api.js'
import { LoginLimiter, SESSION_COOKIE, createSession, hashPassword } from '../server/auth.js'
import { openDatabase } from '../server/db.js'
import type { ServerConfig } from '../server/env.js'
import {
  detectDelimiter,
  getImportJob,
  parseCsv,
  pruneImports,
} from '../server/imports.js'
import { runSetup } from '../server/setup.js'
import { createDocument } from '../server/stock.js'
import {
  createPoint,
  createProduct,
  getProduct,
  listDocuments,
  listPoints,
  listProducts,
  stockQty,
} from '../server/store.js'
import { createCustomer, listCustomers } from '../server/sales.js'
import { insertUser } from '../server/users.js'
import { DEFAULT_USER_PERMISSIONS, normalizePermissions } from '../shared/permissions.js'
import type { ImportJobDetail, Point, Product } from '../shared/types.js'

// Импорт проверяется через настоящий HTTP-слой: права, raw-тело, аудит и
// предпросмотр должны работать вместе. Данные — в памяти, рабочий файл базы
// тесты не трогают.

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
let adminCookie = ''
let sellerCookie = ''
let adminId = ''
let point: Point
let coffee: Product
let takenBarcodeProduct: Product

function headers(cookie = adminCookie, extra: Record<string, string> = {}): Record<string, string> {
  return { Cookie: cookie, ...extra }
}

async function preview(
  type: string,
  filename: string,
  content: string,
  cookie = adminCookie,
): Promise<{ status: number; job: ImportJobDetail | null }> {
  const response = await fetch(
    `${baseUrl}/imports/preview?type=${type}&filename=${encodeURIComponent(filename)}`,
    {
      method: 'POST',
      headers: headers(cookie, { 'Content-Type': 'application/octet-stream' }),
      body: content,
    },
  )
  const text = await response.text()
  return {
    status: response.status,
    job: text ? (JSON.parse(text) as ImportJobDetail) : null,
  }
}

async function apply(
  id: string,
  cookie = adminCookie,
): Promise<{ status: number; body: { error?: string; summary?: string } }> {
  const response = await fetch(`${baseUrl}/imports/${id}/apply`, {
    method: 'POST',
    headers: headers(cookie, { 'Content-Type': 'application/json' }),
    body: '{}',
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : {} }
}

beforeEach(async () => {
  db = openDatabase(':memory:')
  const admin = runSetup(db, {
    adminName: 'Администратор',
    adminLogin: 'admin',
    adminPassword: 'password123',
    pointName: 'Точка А',
  })
  adminId = admin.id
  point = listPoints(db)[0]
  createPoint(db, { name: 'Точка Б', code: 'B', address: '', phone: '' })

  adminCookie = `${SESSION_COOKIE}=${createSession(db, admin.id).token}`
  const seller = insertUser(db, {
    login: 'seller',
    name: 'Продавец',
    passwordHash: hashPassword('password123'),
    role: 'user',
    permissions: normalizePermissions(DEFAULT_USER_PERMISSIONS),
  })
  sellerCookie = `${SESSION_COOKIE}=${createSession(db, seller.id).token}`

  coffee = createProduct(db, {
    name: 'Кофе старый',
    sku: 'SKU-1',
    barcode: '4600000000001',
    unit: 'шт',
    price: 1000,
    cost: 600,
    minStock: 1,
    kind: 'product',
  })
  takenBarcodeProduct = createProduct(db, {
    name: 'Занятый штрихкод',
    sku: 'SKU-B',
    barcode: '4600000000099',
    unit: 'шт',
    price: 100,
    cost: 50,
    minStock: 0,
    kind: 'product',
  })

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

describe('разбор CSV', () => {
  it('понимает BOM, точку с запятой, кавычки и переносы строк', () => {
    const text =
      '\uFEFFИмя;Телефон;Заметка\r\n' +
      '"Иван; Петров";+7 999;"Строка 1\nСтрока 2"\r\n' +
      '"Он сказал ""привет""";123;""\r\n'
    expect(detectDelimiter(text)).toBe(';')
    const rows = parseCsv(text)
    expect(rows[0]).toEqual(['Имя', 'Телефон', 'Заметка'])
    expect(rows[1]).toEqual(['Иван; Петров', '+7 999', 'Строка 1\nСтрока 2'])
    expect(rows[2]).toEqual(['Он сказал "привет"', '123', ''])
  })

  it('определяет запятую в обычном CSV и не теряет пустые поля', () => {
    const rows = parseCsv('name,sku,price\nТовар,SKU-1,100\nТовар 2,,200\n')
    expect(rows).toHaveLength(3)
    expect(rows[1]).toEqual(['Товар', 'SKU-1', '100'])
    expect(rows[2]).toEqual(['Товар 2', '', '200'])
  })
})

describe('импорт товаров', () => {
  it('обновляет товар по артикулу, создаёт новый и запрещает повторный apply', async () => {
    const csv =
      'Наименование,Артикул,Штрихкод,Единица,Цена,Закупка,Минимальный остаток,Тип\n' +
      'Кофе новый,SKU-1,4600000000001,кг,1500,800,3,product\n' +
      'Чай,SKU-2,4600000000002,шт,500,300,1,товар\n'
    const checked = await preview('products', 'products.csv', csv)
    expect(checked.status).toBe(201)
    expect(checked.job).toMatchObject({ type: 'products', total: 2, valid: 2, errors: 0 })
    expect(checked.job?.rows).toHaveLength(2)

    const history = await fetch(`${baseUrl}/imports?limit=50`, { headers: headers() })
    expect(history.status).toBe(200)
    const jobs = (await history.json()) as Array<{ id: string }>
    expect(jobs[0].id).toBe(checked.job?.id)

    const detail = await fetch(`${baseUrl}/imports/${checked.job?.id}`, { headers: headers() })
    expect(detail.status).toBe(200)
    expect(((await detail.json()) as ImportJobDetail).rows).toHaveLength(2)

    const applied = await apply(checked.job!.id)
    expect(applied.status).toBe(200)
    expect(applied.body.summary).toContain('Создано товаров: 1, обновлено: 1')

    const updated = getProduct(db, coffee.id)!
    expect(updated).toMatchObject({
      name: 'Кофе новый',
      unit: 'кг',
      price: 1500,
      cost: 800,
      minStock: 3,
    })
    const tea = listProducts(db).find((product) => product.sku === 'SKU-2')
    expect(tea).toMatchObject({ name: 'Чай', barcode: '4600000000002', price: 500 })

    const job = getImportJob(db, checked.job!.id)
    expect(job?.status).toBe('applied')
    expect(job?.rows).toHaveLength(0)
    expect(job?.appliedAt).toBeTruthy()

    const repeated = await apply(checked.job!.id)
    expect(repeated.status).toBe(400)
    expect(repeated.body.error).toContain('уже применён')
  })

  it('не применяет строку с чужим штрихкодом', async () => {
    const csv =
      'Наименование,Артикул,Штрихкод,Цена\n' +
      'Кофе,SKU-1,4600000000099,700\n'
    const checked = await preview('products', 'duplicate.csv', csv)
    expect(checked.status).toBe(201)
    expect(checked.job).toMatchObject({ total: 1, valid: 0, errors: 1 })
    expect(checked.job?.rows[0].error).toContain('уже используется')

    const refused = await apply(checked.job!.id)
    expect(refused.status).toBe(400)
    expect(refused.body.error).toContain('есть ошибки')
    expect(getProduct(db, coffee.id)?.barcode).toBe('4600000000001')
    expect(getProduct(db, takenBarcodeProduct.id)?.sku).toBe('SKU-B')
    expect(getImportJob(db, checked.job!.id)?.status).toBe('failed')
  })

  it('возвращает ошибки строк, но не применяет файл', async () => {
    const csv = 'Наименование,Артикул,Цена\n,,abc\n'
    const checked = await preview('products', 'bad.csv', csv)
    expect(checked.status).toBe(201)
    expect(checked.job).toMatchObject({ total: 1, valid: 0, errors: 1 })
    expect(checked.job?.rows[0].error).toContain('не указано наименование')

    const refused = await apply(checked.job!.id)
    expect(refused.status).toBe(400)
    expect(refused.body.error).toContain('есть ошибки')
    expect(getImportJob(db, checked.job!.id)?.status).toBe('failed')
  })
})

describe('импорт клиентов', () => {
  it('обновляет клиента по нормализованному телефону без дубля', async () => {
    const customer = createCustomer(db, {
      name: 'Анна',
      phone: '+7 (999) 123-45-67',
      email: '',
      address: '',
      note: '',
    })
    const csv =
      'Имя;Телефон;Email;Адрес;Заметка\n' +
      'Анна Петрова;8 999 123-45-67;anna@example.ru;Москва;VIP\n'
    const checked = await preview('customers', 'clients.csv', csv)
    expect(checked.status).toBe(201)
    expect(checked.job).toMatchObject({ total: 1, valid: 1, errors: 0 })

    const applied = await apply(checked.job!.id)
    expect(applied.status).toBe(200)
    expect(applied.body.summary).toContain('Создано клиентов: 0, обновлено: 1')

    const customers = listCustomers(db, '', 50)
    expect(customers).toHaveLength(1)
    expect(customers[0]).toMatchObject({
      id: customer.id,
      name: 'Анна Петрова',
      phone: '8 999 123-45-67',
      email: 'anna@example.ru',
      address: 'Москва',
      note: 'VIP',
    })
  })
})

describe('импорт остатков', () => {
  it('создаёт корректировку и меняет фактический остаток', async () => {
    createDocument(db, {
      type: 'receipt',
      fromPointId: point.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 5 }],
    })
    const csv = 'Артикул,Штрихкод,Количество\nSKU-1,,12\n'
    const checked = await preview('stock', 'stock.csv', csv)
    expect(checked.status).toBe(201)
    expect(checked.job).toMatchObject({ total: 1, valid: 1, errors: 0 })

    const applied = await apply(checked.job!.id)
    expect(applied.status).toBe(200)
    expect(applied.body.summary).toContain('Обновлено позиций: 1')
    expect(stockQty(db, point.warehouseId, coffee.id)).toBe(12)

    const documents = listDocuments(db, {
      warehouseIds: [point.warehouseId],
      type: 'adjustment',
    })
    expect(documents).toHaveLength(1)
    expect(documents[0].comment).toBe('Импорт остатков: stock.csv')
    expect(documents[0].itemsCount).toBe(1)
    expect(documents[0].number).toBe('КР-000001')
  })

  it('отказывает, если остатки уже совпадают', async () => {
    createDocument(db, {
      type: 'receipt',
      fromPointId: point.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 7 }],
    })
    const csv = 'Артикул,Количество\nSKU-1,7\n'
    const checked = await preview('stock', 'same.csv', csv)
    expect(checked.job).toMatchObject({ valid: 1, errors: 0 })

    const refused = await apply(checked.job!.id)
    expect(refused.status).toBe(400)
    expect(refused.body.error).toContain('изменений нет')
    expect(getImportJob(db, checked.job!.id)?.status).toBe('failed')
    expect(
      listDocuments(db, { warehouseIds: [point.warehouseId], type: 'adjustment' }),
    ).toHaveLength(0)
  })
})

describe('права, шаблоны и аудит', () => {
  it('не пускает продавца к импорту товаров и остатков', async () => {
    const products = await preview('products', 'p.csv', 'Наименование,Артикул,Цена\nТовар,SKU-9,10\n', sellerCookie)
    expect(products.status).toBe(403)

    const stock = await preview('stock', 's.csv', 'Артикул,Количество\nSKU-1,1\n', sellerCookie)
    expect(stock.status).toBe(403)

    const template = await fetch(`${baseUrl}/imports/template?type=products`, {
      headers: headers(sellerCookie),
    })
    expect(template.status).toBe(403)
  })

  it('отдаёт CSV-шаблон с BOM и примером строки', async () => {
    const response = await fetch(`${baseUrl}/imports/template?type=products`, {
      headers: headers(),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/csv')
    expect(response.headers.get('content-disposition')).toContain('attachment')
    const bytes = new Uint8Array(await response.arrayBuffer())
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf])
    const text = new TextDecoder().decode(bytes)
    expect(text).toContain('Наименование')
    expect(text).toContain('Кофе зерновой')
  })

  it('пишет аудит без содержимого строк', async () => {
    const csv =
      'Наименование,Артикул,Цена\n' +
      'Секретный товар,SKU-AUDIT,999\n'
    const checked = await preview('products', 'audit.csv', csv)
    expect(checked.status).toBe(201)
    expect((await apply(checked.job!.id)).status).toBe(200)

    const events = db
      .prepare("SELECT action, details FROM audit_log WHERE action LIKE 'import.%' ORDER BY rowid")
      .all() as Array<{ action: string; details: string }>
    expect(events.map((event) => event.action)).toEqual(['import.preview', 'import.apply'])
    const previewDetails = JSON.parse(events[0].details) as Record<string, unknown>
    expect(previewDetails.type).toBe('products')
    expect(previewDetails.filename).toBe('audit.csv')
    expect(previewDetails.jobId).toBe(checked.job!.id)
    expect(previewDetails.total).toBe(1)
    expect(previewDetails.body).toContain('двоичные данные')
    expect(events.every((event) => !event.details.includes('Секретный товар'))).toBe(true)
  })

  it('удаляет старые задания импорта', () => {
    const old = '2020-01-01T00:00:00.000Z'
    db.prepare(
      `INSERT INTO import_jobs (id, type, filename, status, total, valid, errors, created_by, created_at, summary)
       VALUES ('old-job', 'products', 'old.csv', 'preview', 0, 0, 0, ?, ?, '')`,
    ).run(adminId, old)
    expect(pruneImports(db, 90)).toBe(1)
    expect(getImportJob(db, 'old-job')).toBeNull()
  })
})
