import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import express from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createApiRouter } from '../server/api.js'
import { LoginLimiter, SESSION_COOKIE, createSession, hashPassword } from '../server/auth.js'
import { closeShift, openShift } from '../server/cash.js'
import { SCHEMA_VERSION, openDatabase, readMeta } from '../server/db.js'
import type { ServerConfig } from '../server/env.js'
import {
  createFiscalDevice,
  deleteFiscalDevice,
  drainFiscalQueue,
  markReceiptPrinted,
  fiscalAlerts,
  getFiscalReceipt,
  listFiscalReceipts,
  printTestFiscalReceipt,
  queueReceiptCopy,
  queueZReportReceipt,
  receiptPrintData,
  registerFiscalProvider,
  retryFiscalReceipt,
  skipFiscalReceipt,
  updateFiscalDevice,
} from '../server/fiscal.js'
import type { FiscalPrintResult } from '../server/fiscal.js'
import { createOrder, payOrder, returnSale } from '../server/sales.js'
import { runSetup } from '../server/setup.js'
import { createDocument } from '../server/stock.js'
import { createProduct, listPoints, setAppSettings } from '../server/store.js'
import { insertUser } from '../server/users.js'
import { DatabaseSync as SqliteDatabase } from './node-sqlite.js'
import { normalizePermissions } from '../shared/permissions.js'
import type {
  Bootstrap,
  FiscalDevice,
  FiscalReceipt,
  Point,
  Product,
  SaleDetail,
} from '../shared/types.js'

// Фискальный слой: чек создаётся при проведении продажи, ошибка ККТ не
// отменяет продажу, повтор печатает только несостоявшийся чек. HTTP-часть
// проверяет, что оборудование закрыто правом fiscalManage.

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
let point: Point
let adminId: string
let sellerCookie = ''
let product: Product

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return { 'Content-Type': 'application/json', Cookie: cookie, 'X-Point-Id': point.id, ...extra }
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
  point = listPoints(db)[0]
  openShift(db, { pointId: point.id, authorId: adminId, openingCash: 0 })
  // Фискальные тесты проверяют сам контур ККТ, поэтому режим включаем явно:
  // по умолчанию новая установка работает без чеков.
  setAppSettings(db, { fiscalEnabled: true })
  product = createProduct(db, {
    name: 'Кофе',
    sku: 'FISCAL-1',
    unit: 'шт',
    price: 1000,
    cost: 600,
    minStock: 0,
    kind: 'product',
  })
  createDocument(db, {
    type: 'receipt',
    fromPointId: point.id,
    authorId: adminId,
    items: [{ productId: product.id, qty: 10 }],
  })

  const seller = insertUser(db, {
    login: 'seller',
    name: 'Продавец',
    passwordHash: hashPassword('password123'),
    role: 'user',
    permissions: normalizePermissions({ points: [point.id] }, [point.id]),
  })
  sellerCookie = `${SESSION_COOKIE}=${createSession(db, seller.id).token}`
  cookie = `${SESSION_COOKIE}=${createSession(db, adminId).token}`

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
})

function paySale(fulfill = true): SaleDetail {
  const sale = createOrder(db, {
    pointId: point.id,
    authorId: adminId,
    items: [{ productId: product.id, qty: 2 }],
  })
  return payOrder(db, {
    saleId: sale.id,
    authorId: adminId,
    payments: [{ method: 'cash', amount: sale.total }],
    fulfill,
  })
}

function addDevice(name = 'Касса'): FiscalDevice {
  return createFiscalDevice(db, { pointId: point.id, name })
}


