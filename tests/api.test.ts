import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { createApiRouter } from '../server/api.js'
import { LoginLimiter, SESSION_COOKIE, createSession } from '../server/auth.js'
import { openShift } from '../server/cash.js'
import { openDatabase } from '../server/db.js'
import type { ServerConfig } from '../server/env.js'
import { runSetup } from '../server/setup.js'
import { createOrder } from '../server/sales.js'
import { createDocument } from '../server/stock.js'
import { createPoint, createProduct, listPoints } from '../server/store.js'
import { DEFAULT_USER_PERMISSIONS } from '../shared/permissions.js'
import type {
  Bootstrap,
  CashShiftState,
  Point,
  Product,
  Sale,
  SaleDetail,
  StockDocument,
} from '../shared/types.js'

// HTTP-слой и bootstrap: клиент должен открыться на точке смены, а запись на
// другой точке — получить отказ сервера, даже если X-Point-Id подменён.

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
let pointA: Point
let pointB: Point
let adminId: string

beforeEach(async () => {
  db = openDatabase(':memory:')
  const admin = runSetup(db, {
    adminName: 'Администратор',
    adminLogin: 'admin',
    adminPassword: 'password123',
    pointName: 'Точка А',
  })
  adminId = admin.id
  pointA = listPoints(db)[0]
  pointB = createPoint(db, { name: 'Точка Б', code: 'B', address: '', phone: '' })
  openShift(db, { pointId: pointB.id, authorId: admin.id, openingCash: 0 })

  const token = createSession(db, admin.id).token
  cookie = `${SESSION_COOKIE}=${token}`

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

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return { Cookie: cookie, 'Content-Type': 'application/json', ...extra }
}

describe('API и рабочая точка смены', () => {
  it('без сессии отдаёт bootstrap для формы входа и пускает по паролю', async () => {
    // Режим инкогнито: cookie нет. Bootstrap обязан вернуть initialized=true
    // и user=null, иначе интерфейс покажет ошибку вместо формы входа.
    const anonymous = await fetch(`${baseUrl}/bootstrap`)
    expect(anonymous.status).toBe(200)
    const anonymousData = (await anonymous.json()) as Bootstrap
    expect(anonymousData.initialized).toBe(true)
    expect(anonymousData.user).toBeNull()
    expect(anonymousData.points).toEqual([])

    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password123' }),
    })
    expect(login.status).toBe(200)
    expect(login.headers.get('set-cookie')).toContain(SESSION_COOKIE)
    const loggedIn = (await login.json()) as Bootstrap
    expect(loggedIn.user?.login).toBe('admin')
    expect(loggedIn.openShiftPointId).toBe(pointB.id)
  })

  it('возвращает в bootstrap точку открытой смены, а не первую точку', async () => {
    const response = await fetch(`${baseUrl}/bootstrap`, { headers: headers() })
    expect(response.status).toBe(200)
    const data = (await response.json()) as Bootstrap
    expect(data.points.map((point) => point.id)).toEqual([pointA.id, pointB.id])
    expect(data.currentPointId).toBe(pointB.id)
    expect(data.openShiftPointId).toBe(pointB.id)
    // Новая установка не печатает чеки, пока режим не включён в настройках.
    expect(data.settings.fiscalEnabled).toBe(false)
  })

  it('не кеширует ответы и отдаёт склад выбранной точки', async () => {
    const stockA = await fetch(`${baseUrl}/stock`, {
      headers: headers({ 'X-Point-Id': pointA.id }),
    })
    expect(stockA.status).toBe(200)
    // Остатки зависят от X-Point-Id: кеш браузера не должен возвращать
    // данные другой точки после переключения.
    expect(stockA.headers.get('cache-control')).toContain('no-store')
    const dataA = (await stockA.json()) as { point: Point; rows: unknown[] }
    expect(dataA.point.id).toBe(pointA.id)

    const stockB = await fetch(`${baseUrl}/stock`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(stockB.status).toBe(200)
    const dataB = (await stockB.json()) as { point: Point; rows: unknown[] }
    expect(dataB.point.id).toBe(pointB.id)
  })

  it('не даёт оформить заказ и документ на точке без смены', async () => {
    const saleResponse = await fetch(`${baseUrl}/sales`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointA.id }),
      body: JSON.stringify({ pointId: pointA.id, items: [] }),
    })
    expect(saleResponse.status).toBe(400)
    expect(((await saleResponse.json()) as { error: string }).error).toMatch(
      /только на точке открытой смены/,
    )

    const ownSaleResponse = await fetch(`${baseUrl}/sales`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({ pointId: pointB.id, items: [] }),
    })
    expect(ownSaleResponse.status).toBe(400)
    expect(((await ownSaleResponse.json()) as { error: string }).error).toMatch(
      /Добавьте хотя бы один товар/,
    )

    const stockResponse = await fetch(`${baseUrl}/documents`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({ type: 'receipt', pointId: pointA.id, items: [] }),
    })
    expect(stockResponse.status).toBe(400)
    expect(((await stockResponse.json()) as { error: string }).error).toMatch(
      /только на точке открытой смены/,
    )

    // На точке смены документ проходит проверку смены и упирается уже в
    // содержательную валидацию — значит, рабочий склад не заблокирован.
    const ownStockResponse = await fetch(`${baseUrl}/documents`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({ type: 'receipt', pointId: pointB.id, items: [] }),
    })
    expect(ownStockResponse.status).toBe(400)
    expect(((await ownStockResponse.json()) as { error: string }).error).toMatch(
      /Добавьте хотя бы один товар/,
    )

    const stateResponse = await fetch(`${baseUrl}/cash/shift/current`, {
      headers: headers({ 'X-Point-Id': pointA.id }),
    })
    expect(stateResponse.status).toBe(200)
    const state = (await stateResponse.json()) as CashShiftState
    expect(state.shift).toBeNull()
    expect(state.userShift?.pointId).toBe(pointB.id)

    // Без явного заголовка сервер тоже выбирает точку смены, а не первую.
    const defaultStateResponse = await fetch(`${baseUrl}/cash/shift/current`, {
      headers: headers(),
    })
    const defaultState = (await defaultStateResponse.json()) as CashShiftState
    expect(defaultState.shift?.pointId).toBe(pointB.id)
  })

  it('переводит созданный заказ в предзаказ через API', async () => {
    const product = createProduct(db, {
      name: 'Товар',
      sku: 'API-1',
      unit: 'шт',
      price: 1000,
      cost: 600,
      minStock: 0,
      kind: 'product',
    })
    const createdResponse = await fetch(`${baseUrl}/sales`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({
        pointId: pointB.id,
        items: [{ productId: product.id, qty: 1 }],
      }),
    })
    expect(createdResponse.status).toBe(201)
    const created = (await createdResponse.json()) as Sale
    expect(created.status).toBe('new')

    const convertedResponse = await fetch(`${baseUrl}/sales/${created.id}/preorder`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(convertedResponse.status).toBe(200)
    const converted = (await convertedResponse.json()) as Sale
    expect(converted.status).toBe('preorder')

    const preordersResponse = await fetch(`${baseUrl}/preorders`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(preordersResponse.status).toBe(200)
    const preorders = (await preordersResponse.json()) as Sale[]
    expect(preorders.map((sale) => sale.id)).toContain(created.id)
  })

  it('каталог кассы отдаёт резерв и исключает собственный заказ при правке', async () => {
    const product = createProduct(db, {
      name: 'Товар с резервом',
      sku: 'API-RESERVE-1',
      unit: 'шт',
      price: 1000,
      cost: 600,
      minStock: 0,
      kind: 'product',
    })
    createDocument(db, {
      type: 'receipt',
      fromPointId: pointB.id,
      authorId: adminId,
      items: [{ productId: product.id, qty: 10 }],
    })

    const createdResponse = await fetch(`${baseUrl}/sales`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({
        pointId: pointB.id,
        items: [{ productId: product.id, qty: 3 }],
      }),
    })
    expect(createdResponse.status).toBe(201)
    const created = (await createdResponse.json()) as SaleDetail

    const catalogResponse = await fetch(`${baseUrl}/sales/catalog`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(catalogResponse.status).toBe(200)
    const catalog = (await catalogResponse.json()) as Product[]
    expect(catalog.find((item) => item.id === product.id)).toMatchObject({
      stock: 10,
      reserved: 3,
      available: 7,
    })

    // При правке заказа его собственный резерв не должен уменьшать остаток.
    const editCatalogResponse = await fetch(
      `${baseUrl}/sales/catalog?excludeSaleId=${encodeURIComponent(created.id)}`,
      { headers: headers({ 'X-Point-Id': pointB.id }) },
    )
    expect(editCatalogResponse.status).toBe(200)
    const editCatalog = (await editCatalogResponse.json()) as Product[]
    expect(editCatalog.find((item) => item.id === product.id)).toMatchObject({
      stock: 10,
      reserved: 0,
      available: 10,
    })
  })

  it('редактирует непроведённый заказ через API', async () => {
    const product = createProduct(db, {
      name: 'Товар для правки',
      sku: 'API-EDIT-1',
      unit: 'шт',
      price: 1000,
      cost: 600,
      minStock: 0,
      kind: 'product',
    })
    const createdResponse = await fetch(`${baseUrl}/sales`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({
        pointId: pointB.id,
        items: [{ productId: product.id, qty: 1 }],
        comment: 'До правки',
      }),
    })
    expect(createdResponse.status).toBe(201)
    const created = (await createdResponse.json()) as SaleDetail
    expect(created.total).toBe(1000)

    const updatedResponse = await fetch(`${baseUrl}/sales/${created.id}`, {
      method: 'PATCH',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({
        items: [{ productId: product.id, qty: 2 }],
        comment: 'После правки',
        discountPercent: 10,
      }),
    })
    expect(updatedResponse.status).toBe(200)
    const updated = (await updatedResponse.json()) as SaleDetail
    expect(updated.id).toBe(created.id)
    expect(updated.number).toBe(created.number)
    expect(updated.status).toBe('new')
    expect(updated.items).toHaveLength(1)
    expect(updated.items[0].qty).toBe(2)
    expect(updated.subtotal).toBe(2000)
    expect(updated.discountPercent).toBe(10)
    expect(updated.total).toBe(1800)
    expect(updated.comment).toBe('После правки')
    expect(updated.paidTotal).toBe(0)
  })

  it('удаляет непроведённый заказ через API', async () => {
    const product = createProduct(db, {
      name: 'Товар для удаления',
      sku: 'API-DELETE-1',
      unit: 'шт',
      price: 1000,
      cost: 600,
      minStock: 0,
      kind: 'product',
    })
    const createdResponse = await fetch(`${baseUrl}/sales`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({
        pointId: pointB.id,
        items: [{ productId: product.id, qty: 1 }],
      }),
    })
    expect(createdResponse.status).toBe(201)
    const created = (await createdResponse.json()) as SaleDetail

    const deletedResponse = await fetch(`${baseUrl}/sales/${created.id}`, {
      method: 'DELETE',
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(deletedResponse.status).toBe(200)
    expect(await deletedResponse.json()).toEqual({ ok: true })

    const missingResponse = await fetch(`${baseUrl}/sales/${created.id}`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(missingResponse.status).toBe(404)

    const salesResponse = await fetch(`${baseUrl}/sales`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    const sales = (await salesResponse.json()) as Sale[]
    expect(sales.map((sale) => sale.id)).not.toContain(created.id)
  })

  it('удаляет оплату из непроведённого заказа через API', async () => {
    const product = createProduct(db, {
      name: 'Товар для удаления оплаты',
      sku: 'API-DELETE-PAY-1',
      unit: 'шт',
      price: 1000,
      cost: 600,
      minStock: 0,
      kind: 'product',
    })
    const createdResponse = await fetch(`${baseUrl}/sales`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({
        pointId: pointB.id,
        items: [{ productId: product.id, qty: 1 }],
      }),
    })
    expect(createdResponse.status).toBe(201)
    const created = (await createdResponse.json()) as SaleDetail

    const paidResponse = await fetch(`${baseUrl}/sales/${created.id}/payments`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({ payments: [{ method: 'cash', amount: 300 }] }),
    })
    expect(paidResponse.status).toBe(200)
    const paid = (await paidResponse.json()) as SaleDetail
    expect(paid.payments).toHaveLength(1)

    const paymentResponse = await fetch(
      `${baseUrl}/sales/${created.id}/payments/${paid.payments[0].id}`,
      {
        method: 'DELETE',
        headers: headers({ 'X-Point-Id': pointB.id }),
      },
    )
    expect(paymentResponse.status).toBe(200)
    const updated = (await paymentResponse.json()) as SaleDetail
    expect(updated.paidTotal).toBe(0)
    expect(updated.payments).toHaveLength(0)
    expect(updated.due).toBe(1000)

    const deletedResponse = await fetch(`${baseUrl}/sales/${created.id}`, {
      method: 'DELETE',
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(deletedResponse.status).toBe(200)

    const missingResponse = await fetch(`${baseUrl}/sales/${created.id}`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(missingResponse.status).toBe(404)
  })

  it('сохраняет юрлицо точки и отдаёт его в bootstrap', async () => {
    const company = {
      name: 'ООО «Точка Б»',
      inn: '507700256163',
      kpp: '507701001',
      ogrn: '1157746000000',
      address: 'г. Серпухов, ул. Ленина, 1',
      phone: '+7 900 000-00-00',
      email: 'point-b@example.ru',
    }
    const response = await fetch(`${baseUrl}/points/${pointB.id}`, {
      method: 'PATCH',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({
        name: pointB.name,
        code: pointB.code,
        address: pointB.address,
        phone: pointB.phone,
        company,
        active: true,
      }),
    })
    expect(response.status).toBe(200)
    const updated = (await response.json()) as Point
    expect(updated.company).toEqual(company)

    const bootstrapResponse = await fetch(`${baseUrl}/bootstrap`, { headers: headers() })
    const data = (await bootstrapResponse.json()) as Bootstrap
    expect(data.points.find((point) => point.id === pointB.id)?.company).toEqual(company)
    // У второй точки юрлицо не задавалось: она продолжает использовать
    // общие реквизиты из настроек.
    expect(data.points.find((point) => point.id === pointA.id)?.company.name).toBe('')
  })
})

describe('Экспорт и резервная копия', () => {
  it('отдаёт журнал продаж и сводку как Excel-совместимый файл', async () => {
    const sales = await fetch(`${baseUrl}/export/sales?all=1`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(sales.status).toBe(200)
    expect(sales.headers.get('content-type')).toContain('application/vnd.ms-excel')
    expect(sales.headers.get('content-disposition')).toMatch(/selfcrm-sales-.*\.xls/)
    // fetch().text() удаляет BOM, поэтому проверяем исходные байты ответа.
    const salesBytes = Buffer.from(await sales.arrayBuffer())
    expect(salesBytes.subarray(0, 3).toString('hex')).toBe('efbbbf')
    const salesText = salesBytes.toString('utf8')
    expect(salesText).toContain('Продажи')
    expect(salesText).toContain('>Номер</b></font>')

    const stats = await fetch(`${baseUrl}/export/stats`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(stats.status).toBe(200)
    expect(await stats.text()).toContain('Сводка точки')

    const unknown = await fetch(`${baseUrl}/export/unknown`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(unknown.status).toBe(404)
  })

  it('фильтрует «Каталог XLS» по позициям на минимуме', async () => {
    const low = createProduct(db, {
      name: 'Низкий остаток',
      sku: 'LOW-1',
      unit: 'шт',
      price: 100,
      cost: 50,
      minStock: 5,
      kind: 'product',
    })
    const enough = createProduct(db, {
      name: 'Достаточный остаток',
      sku: 'OK-1',
      unit: 'шт',
      price: 100,
      cost: 50,
      minStock: 0,
      kind: 'product',
    })
    createDocument(db, {
      type: 'receipt',
      fromPointId: pointB.id,
      authorId: adminId,
      items: [
        { productId: low.id, qty: 1 },
        { productId: enough.id, qty: 10 },
      ],
    })

    const response = await fetch(`${baseUrl}/export/products?low=1`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('Низкий остаток')
    expect(text).not.toContain('Достаточный остаток')
  })

  it('отдаёт журналы страницами и ищет кириллицу на сервере', async () => {
    const product = createProduct(db, {
      name: 'Кофе',
      sku: 'COF-1',
      barcode: '4600000000001',
      unit: 'шт',
      price: 500,
      cost: 300,
      minStock: 0,
      kind: 'product',
    })
    for (const name of ['Анна', 'Борис', 'Анна']) {
      createOrder(db, {
        pointId: pointB.id,
        authorId: adminId,
        items: [{ productId: product.id, qty: 1 }],
        customer: { name, phone: `+7 999 000-00-0${name === 'Анна' ? 1 : 2}` },
      })
    }
    createDocument(db, {
      type: 'receipt',
      fromPointId: pointB.id,
      authorId: adminId,
      comment: 'Поставка кофе',
      items: [{ productId: product.id, qty: 5 }],
    })
    createDocument(db, {
      type: 'receipt',
      fromPointId: pointB.id,
      authorId: adminId,
      comment: 'Поставка чая',
      items: [{ productId: product.id, qty: 2 }],
    })

    const sales = await fetch(`${baseUrl}/sales?page=1&pageSize=2&query=анна`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(sales.status).toBe(200)
    const salesPage = (await sales.json()) as {
      items: Sale[]
      total: number
      page: number
      pageSize: number
      pageCount: number
      summary: { total: number; unpaidCount: number }
    }
    expect(salesPage.items).toHaveLength(2)
    expect(salesPage).toMatchObject({ total: 2, page: 1, pageSize: 2, pageCount: 1 })
    expect(salesPage.summary.total).toBe(2)
    expect(salesPage.summary.unpaidCount).toBe(2)

    const secondPage = await fetch(`${baseUrl}/sales?page=2&pageSize=2`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    const second = (await secondPage.json()) as { items: Sale[]; total: number }
    expect(second.total).toBe(3)
    expect(second.items).toHaveLength(1)

    const customers = await fetch(`${baseUrl}/customers?page=1&pageSize=1&query=АННА`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    const customersPage = (await customers.json()) as { items: unknown[]; total: number }
    expect(customersPage.total).toBe(1)
    expect(customersPage.items).toHaveLength(1)

    const documents = await fetch(
      `${baseUrl}/documents?page=1&pageSize=1&includeSales=1&query=поставка`,
      { headers: headers({ 'X-Point-Id': pointB.id }) },
    )
    const documentsPage = (await documents.json()) as {
      items: StockDocument[]
      total: number
      pageCount: number
    }
    expect(documentsPage.total).toBe(2)
    expect(documentsPage.pageCount).toBe(2)
    expect(documentsPage.items).toHaveLength(1)

    const stats = await fetch(`${baseUrl}/stats`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    const pointStats = (await stats.json()) as { documentsThisMonth: number }
    expect(pointStats.documentsThisMonth).toBe(2)
  })

  it('не разрешает два товара с одинаковым штрихкодом', async () => {
    const base = {
      sku: 'BAR-1',
      barcode: '4600000000002',
      unit: 'шт',
      price: 100,
      cost: 50,
      minStock: 0,
      kind: 'product',
    }
    const first = await fetch(`${baseUrl}/products`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({ ...base, name: 'Первый' }),
    })
    expect(first.status).toBe(201)
    expect(((await first.json()) as Product).barcode).toBe(base.barcode)

    const duplicate = await fetch(`${baseUrl}/products`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({ ...base, name: 'Второй', sku: 'BAR-2' }),
    })
    expect(duplicate.status).toBe(400)
    expect(await duplicate.text()).toContain('уже используется')
  })

  it('скачивает ZIP-бэкап и не отдаёт его без сессии', async () => {
    const response = await fetch(`${baseUrl}/backup`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/zip')
    expect(response.headers.get('content-disposition')).toMatch(
      /selfcrm-retail-backup-.*\.zip/,
    )
    const buffer = Buffer.from(await response.arrayBuffer())
    expect(buffer.subarray(0, 4).toString('hex')).toBe('504b0304')

    const anonymous = await fetch(`${baseUrl}/backup`)
    expect(anonymous.status).toBe(401)
  })
})

describe('API перемещений, отчётов и журнала кассы', () => {
  it('создаёт перемещение при открытой смене на другой точке и проводит его подтверждением', async () => {
    const product = createProduct(db, {
      name: 'Товар перемещения',
      sku: 'API-TRANSFER-1',
      unit: 'шт',
      price: 1000,
      cost: 600,
      minStock: 0,
      kind: 'product',
    })
    // Остаток на точке А кладём напрямую: смена администратора открыта на Б,
    // и обычный приход туда сервер справедливо отклонит.
    db.prepare('INSERT INTO stock (warehouse_id, product_id, qty) VALUES (?, ?, ?)').run(
      pointA.warehouseId,
      product.id,
      10,
    )

    // Обычный документ по-прежнему требует смену на своей точке.
    const blocked = await fetch(`${baseUrl}/documents`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointA.id }),
      body: JSON.stringify({
        type: 'writeoff',
        pointId: pointA.id,
        items: [{ productId: product.id, qty: 1 }],
      }),
    })
    expect(blocked.status).toBe(400)
    expect(await blocked.text()).toContain('только на точке открытой смены')

    // А перемещение — доступно: товар возят во время работы точек.
    const createdResponse = await fetch(`${baseUrl}/transfers`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointA.id }),
      body: JSON.stringify({
        fromPointId: pointA.id,
        toPointId: pointB.id,
        comment: 'Вечерняя доставка',
        items: [{ productId: product.id, qty: 4 }],
      }),
    })
    expect(createdResponse.status).toBe(201)
    const created = (await createdResponse.json()) as StockDocument
    expect(created.transferStatus).toBe('draft')

    const shippedResponse = await fetch(`${baseUrl}/transfers/${created.id}/ship`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointA.id }),
      body: JSON.stringify({}),
    })
    expect(shippedResponse.status).toBe(200)
    expect(((await shippedResponse.json()) as StockDocument).transferStatus).toBe('in_transit')

    const confirmedResponse = await fetch(`${baseUrl}/transfers/${created.id}/confirm`, {
      method: 'POST',
      headers: headers({ 'X-Point-Id': pointB.id }),
      body: JSON.stringify({}),
    })
    expect(confirmedResponse.status).toBe(200)
    const confirmed = (await confirmedResponse.json()) as StockDocument
    expect(confirmed.transferStatus).toBe('done')

    const stockAResponse = await fetch(`${baseUrl}/stock`, {
      headers: headers({ 'X-Point-Id': pointA.id }),
    })
    const stockA = (await stockAResponse.json()) as {
      rows: Array<{ productId: string; qty: number }>
    }
    expect(stockA.rows.find((row) => row.productId === product.id)?.qty).toBe(6)

    const stockBResponse = await fetch(`${baseUrl}/stock`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    const stockB = (await stockBResponse.json()) as {
      rows: Array<{ productId: string; qty: number }>
    }
    expect(stockB.rows.find((row) => row.productId === product.id)?.qty).toBe(4)

    const listResponse = await fetch(`${baseUrl}/transfers?all=1&status=done&page=1&pageSize=25`, {
      headers: headers({ 'X-Point-Id': pointB.id }),
    })
    expect(listResponse.status).toBe(200)
    const page = (await listResponse.json()) as { items: StockDocument[]; total: number }
    expect(page.total).toBe(1)
    expect(page.items[0].id).toBe(created.id)
    expect(page.items[0].confirmedByName).toBe('Администратор')
  })

  it('отдаёт сводку за период и журнал кассы без открытой смены', async () => {
    const today = new Date()
    const pad = (value: number) => String(value).padStart(2, '0')
    const date = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`

    const reportResponse = await fetch(
      `${baseUrl}/reports/period?from=${date}&to=${date}&all=1`,
      { headers: headers({ 'X-Point-Id': pointA.id }) },
    )
    expect(reportResponse.status).toBe(200)
    const report = (await reportResponse.json()) as {
      from: string
      to: string
      totals: { revenue: number }
      days: unknown[]
    }
    expect(report.from).toBe(date)
    expect(report.to).toBe(date)
    expect(report.days.length).toBe(1)
    expect(report.totals.revenue).toBe(0)

    const journalResponse = await fetch(`${baseUrl}/cash/journal?from=${date}&to=${date}&all=1`, {
      headers: headers({ 'X-Point-Id': pointA.id }),
    })
    expect(journalResponse.status).toBe(200)
    const journal = (await journalResponse.json()) as {
      entries: unknown[]
      summary: { net: number }
      page: number
      pageCount: number
    }
    expect(journal.entries.length).toBe(0)
    expect(journal.summary.net).toBe(0)
    expect(journal.page).toBe(1)
    expect(journal.pageCount).toBe(1)

    const exportResponse = await fetch(
      `${baseUrl}/export/period?from=${date}&to=${date}&all=1`,
      { headers: headers({ 'X-Point-Id': pointA.id }) },
    )
    expect(exportResponse.status).toBe(200)
    expect(exportResponse.headers.get('content-type')).toContain('application/vnd.ms-excel')
  })

// Проверки, которые видит внешний клиент: размер запроса, ответ на неверный
// логин, флаги cookie и разграничение доступа к сотрудникам.
describe('Безопасность API', () => {
  it('слишком большое тело возвращает 413, а не 500', async () => {
    const response = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'x', pad: 'a'.repeat(1_100_000) }),
    })
    expect(response.status).toBe(413)
    expect(((await response.json()) as { error: string }).error).toBe('Запрос слишком большой')
  })

  it('не раскрывает, заведён ли логин', async () => {
    const wrongPassword = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'wrong-password' }),
    })
    const unknownLogin = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'nobody', password: 'wrong-password' }),
    })
    expect(wrongPassword.status).toBe(401)
    expect(unknownLogin.status).toBe(401)
    expect(await wrongPassword.text()).toBe(await unknownLogin.text())
  })

  it('ставит сессию в HttpOnly-cookie с SameSite=Strict', async () => {
    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password123' }),
    })
    const setCookie = login.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Strict')
  })

  it('ограничивает перебор пароля', async () => {
    const statuses: number[] = []
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: 'audit-target', password: 'wrong-password' }),
      })
      statuses.push(response.status)
    }
    expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true)
    expect(statuses[10]).toBe(429)
  })

  it('создаёт сотрудника без утечки пароля и закрывает ему список пользователей', async () => {
    const createdResponse = await fetch(`${baseUrl}/users`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        login: 'seller',
        name: 'Продавец',
        password: 'seller-pass-1',
        role: 'user',
        permissions: { ...DEFAULT_USER_PERMISSIONS, points: [pointB.id] },
      }),
    })
    expect(createdResponse.status).toBe(201)
    const created = (await createdResponse.json()) as Record<string, unknown>
    expect(created).not.toHaveProperty('password')
    expect(JSON.stringify(created)).not.toContain('scrypt$')

    const sellerLogin = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'seller', password: 'seller-pass-1' }),
    })
    expect(sellerLogin.status).toBe(200)
    const sellerCookie = (sellerLogin.headers.get('set-cookie') ?? '').split(';')[0]

    const forbiddenResponse = await fetch(`${baseUrl}/users`, {
      headers: { Cookie: sellerCookie },
    })
    expect(forbiddenResponse.status).toBe(403)
  })
})

})
