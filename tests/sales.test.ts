import { beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../server/db.js'
import { runSetup } from '../server/setup.js'
import { createDocument } from '../server/stock.js'
import {
  convertSaleToPreorder,
  createOrder,
  deleteOrder,
  deletePayment,
  fulfillOrder,
  getCustomerDetail,
  getCustomerPurchases,
  getSale,
  listCustomers,
  listPreorders,
  listSales,
  payOrder,
  phoneKey,
  resolveOrderDiscount,
  returnSale,
  salesToday,
  updateCustomer,
  updateOrder,
} from '../server/sales.js'
import { closeShift, openShift } from '../server/cash.js'
import {
  createPromoCode,
  findPromoCode,
  listPromoCodes,
  updatePromoCode,
} from '../server/promo.js'
import {
  createPoint,
  createProduct,
  listDocuments,
  listMovements,
  listPoints,
  listStockRows,
  stockQty,
} from '../server/store.js'
import type { PaymentMethod, Point, Product } from '../shared/types.js'

// Заказы: создание без списания, оплата нал/безнал, предзаказы с
// предоплатами и скидки. База в памяти, поэтому data/ тесты не трогают.

let db: DatabaseSync
let adminId: string
let point: Point
let coffee: Product
let tea: Product
let service: Product

function stockAt(product: Product): number {
  return stockQty(db, point.warehouseId, product.id)
}

interface TestItem {
  productId: string
  qty: number
  price?: number
}

function order(items: TestItem[], extra: Record<string, unknown> = {}) {
  return createOrder(db, {
    pointId: point.id,
    authorId: adminId,
    items,
    ...extra,
  })
}

function pay(
  saleId: string,
  payments: Array<{ method: PaymentMethod; amount: number }>,
  fulfill = false,
) {
  return payOrder(db, { saleId, authorId: adminId, payments, fulfill })
}

function addStock(product: Product, qty: number): void {
  createDocument(db, {
    type: 'receipt',
    fromPointId: point.id,
    authorId: adminId,
    items: [{ productId: product.id, qty }],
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
  openShift(db, { pointId: point.id, authorId: adminId, openingCash: 0 })
  createPoint(db, { name: 'Вторая точка', code: 'B', address: '', phone: '' })
  coffee = createProduct(db, {
    name: 'Кофе',
    sku: 'SKU-1',
    unit: 'шт',
    price: 1000,
    cost: 700,
    minStock: 0,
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
  service = createProduct(db, {
    name: 'Доставка',
    sku: 'SRV-1',
    unit: 'шт',
    price: 300,
    cost: 0,
    minStock: 0,
    kind: 'service',
  })
  addStock(coffee, 10)
  addStock(tea, 5)
})

describe('создание и оплата заказа', () => {
  it('создаёт заказ без списания, оплата списывает остаток и сохраняет чек', () => {
    const sale = order([
      { productId: coffee.id, qty: 2 },
      { productId: tea.id, qty: 1 },
    ])

    expect(sale.number).toBe('ПРД-000001')
    expect(sale.status).toBe('new')
    expect(sale.total).toBe(2500)
    expect(sale.subtotal).toBe(2500)
    expect(sale.costTotal).toBe(2 * 700 + 300)
    expect(sale.customerId).toBeNull()
    expect(sale.items).toHaveLength(2)
    expect(sale.items[0].sum).toBe(2000)
    expect(sale.itemsCount).toBe(2)
    expect(sale.shortages).toEqual([])
    // Заказ ещё не оплачен — склад не тронут.
    expect(stockAt(coffee)).toBe(10)
    expect(stockAt(tea)).toBe(5)
    expect(salesToday(db, point.warehouseId)).toEqual({ count: 0, total: 0 })

    const prepaid = pay(sale.id, [{ method: 'cash', amount: 2500 }])
    expect(prepaid.status).toBe('new')
    expect(prepaid.paidTotal).toBe(2500)
    expect(prepaid.paidCash).toBe(2500)
    expect(prepaid.paidCard).toBe(0)
    expect(prepaid.due).toBe(0)
    expect(prepaid.paidAt).toBeNull()
    expect(prepaid.payments).toHaveLength(1)
    expect(prepaid.payments[0].method).toBe('cash')
    expect(prepaid.payments[0].kind).toBe('prepayment')
    // До отдельного проведения товар ещё не списан.
    expect(stockAt(coffee)).toBe(10)
    expect(salesToday(db, point.warehouseId)).toEqual({ count: 0, total: 0 })

    const paid = fulfillOrder(db, sale.id)
    expect(paid.status).toBe('paid')
    expect(paid.paidAt).toBeTruthy()
    expect(stockAt(coffee)).toBe(8)
    expect(stockAt(tea)).toBe(4)
    expect(salesToday(db, point.warehouseId)).toEqual({ count: 1, total: 2500 })

    const stored = getSale(db, sale.id)
    expect(stored?.documentId).toBe(sale.documentId)
    expect(stored?.status).toBe('paid')
  })

  it('оплата делится на наличные и карту', () => {
    const sale = order([{ productId: coffee.id, qty: 2 }])
    const prepaid = pay(sale.id, [
      { method: 'cash', amount: 1500 },
      { method: 'card', amount: 500 },
    ])
    expect(prepaid.status).toBe('new')
    expect(prepaid.paidCash).toBe(1500)
    expect(prepaid.paidCard).toBe(500)
    expect(prepaid.paidTotal).toBe(2000)
    expect(prepaid.payments.map((payment) => payment.method)).toEqual(['cash', 'card'])
    const paid = fulfillOrder(db, sale.id)
    expect(paid.status).toBe('paid')
  })

  it('заказ можно сразу создать предзаказом и принять предоплату', () => {
    const preorder = order([{ productId: coffee.id, qty: 1 }], { preorder: true })
    expect(preorder.status).toBe('preorder')
    expect(preorder.due).toBe(1000)
    expect(stockAt(coffee)).toBe(10)

    const prepaid = pay(preorder.id, [{ method: 'card', amount: 300 }])
    expect(prepaid.status).toBe('preorder')
    expect(prepaid.prepaidTotal).toBe(300)
    expect(prepaid.due).toBe(700)
    expect(prepaid.payments[0].kind).toBe('prepayment')
    expect(stockAt(coffee)).toBe(10)
  })

  it('второй заказ получает следующий номер', () => {
    const first = order([{ productId: coffee.id, qty: 1 }])
    pay(first.id, [{ method: 'cash', amount: 1000 }])
    fulfillOrder(db, first.id)
    const second = order([{ productId: coffee.id, qty: 1 }])
    expect(second.number).toBe('ПРД-000002')
    pay(second.id, [{ method: 'cash', amount: 1000 }])
    fulfillOrder(db, second.id)
    expect(salesToday(db, point.warehouseId).count).toBe(2)
  })


  it('цену можно изменить на кассе, карточка товара не меняется', () => {
    const sale = order([{ productId: coffee.id, qty: 2, price: 900 }])
    expect(sale.total).toBe(1800)
    expect(sale.costTotal).toBe(1400)
    expect(sale.items[0].price).toBe(900)
    expect(coffee.price).toBe(1000)
  })

  it('услуга попадает в заказ, но не двигает склад', () => {
    const sale = order([
      { productId: coffee.id, qty: 1 },
      { productId: service.id, qty: 1 },
    ])
    pay(sale.id, [{ method: 'cash', amount: 1300 }])
    fulfillOrder(db, sale.id)
    expect(stockAt(coffee)).toBe(9)
    expect(stockAt(service)).toBe(0)
  })
})

describe('резерв непроведённых заказов', () => {
  it('предзаказ и неоплаченный заказ уменьшают свободный остаток до проведения', () => {
    const preorder = order(
      [
        { productId: coffee.id, qty: 3 },
        { productId: service.id, qty: 1 },
      ],
      { preorder: true },
    )
    // Сервисные позиции остаются в заказе, но склад не резервируют.
    const draft = order([{ productId: coffee.id, qty: 5 }])

    let coffeeRow = listStockRows(db, point.warehouseId).find(
      (row) => row.productId === coffee.id,
    )
    expect(coffeeRow).toMatchObject({ qty: 10, reserved: 8, available: 2 })
    expect(
      listStockRows(db, point.warehouseId).find((row) => row.productId === service.id),
    ).toMatchObject({ qty: 0, reserved: 0, available: 0 })
    // Физический остаток до проведения не меняется.
    expect(stockAt(coffee)).toBe(10)

    const paid = pay(preorder.id, [{ method: 'cash', amount: 3300 }], true)
    expect(paid.status).toBe('paid')
    coffeeRow = listStockRows(db, point.warehouseId).find(
      (row) => row.productId === coffee.id,
    )
    // Проведённый заказ списал 3 шт, но перестал держать резерв: свободно
    // осталось столько же, сколько было до выдачи.
    expect(coffeeRow).toMatchObject({ qty: 7, reserved: 5, available: 2 })

    deleteOrder(db, { saleId: draft.id, authorId: adminId })
    coffeeRow = listStockRows(db, point.warehouseId).find(
      (row) => row.productId === coffee.id,
    )
    expect(coffeeRow).toMatchObject({ qty: 7, reserved: 0, available: 7 })
  })

  it('нехватка учитывает резерв других заказов, но не собственный резерв', () => {
    const first = order([{ productId: coffee.id, qty: 3 }])
    const second = order([{ productId: coffee.id, qty: 9 }])

    // Второй заказ видит только чужой резерв (3 шт), свой не вычитает.
    expect(getSale(db, second.id)?.shortages[0]).toMatchObject({
      need: 9,
      available: 7,
      reserved: 3,
    })
    // Первый заказ тоже не учитывает свой резерв: 10 - 9 = 1 шт свободно.
    expect(getSale(db, first.id)?.shortages[0]).toMatchObject({
      need: 3,
      available: 1,
      reserved: 9,
    })
    expect(
      listStockRows(db, point.warehouseId).find((row) => row.productId === coffee.id),
    ).toMatchObject({ qty: 10, reserved: 12, available: -2 })
  })
})

describe('нехватка товара, продажа в минус и предзаказы', () => {
  it('обычный заказ проводится в минус, частичная оплата остаётся предоплатой', () => {
    const sale = order([{ productId: coffee.id, qty: 100 }])
    expect(sale.status).toBe('new')
    expect(sale.shortages).toHaveLength(1)
    expect(sale.shortages[0]).toMatchObject({ need: 100, available: 10, reserved: 0 })

    const partial = pay(sale.id, [{ method: 'cash', amount: 5000 }])
    expect(partial.status).toBe('new')
    expect(partial.paidTotal).toBe(5000)
    expect(partial.due).toBe(95000)
    expect(partial.payments[0].kind).toBe('prepayment')
    expect(stockAt(coffee)).toBe(10)

    // Нехватка не блокирует проведение: остаток уходит в минус.
    const paid = pay(sale.id, [{ method: 'cash', amount: 95000 }], true)
    expect(paid.status).toBe('paid')
    expect(paid.due).toBe(0)
    expect(paid.paidTotal).toBe(100000)
    expect(paid.paidCash).toBe(100000)
    expect(paid.prepaidTotal).toBe(5000)
    expect(paid.shortages).toEqual([])
    expect(stockAt(coffee)).toBe(-90)
    expect(listPreorders(db, { warehouseIds: [point.warehouseId] })).toHaveLength(0)
  })

  it('уже созданный заказ переводится в предзаказ без списания склада', () => {
    // Обычный заказ с нехваткой остаётся new: автоматического перевода нет.
    const sale = order([{ productId: coffee.id, qty: 100 }])
    expect(sale.status).toBe('new')
    expect(sale.shortages).toHaveLength(1)
    expect(listPreorders(db, { warehouseIds: [point.warehouseId] })).toHaveLength(0)
    expect(stockAt(coffee)).toBe(10)

    const converted = convertSaleToPreorder(db, sale.id, adminId)
    expect(converted.status).toBe('preorder')
    expect(converted.due).toBe(100000)
    expect(converted.shortages).toHaveLength(1)
    expect(stockAt(coffee)).toBe(10)
    expect(listPreorders(db, { warehouseIds: [point.warehouseId] })).toHaveLength(1)
    expect(() => convertSaleToPreorder(db, sale.id, adminId)).toThrowError(/уже переведён/)

    const prepaid = pay(sale.id, [{ method: 'card', amount: 100000 }])
    expect(prepaid.status).toBe('preorder')
    expect(prepaid.due).toBe(0)
    expect(prepaid.prepaidTotal).toBe(100000)
    expect(prepaid.payments[0].kind).toBe('prepayment')
    expect(stockAt(coffee)).toBe(10)

    const fulfilled = fulfillOrder(db, sale.id)
    expect(fulfilled.status).toBe('paid')
    expect(fulfilled.paidTotal).toBe(100000)
    expect(fulfilled.prepaidTotal).toBe(100000)
    expect(stockAt(coffee)).toBe(-90)
    expect(listPreorders(db, { warehouseIds: [point.warehouseId] })).toHaveLength(0)
    expect(() => convertSaleToPreorder(db, sale.id, adminId)).toThrowError(/только непроведённый/)
  })

  it('перевод в предзаказ сохраняет частичную предоплату', () => {
    const sale = order([{ productId: coffee.id, qty: 2 }])
    const partial = pay(sale.id, [{ method: 'cash', amount: 500 }])
    expect(partial.status).toBe('new')
    expect(partial.prepaidTotal).toBe(500)

    const converted = convertSaleToPreorder(db, sale.id, adminId)
    expect(converted.status).toBe('preorder')
    expect(converted.paidTotal).toBe(500)
    expect(converted.prepaidTotal).toBe(500)
    expect(converted.due).toBe(1500)
    expect(converted.payments[0].kind).toBe('prepayment')
    expect(stockAt(coffee)).toBe(10)

    // Полная предоплата в предзаказе не проводит заказ: склад ждёт выдачи.
    const fullyPrepaid = pay(sale.id, [{ method: 'card', amount: 1500 }])
    expect(fullyPrepaid.status).toBe('preorder')
    expect(fullyPrepaid.due).toBe(0)
    expect(fullyPrepaid.prepaidTotal).toBe(2000)
    expect(stockAt(coffee)).toBe(10)

    const fulfilled = fulfillOrder(db, sale.id)
    expect(fulfilled.status).toBe('paid')
    expect(fulfilled.paidTotal).toBe(2000)
    expect(stockAt(coffee)).toBe(8)
  })


  it('бесплатный заказ выдаётся без платежа', () => {
    const sale = order([{ productId: coffee.id, qty: 1, price: 0 }])
    expect(sale.total).toBe(0)
    expect(sale.due).toBe(0)
    const fulfilled = fulfillOrder(db, sale.id)
    expect(fulfilled.status).toBe('paid')
    expect(fulfilled.paidTotal).toBe(0)
    expect(stockAt(coffee)).toBe(9)
    expect(() => fulfillOrder(db, sale.id)).toThrowError(/уже проведён/)
  })

  it('частичная оплата нового заказа сохраняется как предоплата', () => {
    const sale = order([{ productId: coffee.id, qty: 2 }])
    const partial = pay(sale.id, [{ method: 'cash', amount: 500 }])
    expect(partial.status).toBe('new')
    expect(partial.paidTotal).toBe(500)
    expect(partial.prepaidTotal).toBe(500)
    expect(partial.due).toBe(1500)
    expect(partial.payments[0].kind).toBe('prepayment')
    expect(stockAt(coffee)).toBe(10)

    // Переплатить нельзя: остаток меньше суммы платежа.
    expect(() => pay(sale.id, [{ method: 'card', amount: 2000 }])).toThrowError(
      /больше остатка/,
    )

    const paid = pay(sale.id, [{ method: 'card', amount: 1500 }], true)
    expect(paid.status).toBe('paid')
    expect(paid.paidTotal).toBe(2000)
    expect(stockAt(coffee)).toBe(8)
  })
})


describe('скидки и промокоды', () => {
  it('процент скидки 1–10 уменьшает итог и сохраняется в заказе', () => {
    const sale = order(
      [
        { productId: coffee.id, qty: 2 },
        { productId: tea.id, qty: 1 },
      ],
      { discountPercent: 10 },
    )
    expect(sale.subtotal).toBe(2500)
    expect(sale.discountPercent).toBe(10)
    expect(sale.discountTotal).toBe(250)
    expect(sale.total).toBe(2250)
    expect(sale.promoCode).toBe('')
  })

  it('скидка фиксированной суммой уменьшает итог и сохраняется в заказе', () => {
    const sale = order(
      [
        { productId: coffee.id, qty: 2 },
        { productId: tea.id, qty: 1 },
      ],
      { discountAmount: 300 },
    )
    expect(sale.subtotal).toBe(2500)
    expect(sale.discountPercent).toBe(0)
    expect(sale.discountAmount).toBe(300)
    expect(sale.discountTotal).toBe(300)
    expect(sale.total).toBe(2200)
    expect(sale.promoCode).toBe('')
  })

  it('промокод администратора даёт свой процент', () => {
    createPromoCode(db, { code: 'sale5', percent: 5 })
    const sale = order([{ productId: coffee.id, qty: 2 }], { promoCode: 'sale5' })
    expect(sale.discountPercent).toBe(5)
    expect(sale.discountTotal).toBe(100)
    expect(sale.total).toBe(1900)
    expect(sale.promoCode).toBe('SALE5')
    expect(findPromoCode(db, 'SALE5', true)?.percent).toBe(5)
  })

  it('нельзя совместить виды скидки и превысить сумму заказа', () => {
    createPromoCode(db, { code: 'SALE5', percent: 5 })
    expect(() =>
      order([{ productId: coffee.id, qty: 1 }], { promoCode: 'SALE5', discountPercent: 10 }),
    ).toThrowError(/одну скидку/)
    expect(() =>
      order([{ productId: coffee.id, qty: 1 }], {
        discountPercent: 5,
        discountAmount: 100,
      }),
    ).toThrowError(/одну скидку/)
    expect(() =>
      order([{ productId: coffee.id, qty: 1 }], {
        promoCode: 'SALE5',
        discountAmount: 100,
      }),
    ).toThrowError(/одну скидку/)
    expect(() =>
      order([{ productId: coffee.id, qty: 1 }], { discountPercent: 11 }),
    ).toThrowError(/от 1 до 10/)
    expect(() =>
      order([{ productId: coffee.id, qty: 1 }], { discountAmount: 5000 }),
    ).toThrowError(/больше суммы заказа/)
    expect(() =>
      order([{ productId: coffee.id, qty: 1 }], { promoCode: 'НЕТ' }),
    ).toThrowError(/не найден или отключён/)
  })

  it('отключённый промокод не применяется', () => {
    const promo = createPromoCode(db, { code: 'OFF', percent: 7 })
    updatePromoCode(db, promo.id, { active: false })
    expect(() => order([{ productId: coffee.id, qty: 1 }], { promoCode: 'OFF' })).toThrowError(
      /не найден или отключён/,
    )
    expect(listPromoCodes(db)[0].active).toBe(false)
  })

  it('без скидки итог равен сумме позиций', () => {
    const discount = resolveOrderDiscount(db, 333.33, undefined, undefined)
    expect(discount).toEqual({ percent: 0, amount: 0, total: 0, promoCode: '' })
  })
})

describe('клиенты кассы', () => {
  it('ищет покупателя по цифрам телефона и не создаёт дубль', () => {
    const first = order([{ productId: coffee.id, qty: 1 }], {
      customer: { name: 'Анна', phone: '+7 (999) 123-45-67' },
    })
    expect(first.customerId).toBeTruthy()
    expect(first.customerName).toBe('Анна')
    expect(first.customerPhone).toBe('+7 (999) 123-45-67')

    const second = order([{ productId: coffee.id, qty: 1 }], {
      customer: { phone: '89991234567' },
    })
    expect(second.customerId).toBe(first.customerId)
    expect(second.customerName).toBe('Анна')
    expect(second.customerPhone).toBe(first.customerPhone)
    expect(listCustomers(db)).toHaveLength(1)

    expect(phoneKey('8 (999) 123-45-67')).toBe('9991234567')
    expect(listCustomers(db, '999')).toHaveLength(1)
    expect(listCustomers(db, 'анна')).toHaveLength(1)
    expect(listCustomers(db, 'пётр')).toHaveLength(0)
  })

  it('без покупателя заказ сохраняется без карточки', () => {
    const sale = order([{ productId: tea.id, qty: 1 }], { customer: null })
    expect(sale.customerId).toBeNull()
    expect(listCustomers(db)).toHaveLength(0)
  })

  it('карточка хранит контакты, архив и историю заказов клиента', () => {
    const sale = order([{ productId: coffee.id, qty: 1 }], {
      customer: { name: 'Анна', phone: '+7 (999) 123-45-67' },
    })
    pay(sale.id, [{ method: 'cash', amount: sale.total }])
    fulfillOrder(db, sale.id)

    const customerId = sale.customerId as string
    const detail = getCustomerDetail(db, customerId, [point.warehouseId])
    expect(detail?.ordersCount).toBe(1)
    expect(detail?.paidTotal).toBe(sale.total)
    expect(detail?.lastOrderAt).toBe(sale.date)
    expect(detail?.sales[0]?.id).toBe(sale.id)
    expect(detail?.archived).toBe(false)

    const updated = updateCustomer(db, customerId, {
      email: 'anna@example.com',
      address: 'Москва, Тверская 1',
      note: 'Постоянный покупатель',
    })
    expect(updated.email).toBe('anna@example.com')
    expect(updated.address).toBe('Москва, Тверская 1')
    expect(updated.note).toBe('Постоянный покупатель')

    // Второй клиент остаётся активным: архив не должен его показывать.
    createOrder(db, {
      pointId: point.id,
      authorId: adminId,
      items: [{ productId: tea.id, qty: 1 }],
      customer: { name: 'Иван', phone: '+7 999 222-33-44' },
    })

    updateCustomer(db, customerId, { archived: true })
    expect(listCustomers(db)).toHaveLength(1)
    const archivedList = listCustomers(db, '', 50, true)
    expect(archivedList).toHaveLength(1)
    expect(archivedList[0].id).toBe(customerId)
    expect(getCustomerDetail(db, customerId, [point.warehouseId])?.archived).toBe(true)

    updateCustomer(db, customerId, { archived: false })
    expect(listCustomers(db)).toHaveLength(2)
  })

  it('собирает купленные товары по оплаченным заказам и учитывает возвраты', () => {
    const first = order(
      [
        { productId: coffee.id, qty: 2 },
        { productId: tea.id, qty: 1 },
      ],
      { customer: { name: 'Анна', phone: '+7 (999) 123-45-67' } },
    )
    pay(first.id, [{ method: 'cash', amount: first.total }])
    fulfillOrder(db, first.id)

    const second = order([{ productId: coffee.id, qty: 3 }], {
      customer: { name: 'Анна', phone: '89991234567' },
    })
    pay(second.id, [{ method: 'card', amount: second.total }])
    fulfillOrder(db, second.id)

    // Неоплаченный заказ не должен попадать в купленные товары.
    order([{ productId: coffee.id, qty: 10 }], {
      customer: { name: 'Анна', phone: '+7 999 123-45-67' },
    })

    // Возврат одной штуки уменьшает количество, но покупка остаётся в истории.
    returnSale(db, {
      saleId: second.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 1 }],
      refundMethod: 'none',
    })

    const customerId = first.customerId as string
    const purchases = getCustomerPurchases(db, customerId, [point.warehouseId])
    expect(purchases.map((item) => item.name)).toEqual(['Кофе', 'Чай'])

    const coffeePurchase = purchases.find((item) => item.productId === coffee.id)
    expect(coffeePurchase?.qty).toBe(4)
    expect(coffeePurchase?.orders).toHaveLength(2)
    expect(new Set(coffeePurchase?.orders.map((item) => item.saleId))).toEqual(
      new Set([first.id, second.id]),
    )
    expect(new Set(coffeePurchase?.orders.map((item) => item.saleNumber))).toEqual(
      new Set([first.number, second.number]),
    )

    const teaPurchase = purchases.find((item) => item.productId === tea.id)
    expect(teaPurchase?.qty).toBe(1)
    expect(teaPurchase?.orders).toHaveLength(1)

    // Чужие точки и отсутствие доступных складов не раскрывают покупки.
    expect(getCustomerPurchases(db, customerId, [])).toEqual([])
    expect(getCustomerPurchases(db, customerId, ['unknown-warehouse'])).toEqual([])

    // Возврат тоже ведёт в исходный заказ из истории склада.
    const returnMove = listMovements(db, point.warehouseId, coffee.id).find(
      (item) => item.documentType === 'return',
    )
    expect(returnMove?.saleId).toBe(second.id)
  })

  it('нельзя сохранить телефон, который уже занят другим клиентом', () => {
    createOrder(db, {
      pointId: point.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 1 }],
      customer: { name: 'Анна', phone: '+7 999 111-22-33' },
    })
    const second = createOrder(db, {
      pointId: point.id,
      authorId: adminId,
      items: [{ productId: tea.id, qty: 1 }],
      customer: { name: 'Иван', phone: '+7 999 444-55-66' },
    })
    expect(() =>
      updateCustomer(db, second.customerId as string, { phone: '89991112233' }),
    ).toThrowError(/телефоном уже есть/)
  })
})