describe('чек при проведении продажи', () => {
  it('без подключённой ККТ продажа проходит без чека', () => {
    const sale = paySale()
    expect(sale.status).toBe('paid')
    expect(sale.fiscal).toEqual([])
    expect(listFiscalReceipts(db, { pointIds: [point.id] })).toEqual([])
  })

  it('эмулятор регистрирует чек с номером ФД и фискальным признаком', () => {
    addDevice()
    const sale = paySale()
    expect(sale.status).toBe('paid')
    expect(sale.fiscal).toHaveLength(1)

    const receipt = sale.fiscal[0]
    expect(receipt.type).toBe('sale')
    expect(receipt.status).toBe('printed')
    expect(receipt.total).toBe(sale.total)
    expect(receipt.fdNumber).toBe('1001')
    expect(receipt.fiscalSign).toMatch(/^\d{10}$/)
    expect(receipt.shiftNumber).toBe('1')
    expect(receipt.printedAt).not.toBeNull()
    expect(receipt.error).toBe('')
  })

  it('следующий чек получает следующий номер ФД', () => {
    addDevice()
    const first = paySale()
    const second = paySale()
    expect(first.fiscal[0].fdNumber).toBe('1001')
    expect(second.fiscal[0].fdNumber).toBe('1002')
    expect(second.fiscal[0].fiscalSign).not.toBe(first.fiscal[0].fiscalSign)
  })

  it('на одну продажу создаётся ровно один чек', () => {
    addDevice()
    const sale = paySale()
    const receipt: FiscalReceipt | null = getFiscalReceipt(db, sale.fiscal[0].id)
    expect(receipt?.status).toBe('printed')
    expect(sale.fiscal).toHaveLength(1)
    expect(listFiscalReceipts(db, { pointIds: [point.id], saleId: sale.id })).toHaveLength(1)
  })

  it('ошибка печати не отменяет продажу, а чек можно повторить', () => {
    const device = addDevice()
    updateFiscalDevice(db, device.id, { pointId: point.id, active: false })

    const sale = paySale()
    expect(sale.status).toBe('paid')
    expect(sale.fiscal).toHaveLength(1)
    const failed = sale.fiscal[0]
    expect(failed.status).toBe('failed')
    expect(failed.error).toMatch(/отключено/)
    expect(failed.fdNumber).toBe('')

    updateFiscalDevice(db, device.id, { pointId: point.id, active: true })
    const retried = retryFiscalReceipt(db, failed.id)
    expect(retried.status).toBe('printed')
    expect(retried.id).toBe(failed.id)
    expect(retried.fdNumber).toBe('1001')
    expect(retried.attempts).toBe(2)
    expect(retried.error).toBe('')
  })

  it('уже напечатанный чек не повторяется', () => {
    addDevice()
    const sale = paySale()
    const printed = sale.fiscal[0]
    expect(() => retryFiscalReceipt(db, printed.id)).toThrowError(/уже зарегистрирован/)
    expect(getFiscalReceipt(db, printed.id)?.attempts).toBe(1)
  })

  it('тестовая печать создаёт служебный чек без денег', () => {
    const device = addDevice()
    const receipt = printTestFiscalReceipt(db, device.id)
    expect(receipt.type).toBe('test')
    expect(receipt.status).toBe('printed')
    expect(receipt.total).toBe(0)
    expect(receipt.fdNumber).toBe('1001')
    expect(receipt.saleId).toBeNull()
  })

  it('устройство с чеками удалить нельзя, но можно отключить', () => {
    const device = addDevice()
    paySale()
    expect(() => deleteFiscalDevice(db, device.id)).toThrowError(/есть чеки/)

    const disabled = updateFiscalDevice(db, device.id, { pointId: point.id, active: false })
    expect(disabled.active).toBe(false)
    expect(disabled.receiptsCount).toBe(1)
  })

  it('облачный провайдер пока отклоняется с понятной ошибкой', () => {
    expect(() =>
      createFiscalDevice(db, { pointId: point.id, name: 'Облако', kind: 'cloud' }),
    ).toThrowError(/не подключён/)
  })
})

