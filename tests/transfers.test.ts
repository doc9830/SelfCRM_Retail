import { beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../server/db.js'
import { runSetup } from '../server/setup.js'
import { createDocument } from '../server/stock.js'
import {
  cancelTransfer,
  confirmTransfer,
  createTransfer,
  shipTransfer,
} from '../server/transfers.js'
import { openShift } from '../server/cash.js'
import { createOrder } from '../server/sales.js'
import {
  createPoint,
  createProduct,
  listDocuments,
  listMovements,
  listPoints,
  listStockRows,
  stockQty,
} from '../server/store.js'
import type { Point, Product } from '../shared/types.js'

// Перемещения: черновик → отправка → подтверждение. Остатки меняются только
// на подтверждении, а до этого количество закреплено за документом и не
// может уехать вторым перемещением.

let db: DatabaseSync
let adminId: string
let pointA: Point
let pointB: Point
let coffee: Product

function stockAt(point: Point, product = coffee): number {
  return stockQty(db, point.warehouseId, product.id)
}

function addStock(qty: number): void {
  createDocument(db, {
    type: 'receipt',
    fromPointId: pointA.id,
    authorId: adminId,
    items: [{ productId: coffee.id, qty }],
  })
}

function create(qty: number) {
  return createTransfer(db, {
    fromPointId: pointA.id,
    toPointId: pointB.id,
    authorId: adminId,
    comment: 'Пополнение витрины',
    items: [{ productId: coffee.id, qty }],
  })
}

beforeEach(() => {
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
})

describe('создание черновика', () => {
  it('не двигает остатки, но закрепляет количество за перемещением', () => {
    const doc = create(4)
    expect(doc.number).toBe('ПМ-000001')
    expect(doc.transferStatus).toBe('draft')
    expect(doc.fromPointName).toBe('Точка А')
    expect(doc.toPointName).toBe('Точка Б')
    expect(stockAt(pointA)).toBe(10)
    expect(stockAt(pointB)).toBe(0)

    // Количество «в пути» уменьшает доступный остаток: второй документ на
    // тот же товар больше не получит эти четыре штуки.
    const row = listStockRows(db, pointA.warehouseId).find((item) => item.productId === coffee.id)
    expect(row?.qty).toBe(10)
    expect(row?.inTransit).toBe(4)
    expect(row?.available).toBe(6)
  })

  it('не даёт создать перемещение больше доступного остатка', () => {
    create(4)
    expect(() => create(7)).toThrowError(/Недостаточно товара/)
    // Ровно остаток — можно.
    expect(create(6).items[0].qty).toBe(6)
  })

  it('учитывает резерв неоплаченных заказов', () => {
    openShift(db, { pointId: pointA.id, authorId: adminId, openingCash: 0 })
    createOrder(db, {
      pointId: pointA.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 2 }],
    })
    expect(() => create(9)).toThrowError(/Недостаточно товара/)
    expect(create(8).items[0].qty).toBe(8)
  })
})

describe('отправка и подтверждение', () => {
  it('меняет остатки на обоих складах только при подтверждении', () => {
    const draft = create(4)
    const shipped = shipTransfer(db, draft.id, adminId)
    expect(shipped.transferStatus).toBe('in_transit')
    expect(shipped.shippedAt).not.toBeNull()
    expect(stockAt(pointA)).toBe(10)
    expect(stockAt(pointB)).toBe(0)

    const confirmed = confirmTransfer(db, draft.id, adminId)
    expect(confirmed.transferStatus).toBe('done')
    expect(confirmed.confirmedAt).not.toBeNull()
    expect(confirmed.confirmedByName).toBe('Администратор')
    expect(stockAt(pointA)).toBe(6)
    expect(stockAt(pointB)).toBe(4)

    // В истории склада — по движению на каждой точке.
    const movesA = listMovements(db, pointA.warehouseId, coffee.id)
    const movesB = listMovements(db, pointB.warehouseId, coffee.id)
    expect(movesA[0].delta).toBe(-4)
    expect(movesA[0].qtyAfter).toBe(6)
    expect(movesB[0].delta).toBe(4)
    expect(movesB[0].qtyAfter).toBe(4)
    expect(confirmed.items[0].stockBefore).toBe(10)
    expect(confirmed.items[0].stockAfter).toBe(6)
  })

  it('не повторяет отправку и подтверждение', () => {
    const draft = create(1)
    expect(() => confirmTransfer(db, draft.id, adminId)).toThrowError(/Сначала отметьте отправку/)
    shipTransfer(db, draft.id, adminId)
    expect(() => shipTransfer(db, draft.id, adminId)).toThrowError(/уже отправлено/)
    confirmTransfer(db, draft.id, adminId)
    expect(() => confirmTransfer(db, draft.id, adminId)).toThrowError(/уже подтверждено/)
    expect(() => shipTransfer(db, draft.id, adminId)).toThrowError(/уже подтверждено/)
    expect(() => cancelTransfer(db, draft.id, adminId)).toThrowError(/нельзя отменить/)
  })

  it('отменяет черновик и товар «в пути» без движения остатков', () => {
    const draft = create(3)
    const cancelledDraft = cancelTransfer(db, draft.id, adminId)
    expect(cancelledDraft.transferStatus).toBe('cancelled')
    expect(cancelledDraft.cancelledAt).not.toBeNull()
    expect(stockAt(pointA)).toBe(10)

    const second = create(3)
    shipTransfer(db, second.id, adminId)
    const row = listStockRows(db, pointA.warehouseId).find((item) => item.productId === coffee.id)
    expect(row?.available).toBe(7)
    cancelTransfer(db, second.id, adminId)
    const after = listStockRows(db, pointA.warehouseId).find((item) => item.productId === coffee.id)
    expect(after?.available).toBe(10)
    expect(stockAt(pointA)).toBe(10)
    expect(stockAt(pointB)).toBe(0)
  })
})

describe('проверки при подтверждении', () => {
  it('не подтверждает, если товар успели списать', () => {
    const draft = create(4)
    shipTransfer(db, draft.id, adminId)
    createDocument(db, {
      type: 'writeoff',
      fromPointId: pointA.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 7 }],
    })
    expect(stockAt(pointA)).toBe(3)

    expect(() => confirmTransfer(db, draft.id, adminId)).toThrowError(/Недостаточно товара/)
    // Транзакция откатилась целиком: ни один склад не изменился.
    expect(stockAt(pointA)).toBe(3)
    expect(stockAt(pointB)).toBe(0)
    expect(() => cancelTransfer(db, draft.id, adminId)).not.toThrow()
  })

  it('фильтрует историю по статусу «ждут приёмки»', () => {
    const first = create(1)
    const second = create(1)
    shipTransfer(db, second.id, adminId)

    const pending = listDocuments(db, {
      warehouseIds: [pointA.warehouseId, pointB.warehouseId],
      type: 'transfer',
      transferStatus: 'pending',
    })
    expect(pending.map((doc) => doc.id).sort()).toEqual([first.id, second.id].sort())

    const inTransit = listDocuments(db, {
      warehouseIds: [pointA.warehouseId, pointB.warehouseId],
      type: 'transfer',
      transferStatus: 'in_transit',
    })
    expect(inTransit.map((doc) => doc.id)).toEqual([second.id])
  })
})

