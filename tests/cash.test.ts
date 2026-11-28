import { beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../server/db.js'
import { runSetup } from '../server/setup.js'
import { createDocument } from '../server/stock.js'
import {
  createOrder,
  fulfillOrder,
  getSale,
  payOrder,
  returnSale,
  salesToday,
} from '../server/sales.js'
import {
  addCashOperation,
  closeShift,
  currentShiftState,
  getCashShift,
  getOpenShiftForUser,
  openShift,
  previewCloseShift,
} from '../server/cash.js'
import { createPoint, createProduct, listDocuments, listMovements, listPoints, stockQty } from '../server/store.js'
import { insertUser } from '../server/users.js'
import { normalizePermissions } from '../shared/permissions.js'
import type { PaymentMethod, Point, Product } from '../shared/types.js'

// Кассовый день и возвраты: деньги не теряются при частичной оплате,
// возврат возвращает товар на склад, а закрытие смены создаёт отчёт.

let db: DatabaseSync
let adminId: string
let point: Point
let product: Product

function order(qty = 1) {
  return createOrder(db, {
    pointId: point.id,
    authorId: adminId,
    items: [{ productId: product.id, qty }],
  })
}

function pay(saleId: string, method: PaymentMethod, amount: number, fulfill = false) {
  return payOrder(db, {
    saleId,
    authorId: adminId,
    payments: [{ method, amount }],
    fulfill,
  })
}

function addOperation(type: 'in' | 'out', amount: number): void {
  addCashOperation(db, { pointId: point.id, authorId: adminId, type, amount })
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
  product = createProduct(db, {
    name: 'Кофе',
    sku: 'COFFEE',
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
    items: [{ productId: product.id, qty: 20 }],
  })
  openShift(db, { pointId: point.id, authorId: adminId, openingCash: 1000 })
})

function addSeller(login: string) {
  return insertUser(db, {
    login,
    name: login,
    passwordHash: 'not-used',
    role: 'user',
    permissions: normalizePermissions({ points: 'all', canSwitchPoints: true }, 'all'),
  })
}

describe('одна смена на сотрудника', () => {
  it('не даёт открыть вторую смену и различает смену точки и смену пользователя', () => {
    const second = createPoint(db, { name: 'Вторая точка', code: 'B', address: '', phone: '' })
    const seller = addSeller('seller')

    expect(() =>
      openShift(db, { pointId: second.id, authorId: adminId, openingCash: 0 }),
    ).toThrowError(/уже открыта/)

    const sellerShift = openShift(db, {
      pointId: second.id,
      authorId: seller.id,
      openingCash: 0,
    })
    expect(sellerShift.userShift?.pointId).toBe(second.id)
    expect(getOpenShiftForUser(db, seller.id)?.pointId).toBe(second.id)

    // На точке администратора его смена остаётся единственной, а userShift
    // показывает, что работать он может только там.
    const ownState = currentShiftState(db, point.id, adminId)
    expect(ownState.shift?.id).toBe(ownState.userShift?.id)
    const otherPointState = currentShiftState(db, second.id, adminId)
    expect(otherPointState.shift?.openedByName).toBe('seller')
    expect(otherPointState.userShift?.pointId).toBe(point.id)

    // Вторую смену нельзя открыть даже на чужой точке.
    expect(() =>
      openShift(db, { pointId: point.id, authorId: seller.id, openingCash: 0 }),
    ).toThrowError(/уже открыта/)
    expect(currentShiftState(db, point.id, seller.id).userShift?.pointId).toBe(second.id)
  })

  it('блокирует оплату, проведение и возврат по заказу чужой точки', () => {
    const second = createPoint(db, { name: 'Вторая точка', code: 'B', address: '', phone: '' })
    const seller = addSeller('seller')
    openShift(db, { pointId: second.id, authorId: seller.id, openingCash: 0 })
    createDocument(db, {
      type: 'receipt',
      fromPointId: second.id,
      authorId: seller.id,
      items: [{ productId: product.id, qty: 2 }],
    })
    const sale = createOrder(db, {
      pointId: second.id,
      authorId: seller.id,
      items: [{ productId: product.id, qty: 1 }],
    })

    expect(() =>
      payOrder(db, {
        saleId: sale.id,
        authorId: adminId,
        payments: [{ method: 'cash', amount: 1000 }],
      }),
    ).toThrowError(/У вас открыта смена на точке/)

    // Предоплата от своего кассира проходит, а провести заказ из чужой смены
    // нельзя даже при нулевом остатке.
    payOrder(db, {
      saleId: sale.id,
      authorId: seller.id,
      payments: [{ method: 'cash', amount: 1000 }],
    })
    expect(() => fulfillOrder(db, sale.id, adminId)).toThrowError(
      /У вас открыта смена на точке/,
    )
    fulfillOrder(db, sale.id, seller.id)

    expect(() =>
      returnSale(db, {
        saleId: sale.id,
        authorId: adminId,
        items: [{ productId: product.id, qty: 1 }],
        refundMethod: 'cash',
      }),
    ).toThrowError(/У вас открыта смена на точке/)
  })
})