describe('след продажи в складских журналах', () => {
  it('движение появляется только после оплаты, в журнале документов продажи нет', () => {
    const sale = order([{ productId: coffee.id, qty: 2 }])
    expect(listMovements(db, point.warehouseId, coffee.id)).toHaveLength(1)

    pay(sale.id, [{ method: 'cash', amount: 2000 }])
    fulfillOrder(db, sale.id)
    const moves = listMovements(db, point.warehouseId, coffee.id)
    const move = moves.find((item) => item.documentId === sale.documentId)
    expect(move?.documentNumber).toBe('ПРД-000001')
    expect(move?.documentType).toBe('sale')
    expect(move?.saleId).toBe(sale.id)
    expect(move?.delta).toBe(-2)

    const journal = listDocuments(db, { warehouseIds: [point.warehouseId] })
    expect(journal.some((doc) => doc.type === 'sale')).toBe(false)
    const withSales = listDocuments(db, {
      warehouseIds: [point.warehouseId],
      includeSales: true,
    })
    const saleDoc = withSales.find((doc) => doc.type === 'sale')
    expect(saleDoc).toBeDefined()
    // Журнал «Документы» открывает чек по saleId, а не только печатную форму.
    expect(saleDoc?.saleId).toBe(sale.id)
  })

  it('неоплаченный заказ не попадает в журнал продаж как выручка', () => {
    order([{ productId: coffee.id, qty: 1 }])
    expect(salesToday(db, point.warehouseId)).toEqual({ count: 0, total: 0 })
    const listed = listSales(db, { warehouseIds: [point.warehouseId] })
    expect(listed).toHaveLength(1)
    expect(listed[0].status).toBe('new')
    expect(listed[0].due).toBe(1000)
  })
})