// Режим без фискализации: CRM ведёт учёт, но чеки не создаются и не
// печатаются. Проверяем, что это не мешает продажам, возвратам и смене.
describe('режим без фискализации', () => {
  it('по умолчанию выключен и не создаёт чек даже с подключённой ККТ', () => {
    addDevice()
    setAppSettings(db, { fiscalEnabled: false })
    const sale = paySale()
    expect(sale.status).toBe('paid')
    expect(sale.fiscal).toEqual([])
    expect(listFiscalReceipts(db, { pointIds: [point.id] })).toEqual([])
  })

  it('возврат и закрытие смены проходят без чеков', () => {
    addDevice()
    setAppSettings(db, { fiscalEnabled: false })
    const sale = paySale()
    const returned = returnSale(db, {
      saleId: sale.id,
      authorId: adminId,
      items: [{ productId: product.id, qty: 1 }],
      refundMethod: 'cash',
    })
    expect(returned.fiscal).toEqual([])

    const shift = closeShift(db, {
      pointId: point.id,
      authorId: adminId,
      actualCash: sale.total - 1000,
      actualCard: 0,
    })
    expect(listFiscalReceipts(db, { pointIds: [point.id], shiftId: shift.id })).toEqual([])
  })

  it('явные действия с чеками запрещены, пока режим выключен', () => {
    const device = addDevice()
    const sale = paySale()
    const printed = sale.fiscal[0]
    expect(printed.status).toBe('printed')

    setAppSettings(db, { fiscalEnabled: false })
    expect(() => queueReceiptCopy(db, printed.id)).toThrowError(/Фискализация выключена/)
    expect(() => printTestFiscalReceipt(db, device.id)).toThrowError(/Фискализация выключена/)
  })

  it('драйвер эмулятора при включении снова печатает чеки', () => {
    addDevice()
    setAppSettings(db, { fiscalEnabled: false })
    expect(paySale().fiscal).toEqual([])
    setAppSettings(db, { fiscalEnabled: true })
    const sale = paySale()
    expect(sale.fiscal).toHaveLength(1)
    expect(sale.fiscal[0].status).toBe('printed')
  })
})

describe('API оборудования', () => {
  it('администратор подключает ККТ, печатает тест и видит журнал', async () => {
    const createdResponse = await fetch(`${baseUrl}/fiscal/devices`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ pointId: point.id, name: 'Касса', fnNumber: '9999078900000001' }),
    })
    expect(createdResponse.status).toBe(201)
    const device = (await createdResponse.json()) as FiscalDevice
    expect(device.kind).toBe('emulator')
    expect(device.active).toBe(true)
    expect(device.pointId).toBe(point.id)

    const listResponse = await fetch(`${baseUrl}/fiscal/devices?all=1`, { headers: headers() })
    expect(listResponse.status).toBe(200)
    const devices = (await listResponse.json()) as FiscalDevice[]
    expect(devices.map((item) => item.id)).toContain(device.id)

    const testResponse = await fetch(`${baseUrl}/fiscal/devices/${device.id}/test`, {
      method: 'POST',
      headers: headers(),
    })
    expect(testResponse.status).toBe(201)
    const testReceipt = (await testResponse.json()) as FiscalReceipt
    expect(testReceipt.type).toBe('test')
    expect(testReceipt.status).toBe('printed')

    const retryResponse = await fetch(`${baseUrl}/fiscal/receipts/${testReceipt.id}/retry`, {
      method: 'POST',
      headers: headers(),
    })
    expect(retryResponse.status).toBe(400)

    const receiptsResponse = await fetch(`${baseUrl}/fiscal/receipts?all=1`, {
      headers: headers(),
    })
    expect(receiptsResponse.status).toBe(200)
    const receipts = (await receiptsResponse.json()) as FiscalReceipt[]
    expect(receipts.map((item) => item.id)).toContain(testReceipt.id)

    const deleteResponse = await fetch(`${baseUrl}/fiscal/devices/${device.id}`, {
      method: 'DELETE',
      headers: headers(),
    })
    expect(deleteResponse.status).toBe(400)
  })

  it('продавец без права fiscalManage не управляет оборудованием', async () => {
    const response = await fetch(`${baseUrl}/fiscal/devices?all=1`, {
      headers: { Cookie: sellerCookie, 'X-Point-Id': point.id },
    })
    expect(response.status).toBe(403)

    const createResponse = await fetch(`${baseUrl}/fiscal/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sellerCookie },
      body: JSON.stringify({ pointId: point.id, name: 'Касса' }),
    })
    expect(createResponse.status).toBe(403)

    const receiptsResponse = await fetch(`${baseUrl}/fiscal/receipts`, {
      headers: { Cookie: sellerCookie, 'X-Point-Id': point.id },
    })
    expect(receiptsResponse.status).toBe(403)
  })

  it('оплата через API фискализирует чек в ответе заказа', async () => {
    const deviceResponse = await fetch(`${baseUrl}/fiscal/devices`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ pointId: point.id, name: 'Касса' }),
    })
    expect(deviceResponse.status).toBe(201)

    const orderResponse = await fetch(`${baseUrl}/sales`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ pointId: point.id, items: [{ productId: product.id, qty: 1 }] }),
    })
    expect(orderResponse.status).toBe(201)
    const order = (await orderResponse.json()) as SaleDetail
    expect(order.fiscal).toEqual([])

    const payResponse = await fetch(`${baseUrl}/sales/${order.id}/payments`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        payments: [{ method: 'cash', amount: order.total }],
        fulfill: true,
      }),
    })
    expect(payResponse.status).toBe(200)
    const paid = (await payResponse.json()) as SaleDetail
    expect(paid.status).toBe('paid')
    expect(paid.fiscal).toHaveLength(1)
    expect(paid.fiscal[0].status).toBe('printed')
    expect(paid.fiscal[0].fdNumber).toBe('1001')
  })
})

describe('API режима работы', () => {
  it('режим читается в bootstrap и меняется только администратором', async () => {
    const bootResponse = await fetch(`${baseUrl}/bootstrap`, { headers: headers() })
    expect(bootResponse.status).toBe(200)
    const boot = (await bootResponse.json()) as Bootstrap
    expect(boot.settings.fiscalEnabled).toBe(true)

    const sellerPatch = await fetch(`${baseUrl}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: sellerCookie, 'X-Point-Id': point.id },
      body: JSON.stringify({ fiscalEnabled: false }),
    })
    expect(sellerPatch.status).toBe(403)

    const adminPatch = await fetch(`${baseUrl}/settings`, {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ fiscalEnabled: false }),
    })
    expect(adminPatch.status).toBe(200)
    const updated = (await adminPatch.json()) as { fiscalEnabled: boolean }
    expect(updated.fiscalEnabled).toBe(false)

    const sale = paySale()
    expect(sale.fiscal).toEqual([])
  })

  it('без булева значения режим не меняется', async () => {
    const response = await fetch(`${baseUrl}/settings`, {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ fiscalEnabled: 'yes' }),
    })
    expect(response.status).toBe(400)
  })

  it('выключение режима закрывает зависшую очередь как «без чека»', async () => {
    const device = createFiscalDevice(db, {
      pointId: point.id,
      name: 'АТОЛ 30Ф',
      kind: 'browser',
      settings: { url: 'http://127.0.0.1:9999/api/v2/' },
    })
    const sale = paySale()
    expect(sale.fiscal[0].status).toBe('queued')
    expect(device.kind).toBe('browser')

    const response = await fetch(`${baseUrl}/settings`, {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ fiscalEnabled: false }),
    })
    expect(response.status).toBe(200)
    const updated = (await response.json()) as {
      fiscalEnabled: boolean
      skippedReceipts: number
    }
    expect(updated.skippedReceipts).toBe(1)

    const receipt = getFiscalReceipt(db, sale.fiscal[0].id)
    expect(receipt?.status).toBe('skipped')
    expect(receipt?.error).toMatch(/Фискализация выключена/)
  })
})