describe('кассовая смена', () => {
  it('считает наличные, карту, расходы и создаёт отчёт при закрытии', () => {
    const sale = order(1)
    pay(sale.id, 'cash', 1000, true)
    const second = order(1)
    pay(second.id, 'card', 1000)
    fulfillOrder(db, second.id)

    addOperation('in', 500)
    addOperation('out', 200)

    const state = currentShiftState(db, point.id)
    expect(state.shift?.cashSales).toBe(1000)
    expect(state.shift?.cardSales).toBe(1000)
    expect(state.shift?.cashIn).toBe(1500)
    expect(state.shift?.cashOut).toBe(200)
    // 1000 перенос + 1000 нал + 500 внесение − 200 расход = 2300.
    expect(state.shift?.expectedCash).toBe(2300)
    expect(state.shift?.expectedCard).toBe(1000)

    const preview = previewCloseShift(db, point.id, 2300, 1000)
    expect(preview.hasDiscrepancy).toBe(false)
    const closed = closeShift(db, {
      pointId: point.id,
      authorId: adminId,
      actualCash: 2300,
      actualCard: 1000,
    })
    expect(closed.status).toBe('closed')
    expect(closed.reportDocumentId).toBeTruthy()
    expect(closed.discrepancyCash).toBe(0)
    expect(currentShiftState(db, point.id).shift).toBeNull()

    const reports = listDocuments(db, { warehouseIds: [point.warehouseId], type: 'shift' })
    expect(reports).toHaveLength(1)
    expect(reports[0].shiftId).toBe(closed.id)
    expect(getCashShift(db, closed.id)?.reportDocumentId).toBe(reports[0].id)
  })

  it('при расхождении требует подтверждения и сохраняет фактические суммы', () => {
    const sale = order(1)
    pay(sale.id, 'cash', 1000, true)

    expect(() =>
      closeShift(db, {
        pointId: point.id,
        authorId: adminId,
        actualCash: 1900,
        actualCard: 0,
      }),
    ).toThrowError(/не сходятся/)

    const closed = closeShift(db, {
      pointId: point.id,
      authorId: adminId,
      actualCash: 1900,
      actualCard: 0,
      closeWithDiscrepancy: true,
      note: 'Недостача у кассира',
    })
    expect(closed.closeMode).toBe('discrepancy')
    expect(closed.discrepancyCash).toBe(-100)
    expect(closed.actualCash).toBe(1900)
    expect(closed.note).toBe('Недостача у кассира')

    // Следующая смена переносит фактически посчитанные 1900, а не ожидаемые
    // 2000: иначе одно и то же расхождение учитывалось бы дважды.
    const next = openShift(db, { pointId: point.id, authorId: adminId, openingCash: 1900 })
    expect(next.shift?.openingCash).toBe(1900)
    expect(next.shift?.openingDifference).toBe(0)
    expect(next.shift?.operations).toHaveLength(0)
  })

  it('следующая смена переносит ожидаемый остаток и корректирует разницу', () => {
    const first = order(1)
    pay(first.id, 'cash', 1000, true)
    const closed = closeShift(db, {
      pointId: point.id,
      authorId: adminId,
      actualCash: 2000,
      actualCard: 0,
    })
    expect(closed.expectedCash).toBe(2000)

    // Фактически в кассе оказалось 1950 — при открытии создаётся расход 50.
    const state = openShift(db, {
      pointId: point.id,
      authorId: adminId,
      openingCash: 1950,
    })
    expect(state.shift?.openingCash).toBe(2000)
    expect(state.shift?.openingDifference).toBe(-50)
    expect(state.shift?.expectedCash).toBe(1950)
    expect(state.shift?.operations[0].kind).toBe('opening')
    expect(state.shift?.operations[0].type).toBe('out')
  })

  it('просроченную смену можно закрыть, но новые оплаты блокируются', () => {
    const sale = order(1)
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    db.prepare(
      "UPDATE cash_shifts SET opened_at = ? WHERE point_id = ? AND status = 'open'",
    ).run(old, point.id)

    expect(() => pay(sale.id, 'cash', 1000)).toThrowError(/больше 24 часов/)
    const preview = previewCloseShift(db, point.id, 1000, 0)
    expect(preview.shift.id).toBeTruthy()

    const closed = closeShift(db, {
      pointId: point.id,
      authorId: adminId,
      actualCash: 1000,
      actualCard: 0,
    })
    expect(closed.status).toBe('closed')
    expect(closed.expectedCash).toBe(1000)
  })
})