describe('редактирование непроведённого заказа', () => {
  it('меняет состав, клиента, скидку и комментарий, сохраняя оплаты и склад', () => {
    const sale = order([{ productId: coffee.id, qty: 2 }], { comment: 'Старый комментарий' })
    const prepaid = pay(sale.id, [{ method: 'cash', amount: 500 }])
    expect(prepaid.paidTotal).toBe(500)

    const updated = updateOrder(db, {
      saleId: sale.id,
      authorId: adminId,
      items: [
        { productId: tea.id, qty: 3 },
        { productId: service.id, qty: 1, price: 300 },
      ],
      comment: 'Доставка в офис',
      discountPercent: 10,
      customer: { name: 'Анна', phone: '+7 999 111-22-33' },
    })

    expect(updated.id).toBe(sale.id)
    expect(updated.number).toBe(sale.number)
    expect(updated.documentId).toBe(sale.documentId)
    expect(updated.status).toBe('new')
    expect(updated.items).toHaveLength(2)
    expect(updated.items[0]).toMatchObject({ productId: tea.id, qty: 3, price: 500 })
    expect(updated.items[1]).toMatchObject({ productId: service.id, qty: 1, price: 300 })
    expect(updated.itemsCount).toBe(2)
    expect(updated.subtotal).toBe(1800)
    expect(updated.discountPercent).toBe(10)
    expect(updated.discountTotal).toBe(180)
    expect(updated.total).toBe(1620)
    expect(updated.costTotal).toBe(900)
    expect(updated.comment).toBe('Доставка в офис')
    expect(updated.customerName).toBe('Анна')
    expect(updated.customerPhone).toBe('+7 999 111-22-33')
    expect(updated.customerId).toBeTruthy()
    expect(updated.paidTotal).toBe(500)
    expect(updated.due).toBe(1120)
    expect(updated.payments).toHaveLength(1)

    // Старые позиции заменены, но склад и выручка не тронуты.
    expect(updated.items.some((item) => item.productId === coffee.id)).toBe(false)
    expect(stockAt(coffee)).toBe(10)
    expect(stockAt(tea)).toBe(5)
    expect(salesToday(db, point.warehouseId)).toEqual({ count: 0, total: 0 })
    expect(getSale(db, sale.id)?.total).toBe(1620)
  })

  it('сохраняет предзаказ и частичную предоплату при изменении состава', () => {
    const preorder = order([{ productId: coffee.id, qty: 2 }], { preorder: true })
    pay(preorder.id, [{ method: 'card', amount: 500 }])

    const updated = updateOrder(db, {
      saleId: preorder.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 3 }],
    })

    expect(updated.status).toBe('preorder')
    expect(updated.total).toBe(3000)
    expect(updated.paidTotal).toBe(500)
    expect(updated.prepaidTotal).toBe(500)
    expect(updated.due).toBe(2500)
    expect(updated.payments[0].kind).toBe('prepayment')
    expect(stockAt(coffee)).toBe(10)
    expect(listPreorders(db, { warehouseIds: [point.warehouseId] })).toHaveLength(1)
  })

  it('не даёт уменьшить итог ниже уже принятых оплат', () => {
    const sale = order([{ productId: coffee.id, qty: 2 }])
    pay(sale.id, [{ method: 'cash', amount: 1500 }])

    expect(() =>
      updateOrder(db, {
        saleId: sale.id,
        authorId: adminId,
        items: [{ productId: coffee.id, qty: 1 }],
      }),
    ).toThrowError(/меньше уже принятых оплат/)

    // Транзакция откатилась: состав, итог и склад остались прежними.
    const stored = getSale(db, sale.id)
    expect(stored?.total).toBe(2000)
    expect(stored?.items[0].qty).toBe(2)
    expect(stored?.paidTotal).toBe(1500)
    expect(stockAt(coffee)).toBe(10)
  })

  it('не редактирует проведённый заказ', () => {
    const sale = order([{ productId: coffee.id, qty: 1 }])
    pay(sale.id, [{ method: 'cash', amount: 1000 }])
    fulfillOrder(db, sale.id)

    expect(() =>
      updateOrder(db, {
        saleId: sale.id,
        authorId: adminId,
        items: [{ productId: tea.id, qty: 1 }],
      }),
    ).toThrowError(/Проведённый заказ нельзя редактировать/)

    expect(getSale(db, sale.id)?.status).toBe('paid')
    expect(stockAt(coffee)).toBe(9)
    expect(stockAt(tea)).toBe(5)
  })

  it('не редактирует отменённый заказ', () => {
    const sale = order([{ productId: coffee.id, qty: 1 }])
    // Отдельного действия отмены пока нет, но статус уже зарезервирован
    // схемой и может прийти из старых данных.
    db.prepare("UPDATE sales SET status = 'cancelled' WHERE id = ?").run(sale.id)

    expect(() =>
      updateOrder(db, {
        saleId: sale.id,
        authorId: adminId,
        items: [{ productId: tea.id, qty: 1 }],
      }),
    ).toThrowError(/Отменённый заказ нельзя редактировать/)
    expect(getSale(db, sale.id)?.items[0].productId).toBe(coffee.id)
  })

  it('требует открытую смену на точке заказа', () => {
    const sale = order([{ productId: coffee.id, qty: 1 }])
    closeShift(db, {
      pointId: point.id,
      authorId: adminId,
      actualCash: 0,
      actualCard: 0,
    })

    expect(() =>
      updateOrder(db, {
        saleId: sale.id,
        authorId: adminId,
        items: [{ productId: tea.id, qty: 1 }],
      }),
    ).toThrowError(/нет открытой кассовой смены/)
    expect(getSale(db, sale.id)?.items[0].productId).toBe(coffee.id)
  })

  it('не редактирует заказ, по которому уже двигали склад', () => {
    const sale = order([{ productId: coffee.id, qty: 1 }])
    pay(sale.id, [{ method: 'cash', amount: 1000 }], true)
    // Имитируем несогласованные старые данные: движения уже есть, а статус
    // вернули в «новый». Правка должна остановиться до пересчёта состава.
    db.prepare("UPDATE sales SET status = 'new', paid_at = NULL WHERE id = ?").run(sale.id)

    expect(() =>
      updateOrder(db, {
        saleId: sale.id,
        authorId: adminId,
        items: [{ productId: tea.id, qty: 1 }],
      }),
    ).toThrowError(/уже есть движения склада/)
    expect(stockAt(coffee)).toBe(9)
    expect(getSale(db, sale.id)?.status).toBe('new')
  })

  it('не редактирует заказ, по которому уже были возвраты', () => {
    const sale = order([{ productId: coffee.id, qty: 1 }])
    pay(sale.id, [{ method: 'cash', amount: 1000 }], true)
    returnSale(db, {
      saleId: sale.id,
      authorId: adminId,
      items: [{ productId: coffee.id, qty: 1 }],
      refundMethod: 'none',
    })
    // Убираем движения основного документа, чтобы проверка дошла именно до
    // возвратов, и возвращаем заказ в редактируемый статус.
    db.prepare('DELETE FROM stock_moves WHERE document_id = ?').run(sale.documentId)
    db.prepare("UPDATE sales SET status = 'preorder', paid_at = NULL WHERE id = ?").run(sale.id)

    expect(() =>
      updateOrder(db, {
        saleId: sale.id,
        authorId: adminId,
        items: [{ productId: tea.id, qty: 1 }],
      }),
    ).toThrowError(/уже есть возвраты/)
    expect(getSale(db, sale.id)?.items[0].productId).toBe(coffee.id)
  })
})