describe('возвраты, Z-отчёт и копии', () => {
  it('возврат печатает отдельный чек возврата, привязанный к возврату и смене', () => {
    const device = addDevice()
    const sale = paySale()
    expect(sale.fiscal[0].status).toBe('printed')

    const returned = returnSale(db, {
      saleId: sale.id,
      authorId: adminId,
      items: [{ productId: product.id, qty: 1 }],
      refundMethod: 'cash',
    })

    const refund = returned.fiscal.find((item) => item.type === 'refund')
    expect(refund).toBeDefined()
    expect(refund?.status).toBe('printed')
    expect(refund?.total).toBe(1000)
    expect(refund?.returnId).not.toBeNull()
    expect(refund?.shiftId).not.toBeNull()
    expect(refund?.deviceId).toBe(device.id)
    // Чек продажи не перепечатывается: возврат — самостоятельный документ.
    expect(returned.fiscal.filter((item) => item.type === 'sale')).toHaveLength(1)
  })

  it('закрытие смены печатает Z-отчёт с итогами и не дублируется', () => {
    addDevice()
    paySale()
    const shift = closeShift(db, {
      pointId: point.id,
      authorId: adminId,
      actualCash: 2000,
      actualCard: 0,
    })

    const receipts = listFiscalReceipts(db, { pointIds: [point.id], shiftId: shift.id })
    const zReport = receipts.find((item) => item.type === 'z_report')
    expect(zReport?.status).toBe('printed')
    expect(zReport?.total).toBe(2000)
    expect(zReport?.fdNumber).toBe('1002')
    // Чек продажи тоже относится к закрытой смене.
    expect(receipts.some((item) => item.type === 'sale')).toBe(true)

    const again = queueZReportReceipt(db, shift.id)
    expect(again?.id).toBe(zReport?.id)
    expect(
      listFiscalReceipts(db, { pointIds: [point.id], shiftId: shift.id }).filter(
        (item) => item.type === 'z_report',
      ),
    ).toHaveLength(1)
  })

  it('копия печатается по зарегистрированному чеку и сохраняет расчёт', () => {
    addDevice()
    const sale = paySale()
    const source = sale.fiscal[0]

    const copy = queueReceiptCopy(db, source.id)
    expect(copy.type).toBe('copy')
    expect(copy.status).toBe('printed')
    expect(copy.total).toBe(source.total)
    expect(copy.saleId).toBe(sale.id)
    expect(copy.fdNumber).toBe('1002')
    expect(copy.fdNumber).not.toBe(source.fdNumber)
  })

  it('копия тестового и незарегистрированного чека запрещена', () => {
    const device = addDevice()
    const test = printTestFiscalReceipt(db, device.id)
    expect(() => queueReceiptCopy(db, test.id)).toThrowError(/Тестовый чек/)

    updateFiscalDevice(db, device.id, { pointId: point.id, active: false })
    const sale = paySale()
    expect(sale.fiscal[0].status).toBe('failed')
    expect(() => queueReceiptCopy(db, sale.fiscal[0].id)).toThrowError(/зарегистрированного/)
  })
})


