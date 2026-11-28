import { beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../server/db.js'
import { runSetup } from '../server/setup.js'
import { createDocument } from '../server/stock.js'
import {
  createPoint,
  createProduct,
  listDocuments,
  listMovements,
  listPoints,
  listStockRows,
  stockQty,
} from '../server/store.js'
import { HttpError } from '../server/util.js'
import { openShift } from '../server/cash.js'
import type { Point, Product } from '../shared/types.js'

// Проводки складских документов: остатки, история, номера и отказы.
// База — в памяти, поэтому тесты не трогают рабочий файл.

let db: DatabaseSync
let adminId: string
let pointA: Point
let pointB: Point
let coffee: Product
let tea: Product

function stockAt(point: Point, product: Product): number {
  return stockQty(db, point.warehouseId, product.id)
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
    minStock: 2,
    kind: 'product',
  })
  tea = createProduct(db, {
    name: 'Чай',
    sku: 'SKU-2',
    unit: 'шт',
    price: 500,
    cost: 300,
    minStock: 0,
    kind: 'product',
  })
})

describe('склад и открытая смена', () => {
  it('запрещает двигать остатки чужой точки и проводить перемещение общей формой', () => {
    openShift(db, { pointId: pointA.id, authorId: adminId, openingCash: 0 })

    expect(() =>
      createDocument(db, {
        type: 'receipt',
        fromPointId: pointB.id,
        authorId: adminId,
        items: [{ productId: coffee.id, qty: 1 }],
      }),
    ).toThrowError(/только на точке открытой смены/)

    createDocument(db, {
      type: 'receipt',
      fromPointId: pointA.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 5 }],
    })
    // Перемещение с версии 10 живёт в отдельном модуле с подтверждением:
    // общая форма документа его не проводит.
    expect(() =>
      createDocument(db, {
        type: 'transfer',
        fromPointId: pointA.id,
        toPointId: pointB.id,
        authorId: adminId,
        items: [{ productId: coffee.id, qty: 1 }],
      }),
    ).toThrowError(/разделе «Перемещения»/)
    expect(stockAt(pointA, coffee)).toBe(5)
    expect(stockAt(pointB, coffee)).toBe(0)
  })
})

describe('приход и списание', () => {
  it('приход увеличивает остаток и пишет номер ПР-000001', () => {
    const doc = createDocument(db, {
      type: 'receipt',
      fromPointId: pointA.id,
      authorId: adminId,
      items: [
        { productId: coffee.id, qty: 10 },
        { productId: tea.id, qty: 5 },
      ],
    })
    expect(doc.number).toBe('ПР-000001')
    expect(doc.itemsCount).toBe(2)
    expect(doc.total).toBe(10 * 1000 + 5 * 500)
    expect(stockAt(pointA, coffee)).toBe(10)
    expect(doc.items[0].stockBefore).toBe(0)
    expect(doc.items[0].stockAfter).toBe(10)

    const second = createDocument(db, {
      type: 'receipt',
      fromPointId: pointA.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 1 }],
    })
    expect(second.number).toBe('ПР-000002')
    expect(stockAt(pointA, coffee)).toBe(11)
  })

  it('списание уменьшает остаток и запрещает уйти в минус', () => {
    createDocument(db, {
      type: 'receipt',
      fromPointId: pointA.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 3 }],
    })
    const doc = createDocument(db, {
      type: 'writeoff',
      fromPointId: pointA.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 2 }],
    })
    expect(doc.number).toBe('СП-000001')
    expect(stockAt(pointA, coffee)).toBe(1)

    expect(() =>
      createDocument(db, {
        type: 'writeoff',
        fromPointId: pointA.id,
        authorId: adminId,
        items: [{ productId: coffee.id, qty: 5 }],
      }),
    ).toThrowError(/Недостаточно товара/)
    expect(stockAt(pointA, coffee)).toBe(1)
  })
})

describe('корректировка', () => {
  it('ставит фактический остаток и пишет разницу', () => {
    createDocument(db, {
      type: 'receipt',
      fromPointId: pointA.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 10 }],
    })
    const doc = createDocument(db, {
      type: 'adjustment',
      fromPointId: pointA.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 7 }],
    })
    expect(doc.number).toBe('КР-000001')
    expect(doc.items[0].delta).toBe(-3)
    expect(stockAt(pointA, coffee)).toBe(7)

    // Остаток уже такой — документ не нужен.
    expect(() =>
      createDocument(db, {
        type: 'adjustment',
        fromPointId: pointA.id,
        authorId: adminId,
        items: [{ productId: coffee.id, qty: 7 }],
      }),
    ).toThrowError(/не изменились/)
  })

  it('корректировка может обнулить остаток', () => {
    createDocument(db, {
      type: 'receipt',
      fromPointId: pointA.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 3 }],
    })
    const doc = createDocument(db, {
      type: 'adjustment',
      fromPointId: pointA.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 0 }],
    })
    expect(doc.items[0].delta).toBe(-3)
    expect(stockAt(pointA, coffee)).toBe(0)
  })
})

describe('проверки документа', () => {
  it('не принимает услугу, ноль и дубли', () => {
    const service = createProduct(db, {
      name: 'Доставка',
      sku: '',
      unit: 'усл',
      price: 300,
      cost: 0,
      minStock: 0,
      kind: 'service',
    })
    expect(() =>
      createDocument(db, {
        type: 'receipt',
        fromPointId: pointA.id,
        authorId: adminId,
        items: [{ productId: service.id, qty: 1 }],
      }),
    ).toThrowError(/услуга/)

    expect(() =>
      createDocument(db, {
        type: 'receipt',
        fromPointId: pointA.id,
        authorId: adminId,
        items: [{ productId: coffee.id, qty: 0 }],
      }),
    ).toThrowError(HttpError)

    expect(() =>
      createDocument(db, {
        type: 'receipt',
        fromPointId: pointA.id,
        authorId: adminId,
        items: [
          { productId: coffee.id, qty: 1 },
          { productId: coffee.id, qty: 2 },
        ],
      }),
    ).toThrowError(/дважды/)

    // Пустой документ бессмысленен.
    expect(() =>
      createDocument(db, { type: 'receipt', fromPointId: pointA.id, authorId: adminId, items: [] }),
    ).toThrowError(/хотя бы один товар/)
  })

  it('в списке остатков видны и нулевые позиции', () => {
    const rows = listStockRows(db, pointA.warehouseId)
    expect(rows.map((row) => row.name)).toContain('Кофе')
    expect(rows.every((row) => row.qty === 0)).toBe(true)
  })
})
  it('ошибка в одной строке отменяет весь документ', () => {

    createDocument(db, {
      type: 'receipt',
      fromPointId: pointA.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 4 }],
    })
    expect(() =>
      createDocument(db, {
        type: 'writeoff',
        fromPointId: pointA.id,
        authorId: adminId,
        items: [
          { productId: coffee.id, qty: 1 },
          { productId: tea.id, qty: 1 },
        ],
      }),
    ).toThrowError(HttpError)
    expect(stockAt(pointA, coffee)).toBe(4)
    expect(stockAt(pointA, tea)).toBe(0)
    expect(listDocuments(db, { warehouseIds: [pointA.warehouseId] })).toHaveLength(1)
  })