describe('удаление оплаты из непроведённого заказа', () => {
  it('пересчитывает суммы и позволяет затем удалить заказ', () => {
    const sale = order([{ productId: coffee.id, qty: 1 }])
    const paid = pay(sale.id, [
      { method: 'cash', amount: 300 },
      { method: 'card', amount: 200 },
    ])
    expect(paid.payments).toHaveLength(2)
    const cashPayment = paid.payments[0]
    expect(cashPayment.method).toBe('cash')

    const updated = deletePayment(db, {
      saleId: sale.id,
      paymentId: cashPayment.id,
      authorId: adminId,
    })
    expect(updated.paidTotal).toBe(200)
    expect(updated.paidCash).toBe(0)
    expect(updated.paidCard).toBe(200)
    expect(updated.prepaidTotal).toBe(200)
    expect(updated.due).toBe(800)
    expect(updated.payments).toHaveLength(1)
    expect(updated.payments[0].method).toBe('card')
    expect(stockAt(coffee)).toBe(10)

    const cleared = deletePayment(db, {
      saleId: sale.id,
      paymentId: updated.payments[0].id,
      authorId: adminId,
    })
    expect(cleared.paidTotal).toBe(0)
    expect(cleared.paidCash).toBe(0)
    expect(cleared.paidCard).toBe(0)
    expect(cleared.prepaidTotal).toBe(0)
    expect(cleared.due).toBe(1000)
    expect(cleared.payments).toHaveLength(0)

    deleteOrder(db, { saleId: sale.id, authorId: adminId })
    expect(getSale(db, sale.id)).toBeNull()
    expect(stockAt(coffee)).toBe(10)
  })

  it('не удаляет оплату проведённого заказа', () => {
    const sale = order([{ productId: coffee.id, qty: 1 }])
    const paid = pay(sale.id, [{ method: 'cash', amount: 1000 }])
    fulfillOrder(db, sale.id)

    expect(() =>
      deletePayment(db, {
        saleId: sale.id,
        paymentId: paid.payments[0].id,
        authorId: adminId,
      }),
    ).toThrowError(/Проведённый заказ нельзя изменять/)
    expect(getSale(db, sale.id)?.paidTotal).toBe(1000)
    expect(stockAt(coffee)).toBe(9)
  })

  it('не удаляет оплату, если она относится к другому заказу', () => {
    const first = order([{ productId: coffee.id, qty: 1 }])
    const second = order([{ productId: tea.id, qty: 1 }])
    const paid = pay(first.id, [{ method: 'cash', amount: 300 }])

    expect(() =>
      deletePayment(db, {
        saleId: second.id,
        paymentId: paid.payments[0].id,
        authorId: adminId,
      }),
    ).toThrowError(/Оплата не найдена/)
    expect(getSale(db, first.id)?.paidTotal).toBe(300)
    expect(getSale(db, second.id)?.paidTotal).toBe(0)
  })
})