// Дата в формате ГГГГ-ММ-ДД со сдвигом от сегодняшнего дня. Нужна, чтобы
// проверить границы срока ФН, не завися от текущей даты.
function isoDateInDays(days: number): string {
  const date = new Date()
  date.setDate(date.getDate() + days)
  return date.toISOString().slice(0, 10)
}

describe('предупреждения оборудования', () => {
  it('собирает отключение, ошибки печати и срок ФН', () => {
    const device = addDevice()
    expect(fiscalAlerts(db, [point.id])).toEqual([])

    updateFiscalDevice(db, device.id, { pointId: point.id, active: false })
    let alerts = fiscalAlerts(db, [point.id])
    expect(alerts.map((item) => item.code)).toContain('device_off')

    const sale = paySale()
    expect(sale.fiscal[0].status).toBe('failed')
    alerts = fiscalAlerts(db, [point.id])
    const failed = alerts.find((item) => item.code === 'failed_receipts')
    expect(failed?.severity).toBe('error')
    expect(failed?.receiptId).toBe(sale.fiscal[0].id)
    expect(failed?.deviceId).toBe(device.id)

    updateFiscalDevice(db, device.id, {
      pointId: point.id,
      active: true,
      fnEndDate: isoDateInDays(10),
    })
    alerts = fiscalAlerts(db, [point.id])
    expect(alerts.map((item) => item.code)).toContain('fn_expiring')
    expect(alerts.map((item) => item.code)).not.toContain('fn_expired')

    updateFiscalDevice(db, device.id, {
      pointId: point.id,
      fnEndDate: isoDateInDays(-3),
    })
    alerts = fiscalAlerts(db, [point.id])
    expect(alerts.map((item) => item.code)).toContain('fn_expired')
    expect(alerts.map((item) => item.code)).not.toContain('fn_expiring')
  })
})


