import { beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../server/db.js'
import { runSetup } from '../server/setup.js'
import { createDocument } from '../server/stock.js'
import { addCashOperation, openShift } from '../server/cash.js'
import { createOrder, payOrder, returnSale } from '../server/sales.js'
import { createProduct, listPoints } from '../server/store.js'
import { buildCashJournal, buildPeriodReport, normalizeReportDate } from '../server/reports.js'
import type { Point, Product } from '../shared/types.js'

// Отчёты за период и журнал кассы: цифры собираются из первичных платежей,
// возвратов и кассовых операций, поэтому проверяем и суммы, и фильтры.

let db: DatabaseSync
let adminId: string
let point: Point
let coffee: Product
let today: string

function addStock(qty: number): void {
  createDocument(db, {
    type: 'receipt',
    fromPointId: point.id,
    authorId: adminId,
    items: [{ productId: coffee.id, qty }],
  })
}

beforeEach(() => {
  db = openDatabase(':memory:')
  const admin = runSetup(db, {
    adminName: 'Администратор',
    adminLogin: 'admin',
    adminPassword: 'password123',
    pointName: 'Точка',
  })
  adminId = admin.id
  point = listPoints(db)[0]
  coffee = createProduct(db, {
    name: 'Кофе',
    sku: 'SKU-1',
    unit: 'шт',
    price: 1000,
    cost: 700,
    minStock: 0,
    kind: 'product',
  })
  addStock(10)
  openShift(db, { pointId: point.id, authorId: adminId, openingCash: 0 })
  today = normalizeReportDate(undefined)

  // Две продажи: нал и карта.
  const cashSale = createOrder(db, {
    pointId: point.id,
    authorId: adminId,
    items: [{ productId: coffee.id, qty: 2 }],
  })
  payOrder(db, {
    saleId: cashSale.id,
    authorId: adminId,
    payments: [{ method: 'cash', amount: 2000 }],
    fulfill: true,
  })
  const cardSale = createOrder(db, {
    pointId: point.id,
    authorId: adminId,
    items: [{ productId: coffee.id, qty: 1 }],
  })
  payOrder(db, {
    saleId: cardSale.id,
    authorId: adminId,
    payments: [{ method: 'card', amount: 1000 }],
    fulfill: true,
  })

  // Возврат одной штуки наличными.
  returnSale(db, {
    saleId: cashSale.id,
    authorId: adminId,
    items: [{ productId: coffee.id, qty: 1 }],
    refundMethod: 'cash',
  })

  addCashOperation(db, {
    pointId: point.id,
    authorId: adminId,
    type: 'in',
    amount: 500,
    comment: 'Размен',
  })
  addCashOperation(db, {
    pointId: point.id,
    authorId: adminId,
    type: 'out',
    amount: 200,
    comment: 'Канцелярия',
  })
})

describe('сводка за период', () => {
  it('считает деньги, возвраты и прибыль по дням и точкам', () => {
    const report = buildPeriodReport(db, {
      pointIds: [point.id],
      from: today,
      to: today,
    })

    expect(report.totals.salesCount).toBe(2)
    expect(report.totals.revenue).toBe(3000)
    expect(report.totals.cashRevenue).toBe(2000)
    expect(report.totals.cardRevenue).toBe(1000)
    expect(report.totals.returnsCount).toBe(1)
    expect(report.totals.returnsTotal).toBe(1000)
    expect(report.totals.cashRefunds).toBe(1000)
    expect(report.totals.cardRefunds).toBe(0)
    // Себестоимость: 3 проданных минус 1 возвращённый = 2 × 700.
    expect(report.totals.costTotal).toBe(1400)
    expect(report.totals.profit).toBe(600)
    expect(report.totals.cashIn).toBe(500)
    expect(report.totals.cashOut).toBe(200)
    expect(report.totals.averageCheck).toBe(1500)
    expect(report.totals.shiftsCount).toBe(0)

    const day = report.days.find((item) => item.date === today)
    expect(day?.salesCount).toBe(2)
    expect(day?.revenue).toBe(3000)
    expect(day?.returnsTotal).toBe(1000)
    expect(day?.profit).toBe(600)

    expect(report.points).toHaveLength(1)
    expect(report.points[0].revenue).toBe(3000)
    expect(report.points[0].profit).toBe(600)

    expect(report.products).toHaveLength(1)
    expect(report.products[0].qty).toBe(2)
    expect(report.products[0].revenue).toBe(2000)
    expect(report.products[0].cost).toBe(1400)
    expect(report.products[0].profit).toBe(600)
  })

  it('возвращает нули за период без операций', () => {
    const report = buildPeriodReport(db, {
      pointIds: [point.id],
      from: '2020-01-01',
      to: '2020-01-02',
    })
    expect(report.totals.salesCount).toBe(0)
    expect(report.totals.revenue).toBe(0)
    expect(report.totals.profit).toBe(0)
    expect(report.products).toEqual([])
    expect(report.days).toHaveLength(2)
  })
})

describe('журнал кассы', () => {
  it('показывает продажи, возвраты и операции с итогами', () => {
    const journal = buildCashJournal(db, {
      pointIds: [point.id],
      from: today,
      to: today,
    })
    expect(journal.total).toBe(5)
    expect(journal.summary.cashIn).toBe(2500)
    expect(journal.summary.cardIn).toBe(1000)
    expect(journal.summary.cashOut).toBe(1200)
    expect(journal.summary.cardOut).toBe(0)
    expect(journal.summary.net).toBe(2300)

    const sale = journal.entries.find(
      (entry) => entry.kind === 'sale' && entry.saleNumber === 'ПРД-000001',
    )
    expect(sale?.saleNumber).toBe('ПРД-000001')
    expect(sale?.saleId).toBeTruthy()
    expect(sale?.direction).toBe('in')

    const refund = journal.entries.find((entry) => entry.kind === 'refund')
    expect(refund?.direction).toBe('out')
    expect(refund?.method).toBe('cash')
    expect(refund?.saleNumber).toBe('ПРД-000001')
  })

  it('фильтрует по виду операции, направлению и номеру заказа', () => {
    const sales = buildCashJournal(db, {
      pointIds: [point.id],
      from: today,
      to: today,
      kind: 'sale',
    })
    expect(sales.total).toBe(2)
    expect(sales.entries.every((entry) => entry.kind === 'sale')).toBe(true)

    const outflow = buildCashJournal(db, {
      pointIds: [point.id],
      from: today,
      to: today,
      direction: 'out',
    })
    expect(outflow.total).toBe(2)
    expect(outflow.summary.cashOut).toBe(1200)

    const byOrder = buildCashJournal(db, {
      pointIds: [point.id],
      from: today,
      to: today,
      query: 'ПРД-000001',
    })
    expect(byOrder.total).toBe(2)
    expect(byOrder.entries.every((entry) => entry.saleNumber === 'ПРД-000001')).toBe(true)

    const paginated = buildCashJournal(db, {
      pointIds: [point.id],
      from: today,
      to: today,
      limit: 2,
      offset: 0,
    })
    expect(paginated.entries).toHaveLength(2)
    expect(paginated.total).toBe(5)
    expect(paginated.summary.cashIn).toBe(2500)
  })

  it('обычная оплата на кассе — «Оплата», предоплата — только у предзаказа', () => {
    // Платёж принимают до нажатия «Провести», но заказ не предзаказ: в
    // журнале это оплата, а не предоплата. Предоплата остаётся у предзаказов.
    const counterSale = createOrder(db, {
      pointId: point.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 1 }],
    })
    payOrder(db, {
      saleId: counterSale.id,
      authorId: adminId,
      payments: [{ method: 'cash', amount: 1000 }],
    })
    const preorder = createOrder(db, {
      pointId: point.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 1 }],
      preorder: true,
    })
    payOrder(db, {
      saleId: preorder.id,
      authorId: adminId,
      payments: [{ method: 'card', amount: 300 }],
    })

    const journal = buildCashJournal(db, {
      pointIds: [point.id],
      from: today,
      to: today,
    })
    expect(journal.entries.find((entry) => entry.saleId === counterSale.id)?.kind).toBe('sale')
    expect(journal.entries.find((entry) => entry.saleId === preorder.id)?.kind).toBe('prepayment')
  })

  it('не показывает операции чужой точки', () => {
    const journal = buildCashJournal(db, {
      pointIds: ['missing-point'],
      from: today,
      to: today,
    })
    expect(journal.total).toBe(0)
    expect(journal.entries).toEqual([])
  })
})