describe('удаление непроведённого заказа', () => {
  it('удаляет заказ и его документ, не меняя остатки склада', () => {
    const sale = order([
      { productId: coffee.id, qty: 2 },
      { productId: tea.id, qty: 1 },
    ])
    expect(listSales(db, { warehouseIds: [point.warehouseId] })).toHaveLength(1)

    deleteOrder(db, { saleId: sale.id, authorId: adminId })

    expect(getSale(db, sale.id)).toBeNull()
    expect(listSales(db, { warehouseIds: [point.warehouseId] })).toHaveLength(0)
    const document = db
      .prepare('SELECT COUNT(*) AS count FROM documents WHERE id = ?')
      .get(sale.documentId) as { count: number }
    const items = db
      .prepare('SELECT COUNT(*) AS count FROM document_items WHERE document_id = ?')
      .get(sale.documentId) as { count: number }
    expect(Number(document.count)).toBe(0)
    expect(Number(items.count)).toBe(0)
    expect(stockAt(coffee)).toBe(10)
    expect(stockAt(tea)).toBe(5)
  })

  it('не удаляет проведённый заказ', () => {
    const sale = order([{ productId: coffee.id, qty: 1 }])
    pay(sale.id, [{ method: 'cash', amount: 1000 }])
    fulfillOrder(db, sale.id)

    expect(() => deleteOrder(db, { saleId: sale.id, authorId: adminId })).toThrowError(
      /Проведённый заказ нельзя удалить/,
    )
    expect(getSale(db, sale.id)?.status).toBe('paid')
    expect(stockAt(coffee)).toBe(9)
  })

  it('не удаляет заказ с принятой предоплатой, пока оплата не удалена', () => {
    const sale = order([{ productId: coffee.id, qty: 2 }])
    pay(sale.id, [{ method: 'cash', amount: 500 }])

    expect(() => deleteOrder(db, { saleId: sale.id, authorId: adminId })).toThrowError(
      /Сначала удалите их/,
    )
    const stored = getSale(db, sale.id)
    expect(stored?.paidTotal).toBe(500)
    expect(stored?.payments).toHaveLength(1)
    expect(stockAt(coffee)).toBe(10)
  })

  it('не удаляет заказ с движениями склада из старых данных', () => {
    const sale = order([{ productId: coffee.id, qty: 1 }])
    pay(sale.id, [{ method: 'cash', amount: 1000 }], true)
    db.prepare("UPDATE sales SET status = 'new', paid_at = NULL, paid_total = 0, paid_cash = 0 WHERE id = ?").run(
      sale.id,
    )
    db.prepare('DELETE FROM sale_payments WHERE sale_id = ?').run(sale.id)

    expect(() => deleteOrder(db, { saleId: sale.id, authorId: adminId })).toThrowError(
      /уже есть движения склада/,
    )
    expect(getSale(db, sale.id)?.status).toBe('new')
    expect(stockAt(coffee)).toBe(9)
  })

  it('требует открытую смену на точке заказа', () => {
    const sale = order([{ productId: coffee.id, qty: 1 }])
    closeShift(db, {
      pointId: point.id,
      authorId: adminId,
      actualCash: 0,
      actualCard: 0,
    })

    expect(() => deleteOrder(db, { saleId: sale.id, authorId: adminId })).toThrowError(
      /нет открытой кассовой смены/,
    )
    expect(getSale(db, sale.id)).not.toBeNull()
  })
})