describe('асинхронный провайдер', () => {
  it('чек остаётся в очереди до ответа ККТ и печатается по промису', async () => {
    let finish: ((result: FiscalPrintResult) => void) | null = null
    let calls = 0
    registerFiscalProvider({
      kind: 'agent',
      label: 'Тестовый агент',
      print() {
        calls += 1
        return new Promise<FiscalPrintResult>((resolve) => {
          finish = resolve
        })
      },
    })

    // Способ печати выбирается при подключении ККТ; пока провайдер не
    // настроен, устройство переводится напрямую — как после настройки агента.
    const device = addDevice()
    db.prepare("UPDATE fiscal_devices SET kind = 'agent' WHERE id = ?").run(device.id)

    const sale = paySale()
    const receiptId = sale.fiscal[0].id
    expect(sale.fiscal[0].status).toBe('queued')
    expect(calls).toBe(1)

    // Пока ответа нет, повторная обработка очереди не отправляет чек снова.
    drainFiscalQueue(db)
    expect(calls).toBe(1)

    finish?.({
      fdNumber: '5001',
      fiscalSign: '1234567890',
      shiftNumber: '1',
      printedAt: new Date().toISOString(),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const receipt = getFiscalReceipt(db, receiptId)
    expect(receipt?.status).toBe('printed')
    expect(receipt?.fdNumber).toBe('5001')
    expect(receipt?.fiscalSign).toBe('1234567890')
    expect(receipt?.attempts).toBe(1)
  })
})

describe('печать из браузера (веб-сервер АТОЛ)', () => {
  function sellerHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Cookie: sellerCookie,
      'X-Point-Id': point.id,
      ...extra,
    }
  }

  function addBrowserDevice(): FiscalDevice {
    return createFiscalDevice(db, {
      pointId: point.id,
      name: 'АТОЛ 30Ф',
      kind: 'browser',
      settings: {
        url: 'http://127.0.0.1:9999/api/v2/',
        taxationType: 'osn',
        vatType: 'vat20',
        paymentObject: 'service',
        cashier: 'Иванов И.И.',
      },
    })
  }

  it('устройство хранит настройки печати и нормализует адрес', () => {
    const device = addBrowserDevice()
    expect(device.kind).toBe('browser')
    expect(device.printSettings.url).toBe('http://127.0.0.1:9999/api/v2')
    expect(device.printSettings.taxationType).toBe('osn')
    expect(device.printSettings.vatType).toBe('vat20')
    expect(device.printSettings.paymentObject).toBe('service')
    expect(device.printSettings.cashier).toBe('Иванов И.И.')
  })

  it('продажа оставляет чек в очереди — печатает браузер', () => {
    addBrowserDevice()
    const sale = paySale()
    expect(sale.status).toBe('paid')
    expect(sale.fiscal).toHaveLength(1)
    expect(sale.fiscal[0].status).toBe('queued')
    expect(sale.fiscal[0].fdNumber).toBe('')
    expect(sale.fiscal[0].deviceKind).toBe('browser')
  })

  it('данные печати содержат снимок чека и настройки устройства', () => {
    addBrowserDevice()
    const sale = paySale()
    const data = receiptPrintData(db, sale.fiscal[0].id)
    expect(data.receipt.status).toBe('queued')
    expect(data.payload.operation).toBe('sale')
    expect(data.payload.items).toHaveLength(1)
    expect(data.payload.items[0].name).toBe('Кофе')
    expect(data.payload.payments[0]).toEqual({ method: 'cash', amount: sale.total })
    expect(data.device.kind).toBe('browser')
    expect(data.device.printSettings.taxationType).toBe('osn')
  })

  it('реквизиты ККТ переводят чек в printed, повтор запрещён', () => {
    addBrowserDevice()
    const sale = paySale()
    const id = sale.fiscal[0].id
    const printed = markReceiptPrinted(db, id, {
      fdNumber: 42,
      fiscalSign: '7777777777',
      shiftNumber: 3,
    })
    expect(printed.status).toBe('printed')
    expect(printed.fdNumber).toBe('42')
    expect(printed.fiscalSign).toBe('7777777777')
    expect(printed.shiftNumber).toBe('3')
    expect(printed.printedAt).not.toBeNull()
    expect(() =>
      markReceiptPrinted(db, id, { fdNumber: 43, fiscalSign: '1' }),
    ).toThrowError(/уже зарегистрирован/)
    expect(() => receiptPrintData(db, id)).toThrowError(/уже зарегистрирован/)
  })

  it('«без чека» закрывает очередь и сохраняет причину', () => {
    addBrowserDevice()
    const sale = paySale()
    const skipped = skipFiscalReceipt(db, sale.fiscal[0].id, 'нет бумаги')
    expect(skipped.status).toBe('skipped')
    expect(skipped.error).toBe('нет бумаги')
    expect(skipped.attempts).toBe(1)
    expect(() => receiptPrintData(db, skipped.id)).toThrowError(/без чека/)
  })

  it('тестовая печать в браузерном режиме недоступна', () => {
    const device = addBrowserDevice()
    expect(() => printTestFiscalReceipt(db, device.id)).toThrowError(/веб-сервером АТОЛ/)
  })

  it('Z-отчёт закрытой смены получает операцию z_report', () => {
    addBrowserDevice()
    paySale()
    const closed = closeShift(db, {
      pointId: point.id,
      authorId: adminId,
      actualCash: 2000,
      actualCard: 0,
    })
    const receipts = listFiscalReceipts(db, { pointIds: [point.id], shiftId: closed.id })
    const zReport = receipts.find((receipt) => receipt.type === 'z_report')
    expect(zReport?.status).toBe('queued')
    const data = receiptPrintData(db, zReport?.id ?? '')
    expect(data.payload.operation).toBe('z_report')
    expect(data.payload.zReport?.salesTotal).toBe(2000)
  })

  it('кассир печатает чек своей продажи и закрывает его без чека через API', async () => {
    addBrowserDevice()
    const sale = paySale()
    const receiptId = sale.fiscal[0].id

    const printResponse = await fetch(`${baseUrl}/fiscal/receipts/${receiptId}/print`, {
      headers: sellerHeaders(),
    })
    expect(printResponse.status).toBe(200)
    const printData = (await printResponse.json()) as {
      payload: { operation: string }
      device: FiscalDevice
    }
    expect(printData.payload.operation).toBe('sale')
    expect(printData.device.kind).toBe('browser')

    const printedResponse = await fetch(`${baseUrl}/fiscal/receipts/${receiptId}/printed`, {
      method: 'POST',
      headers: sellerHeaders(),
      body: JSON.stringify({ fdNumber: '501', fiscalSign: '1234567890', shiftNumber: '7' }),
    })
    expect(printedResponse.status).toBe(200)
    const printed = (await printedResponse.json()) as FiscalReceipt
    expect(printed.status).toBe('printed')
    expect(printed.fdNumber).toBe('501')

    const second = paySale()
    const skipResponse = await fetch(`${baseUrl}/fiscal/receipts/${second.fiscal[0].id}/skip`, {
      method: 'POST',
      headers: sellerHeaders(),
      body: JSON.stringify({ reason: 'ККТ недоступна' }),
    })
    expect(skipResponse.status).toBe(200)
    const skipped = (await skipResponse.json()) as FiscalReceipt
    expect(skipped.status).toBe('skipped')
    expect(skipped.error).toBe('ККТ недоступна')
  })

  it('кассир печатает Z-отчёт закрытой смены через API', async () => {
    addBrowserDevice()
    paySale()
    const closed = closeShift(db, {
      pointId: point.id,
      authorId: adminId,
      actualCash: 2000,
      actualCard: 0,
    })
    const listResponse = await fetch(`${baseUrl}/fiscal/receipts?shiftId=${closed.id}`, {
      headers: sellerHeaders(),
    })
    expect(listResponse.status).toBe(200)
    const receipts = (await listResponse.json()) as FiscalReceipt[]
    const zReport = receipts.find((receipt) => receipt.type === 'z_report')
    expect(zReport).toBeTruthy()
    const printResponse = await fetch(`${baseUrl}/fiscal/receipts/${zReport?.id}/print`, {
      headers: sellerHeaders(),
    })
    expect(printResponse.status).toBe(200)
  })
})