describe('возвраты по заказу', () => {
  it('возвращает товар на склад и деньги клиенту', () => {
    const sale = order(2)
    pay(sale.id, 'cash', 2000, true)
    expect(stockQty(db, point.warehouseId, product.id)).toBe(18)

    const returned = returnSale(db, {
      saleId: sale.id,
      authorId: adminId,
      items: [{ productId: product.id, qty: 1 }],
      refundMethod: 'cash',
    })
    expect(returned.returnedTotal).toBe(1000)
    expect(returned.refundedTotal).toBe(1000)
    expect(returned.refundedCash).toBe(1000)
    expect(returned.netTotal).toBe(1000)
    expect(returned.items[0].returnedQty).toBe(1)
    expect(returned.items[0].returnableQty).toBe(1)
    expect(returned.returns[0].refundMethod).toBe('cash')
    expect(stockQty(db, point.warehouseId, product.id)).toBe(19)
    expect(salesToday(db, point.warehouseId).total).toBe(1000)

    // Возврат наличными уменьшает ожидаемую кассу, но не выручку платежей.
    const shift = currentShiftState(db, point.id).shift
    expect(shift?.cashRefunds).toBe(1000)
    expect(shift?.returnsTotal).toBe(1000)
    expect(shift?.expectedCash).toBe(2000)
    expect(shift?.netSales).toBe(1000)

    const moves = listMovements(db, point.warehouseId, product.id)
    const returnMove = moves.find((move) => move.documentType === 'return')
    expect(returnMove?.delta).toBe(1)
    expect(returnMove?.note).toContain(`Возврат по заказу № ${sale.number}`)
    const returnDocs = listDocuments(db, { warehouseIds: [point.warehouseId], type: 'return' })
    expect(returnDocs).toHaveLength(1)
    // Из журнала возврат открывает исходный заказ.
    expect(returnDocs[0].saleId).toBe(sale.id)
  })

  it('возврат без возврата средств не меняет деньги, но уменьшает продажу', () => {
    const sale = order(1)
    pay(sale.id, 'card', 1000, true)
    const returned = returnSale(db, {
      saleId: sale.id,
      authorId: adminId,
      items: [{ productId: product.id, qty: 1 }],
      refundMethod: 'none',
    })
    expect(returned.returnedTotal).toBe(1000)
    expect(returned.refundedTotal).toBe(0)
    expect(returned.netTotal).toBe(0)
    expect(returned.fullyReturned).toBe(true)
    expect(currentShiftState(db, point.id).shift?.cardRefunds).toBe(0)
  })

  it('нельзя вернуть больше, чем продано', () => {
    const sale = order(1)
    pay(sale.id, 'cash', 1000, true)
    expect(() =>
      returnSale(db, {
        saleId: sale.id,
        authorId: adminId,
        items: [{ productId: product.id, qty: 2 }],
        refundMethod: 'cash',
      }),
    ).toThrowError(/не больше 1/)
    expect(getSale(db, sale.id)?.returnedTotal).toBe(0)
  })
})