describe('миграция схемы', () => {
  it('база версии 8 получает колонку shift_id у фискальных чеков', () => {
    const dir = mkdtempSync(join(tmpdir(), 'selfcrm-fiscal-v8-'))
    const file = join(dir, 'selfcrm.sqlite')
    try {
      const legacy = new SqliteDatabase(file)
      legacy.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE fiscal_receipts (
          id TEXT PRIMARY KEY,
          sale_id TEXT,
          return_id TEXT,
          device_id TEXT NOT NULL,
          type TEXT NOT NULL DEFAULT 'sale',
          status TEXT NOT NULL DEFAULT 'queued',
          total REAL NOT NULL DEFAULT 0,
          payload TEXT NOT NULL DEFAULT '{}',
          fd_number TEXT NOT NULL DEFAULT '',
          fiscal_sign TEXT NOT NULL DEFAULT '',
          shift_number TEXT NOT NULL DEFAULT '',
          printed_at TEXT,
          error TEXT NOT NULL DEFAULT '',
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO meta (key, value) VALUES ('schema_version', '8');
      `)
      legacy.close()

      const migrated = openDatabase(file)
      const columns = migrated.prepare('PRAGMA table_info(fiscal_receipts)').all() as Array<{
        name: string
      }>
      expect(columns.map((column) => column.name)).toContain('shift_id')
      expect(readMeta(migrated, 'schema_version')).toBe(String(SCHEMA_VERSION))
      migrated.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

