import type { DatabaseSync } from 'node:sqlite'
import { formatDocumentNumber } from '../shared/documents.js'
import type {
  Customer,
  CustomerDetail,
  CustomerPurchase,
  PaymentKind,
  PaymentMethod,
  Product,
  ReturnRefundMethod,
  Sale,
  SaleDetail,
  SaleItem,
  SaleListSummary,
  SalePayment,
  SaleReturn,
  SaleShortage,
  SaleStatus,
} from '../shared/types.js'
import { transaction } from './db.js'
import { requireOpenShift } from './cash.js'
import { drainFiscalQueue, listSaleReceipts, queueRefundReceipt, queueSaleReceipt } from './fiscal.js'
import { findPromoCode } from './promo.js'
import { applyStock, writeMove } from './stock.js'
import { getPoint, getProduct, reservedQty, stockQty } from './store.js'
import {
  badRequest,
  nowIso,
  notFound,
  optionalString,
  requireMoney,
  requirePositiveInt,
  uid,
} from './util.js'

// Заказ на кассе. Создание заказа, оплата и предзаказы — одна модель:
//
//   new      — заказ создан, ждёт оплаты; склад ещё не тронут;
//   preorder — заказ отложен при создании или переводом из карточки;
//              можно принимать предоплаты;
//   paid     — заказ оплачен и выдан, товар списан со склада.
//
// Нехватка товара не блокирует продажу: оплата и выдача разрешены, а остаток
// может уйти в минус. Уже созданный непроведённый заказ можно перевести в
// предзаказ из карточки: это меняет только состояние и не двигает склад.
//
// Оплата может быть разделена на наличные и безнал. Предоплаты уменьшают
// сумму к оплате при выдаче, а списание остатка происходит ровно один раз —
// в момент, когда заказ становится оплаченным. Пока заказ new/preorder, его
// позиции держат резерв, но не создают движений склада: брошенный заказ можно
// удалить, а история движений остаётся чистой.
//
// Документ продажи (тип sale) создаётся вместе с заказом: он хранит номер,
// позиции и снимок себестоимости. Движения склада появляются позже — при
// оплате/выдаче.

type Row = Record<string, unknown>

const str = (value: unknown): string => (value === null || value === undefined ? '' : String(value))
const num = (value: unknown): number => {
  const result = Number(value)
  return Number.isFinite(result) ? result : 0
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

// ----- клиенты -----

// Телефон ищется по цифрам и без учёта формата: «+7 (999) 123-45-67» и
// «89991234567» — один и тот же покупатель. Для сравнения берём последние
// десять цифр: так совпадают записи с кодом страны и без него.
export function phoneKey(phone: string): string {
  const digits = phone.replace(/\D/g, '')
  return digits.length > 10 ? digits.slice(-10) : digits
}

function mapCustomerRow(row: Row): Customer {
  return {
    id: str(row.id),
    name: str(row.name),
    phone: str(row.phone),
    email: str(row.email),
    address: str(row.address),
    note: str(row.note),
    archived: Number(row.archived) === 1,
    archivedAt: row.archived_at ? str(row.archived_at) : null,
    createdAt: str(row.created_at),
  }
}

function customerConditions(
  query: string,
  archivedOnly: boolean,
): { where: string; params: string[] } {
  const conditions = [archivedOnly ? 'archived = 1' : 'archived = 0']
  const params: string[] = []
  const term = query.trim()
  if (term) {
    conditions.push(
      `(text_matches(name, ?) OR text_matches(phone, ?) OR text_matches(email, ?) OR
        text_matches(address, ?) OR text_matches(note, ?))`,
    )
    params.push(term, term, term, term, term)
  }
  return { where: `WHERE ${conditions.join(' AND ')}`, params }
}

// Список клиентов для справочника и подсказок на кассе. По умолчанию
// возвращаются только активные карточки; archivedOnly=true — только архив.
// Поиск выполняется в SQLite, поэтому limit и offset относятся ко всему
// справочнику, а не к уже загруженной браузером части.
export function listCustomers(
  db: DatabaseSync,
  query = '',
  limit = 50,
  archivedOnly = false,
  offset = 0,
): Customer[] {
  const { where, params } = customerConditions(query, archivedOnly)
  const term = query.trim()
  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 1, 1), 5000)
  const safeOffset = Math.max(0, Math.trunc(offset) || 0)
  // Сначала те, чьё имя или телефон совпали: продавцу обычно нужен конкретный
  // человек, а не все однофамильцы. Регистр сравнивает text_matches.
  const order = term
    ? `ORDER BY CASE
         WHEN text_matches(name, ?) THEN 0
         WHEN text_matches(phone, ?) THEN 1
         ELSE 2
       END, name COLLATE NOCASE ASC`
    : 'ORDER BY created_at DESC'
  const orderParams = term ? [term, term] : []
  const rows = db
    .prepare(`SELECT * FROM customers ${where} ${order} LIMIT ? OFFSET ?`)
    .all(...params, ...orderParams, safeLimit, safeOffset) as Row[]
  return rows.map(mapCustomerRow)
}

export function countCustomers(
  db: DatabaseSync,
  query = '',
  archivedOnly = false,
): number {
  const { where, params } = customerConditions(query, archivedOnly)
  const row = db.prepare(`SELECT COUNT(*) AS count FROM customers ${where}`).get(...params) as
    | Row
    | undefined
  return num(row?.count)
}


export function getCustomer(db: DatabaseSync, id: string): Customer | null {
  const row = db.prepare('SELECT * FROM customers WHERE id = ?').get(id) as Row | undefined
  return row ? mapCustomerRow(row) : null
}

export interface CustomerInput {
  name?: unknown
  phone?: unknown
  email?: unknown
  address?: unknown
  note?: unknown
  archived?: unknown
}

// Поиск существующей карточки: телефон важнее имени, потому что именно он
// отличает тёзок. Сравнение идёт по цифрам, без формата и кода страны.
function findCustomer(
  db: DatabaseSync,
  name: string,
  phone: string,
  excludeId = '',
): Customer | null {
  const key = phoneKey(phone)
  const lowered = name.toLowerCase()
  const rows = db.prepare('SELECT * FROM customers').all() as Row[]
  for (const row of rows) {
    const customer = mapCustomerRow(row)
    if (excludeId && customer.id === excludeId) continue
    if (key && phoneKey(customer.phone) === key) return customer
    if (!key && lowered && customer.name.toLowerCase() === lowered) return customer
  }
  return null
}


// Создание клиента из интерфейса или с кассы: достаточно имени или телефона.
// Если такой покупатель уже есть (телефон совпал), возвращаем существующую
// карточку — дубли в справочнике не появляются. Пустые контакты заполняем,
// но уже введённые данные не перезаписываем.
export function createCustomer(db: DatabaseSync, input: CustomerInput): Customer {
  const name = optionalString(input.name, 120)
  const phone = optionalString(input.phone, 40)
  const email = optionalString(input.email, 160)
  const address = optionalString(input.address, 300)
  const note = optionalString(input.note, 500)
  if (!name && !phone) throw badRequest('Укажите имя или телефон клиента')
  const existing = findCustomer(db, name, phone)
  if (existing) {
    const nextName = existing.name || name
    const nextPhone = existing.phone || phone
    const nextEmail = existing.email || email
    const nextAddress = existing.address || address
    const nextNote = existing.note || note
    if (
      nextName !== existing.name ||
      nextPhone !== existing.phone ||
      nextEmail !== existing.email ||
      nextAddress !== existing.address ||
      nextNote !== existing.note
    ) {
      db.prepare(
        'UPDATE customers SET name = ?, phone = ?, email = ?, address = ?, note = ? WHERE id = ?',
      ).run(nextName, nextPhone, nextEmail, nextAddress, nextNote, existing.id)
      return {
        ...existing,
        name: nextName,
        phone: nextPhone,
        email: nextEmail,
        address: nextAddress,
        note: nextNote,
      }
    }
    return existing
  }
  const id = uid()
  const createdAt = nowIso()
  db.prepare(
    `INSERT INTO customers
       (id, name, phone, email, address, note, archived, archived_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
  ).run(id, name, phone, email, address, note, createdAt)
  return {
    id,
    name,
    phone,
    email,
    address,
    note,
    archived: false,
    archivedAt: null,
    createdAt,
  }
}


// Правка карточки. Пустые поля сохраняются осознанно: продавец мог стереть
// телефон или заметку. Телефон другого клиента не допускается — иначе на
// кассе будет непонятно, какую карточку выбрать.
export function updateCustomer(db: DatabaseSync, id: string, input: CustomerInput): Customer {
  const existing = getCustomer(db, id)
  if (!existing) throw notFound('Клиент не найден')
  const name = input.name === undefined ? existing.name : optionalString(input.name, 120)
  const phone = input.phone === undefined ? existing.phone : optionalString(input.phone, 40)
  const email = input.email === undefined ? existing.email : optionalString(input.email, 160)
  const address = input.address === undefined ? existing.address : optionalString(input.address, 300)
  const note = input.note === undefined ? existing.note : optionalString(input.note, 500)
  if (!name && !phone) throw badRequest('Укажите имя или телефон клиента')
  if (phone) {
    const duplicate = findCustomer(db, name, phone, id)
    // Сравниваем только телефон: одинаковые имена бывают у разных людей.
    if (duplicate && phoneKey(duplicate.phone) === phoneKey(phone)) {
      throw badRequest(
        `Клиент с таким телефоном уже есть: ${duplicate.name || duplicate.phone || 'без имени'}`,
      )
    }
  }
  const archived = typeof input.archived === 'boolean' ? input.archived : existing.archived
  const archivedAt = archived ? existing.archivedAt || nowIso() : null
  db.prepare(
    `UPDATE customers
     SET name = ?, phone = ?, email = ?, address = ?, note = ?, archived = ?, archived_at = ?
     WHERE id = ?`,
  ).run(name, phone, email, address, note, archived ? 1 : 0, archivedAt, id)
  return { ...existing, name, phone, email, address, note, archived, archivedAt }
}


function resolveSaleCustomer(
  db: DatabaseSync,
  input: SaleCustomerInput | null | undefined,
): Customer | null {
  if (!input) return null
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (id) {
    const customer = getCustomer(db, id)
    if (!customer) throw badRequest('Клиент не найден — обновите список и выберите снова')
    return customer
  }
  const name = optionalString(input.name, 120)
  const phone = optionalString(input.phone, 40)
  if (!name && !phone) return null
  return createCustomer(db, { name, phone })
}

// ----- продажи -----
export interface SaleCustomerInput {
  id?: unknown
  name?: unknown
  phone?: unknown
}

export interface SaleItemInput {
  productId: unknown
  qty: unknown
  // Цена, если продавец изменил её на кассе. Не указана — берём из карточки.
  price?: unknown
}

export interface CreateOrderInput {
  pointId: string
  authorId: string
  customer?: SaleCustomerInput | null
  comment?: unknown
  items: SaleItemInput[]
  // Скидка: процент вручную (1–10), фиксированная сумма или промокод
  // администратора. Одновременно можно передать только один вид скидки.
  discountPercent?: unknown
  discountAmount?: unknown
  promoCode?: unknown
  // Создать заказ сразу предзаказом. Такой заказ не списывает склад и
  // принимает предоплаты до выдачи. Уже созданный заказ можно перевести
  // отдельным действием convertSaleToPreorder.
  preorder?: boolean
}

export interface UpdateOrderInput
  extends Omit<CreateOrderInput, 'pointId' | 'preorder'> {
  saleId: string
}

const SALE_FROM = `
  FROM sales s
  JOIN documents d ON d.id = s.document_id
  LEFT JOIN users u ON u.id = s.author_id
  LEFT JOIN warehouses w ON w.id = d.from_warehouse_id
  LEFT JOIN points p ON p.id = w.point_id
`

const SALE_SELECT = `
  SELECT s.*, d.number AS document_number, d.date AS document_date,
         d.items_count AS items_count, d.comment AS document_comment,
         d.from_warehouse_id AS warehouse_id,
         u.name AS author_name,
         w.point_id AS point_id, p.name AS point_name,
         COALESCE((SELECT SUM(r.returned_total) FROM sale_returns r WHERE r.sale_id = s.id), 0) AS returned_total,
         COALESCE((SELECT SUM(r.refund_total) FROM sale_returns r WHERE r.sale_id = s.id), 0) AS refunded_total,
         COALESCE((SELECT SUM(CASE WHEN r.refund_method = 'cash' THEN r.refund_total ELSE 0 END)
                   FROM sale_returns r WHERE r.sale_id = s.id), 0) AS refunded_cash,
         COALESCE((SELECT SUM(CASE WHEN r.refund_method = 'card' THEN r.refund_total ELSE 0 END)
                   FROM sale_returns r WHERE r.sale_id = s.id), 0) AS refunded_card
  ${SALE_FROM}
`

const SALE_STATUSES: SaleStatus[] = ['new', 'preorder', 'paid', 'cancelled']

function saleStatus(value: unknown): SaleStatus {
  const text = str(value)
  return (SALE_STATUSES as string[]).includes(text) ? (text as SaleStatus) : 'paid'
}

function mapSaleRow(row: Row): Sale {
  const total = num(row.total)
  const paidTotal = num(row.paid_total)
  const returnedTotal = roundMoney(num(row.returned_total))
  return {
    id: str(row.id),
    documentId: str(row.document_id),
    number: str(row.document_number),
    date: str(row.document_date),
    customerId: row.customer_id ? String(row.customer_id) : null,
    customerName: str(row.customer_name),
    customerPhone: str(row.customer_phone),
    subtotal: num(row.subtotal) || total,
    discountPercent: num(row.discount_percent),
    discountAmount: num(row.discount_amount),
    discountTotal: num(row.discount_total),
    promoCode: str(row.promo_code),
    total,
    paidTotal,
    paidCash: num(row.paid_cash),
    paidCard: num(row.paid_card),
    prepaidTotal: num(row.prepaid_total),
    due: Math.max(0, roundMoney(total - paidTotal)),
    returnedTotal,
    refundedTotal: roundMoney(num(row.refunded_total)),
    refundedCash: roundMoney(num(row.refunded_cash)),
    refundedCard: roundMoney(num(row.refunded_card)),
    netTotal: Math.max(0, roundMoney(total - returnedTotal)),
    fullyReturned: total > 0 && returnedTotal >= total - 0.005,
    status: saleStatus(row.status),
    paidAt: row.paid_at ? str(row.paid_at) : null,
    costTotal: num(row.cost_total),
    itemsCount: num(row.items_count),
    authorName: str(row.author_name) || '—',
    pointId: row.point_id ? String(row.point_id) : null,
    pointName: str(row.point_name),
    comment: str(row.comment),
    createdAt: str(row.created_at),
  }
}

function mapPaymentRow(row: Row): SalePayment {
  const method: PaymentMethod = row.method === 'card' ? 'card' : 'cash'
  const kind: PaymentKind = row.kind === 'prepayment' ? 'prepayment' : 'payment'
  return {
    id: str(row.id),
    method,
    kind,
    amount: num(row.amount),
    shiftId: row.shift_id ? String(row.shift_id) : null,
    authorName: str(row.author_name) || '—',
    createdAt: str(row.created_at),
  }
}

export interface SaleFilter {
  warehouseIds: string[]
  query?: string
  limit?: number
  offset?: number
  // Необязательный фильтр по состоянию: журнал продаж и предзаказы
  // пользуются одним запросом, но показывают разные срезы.
  status?: SaleStatus | SaleStatus[]
  // История конкретного клиента для его карточки.
  customerId?: string
}

function saleConditions(filter: SaleFilter): {
  where: string
  params: Array<string | number>
} {
  const placeholders = filter.warehouseIds.map(() => '?').join(', ')
  const conditions = [`d.from_warehouse_id IN (${placeholders})`]
  const params: Array<string | number> = [...filter.warehouseIds]
  const statuses = filter.status
    ? Array.isArray(filter.status)
      ? filter.status
      : [filter.status]
    : []
  if (statuses.length > 0) {
    conditions.push(`s.status IN (${statuses.map(() => '?').join(', ')})`)
    params.push(...statuses)
  }
  if (filter.customerId) {
    conditions.push('s.customer_id = ?')
    params.push(filter.customerId)
  }
  const query = filter.query?.trim() ?? ''
  if (query) {
    // text_matches сам приводит регистр и умеет искать по цифрам телефона.
    conditions.push(
      '(text_matches(s.customer_name, ?) OR text_matches(s.customer_phone, ?) OR text_matches(d.number, ?))',
    )
    params.push(query, query, query)
  }
  return { where: conditions.join(' AND '), params }
}

export function listSales(db: DatabaseSync, filter: SaleFilter): Sale[] {
  if (filter.warehouseIds.length === 0) return []
  const { where, params } = saleConditions(filter)
  // Журнал просит страницу, а выгрузка — до 5000. Верхняя граница всё
  // равно нужна: она защищает сервер от запроса с произвольным limit.
  const limit = Math.min(Math.max(filter.limit ?? 200, 1), 5000)
  const offset = Math.max(0, Math.trunc(filter.offset ?? 0))
  const rows = db
    .prepare(
      `${SALE_SELECT} WHERE ${where}
       ORDER BY d.date DESC, d.rowid DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Row[]
  return rows.map(mapSaleRow)
}

export function saleSummary(db: DatabaseSync, filter: SaleFilter): SaleListSummary {
  if (filter.warehouseIds.length === 0) {
    return {
      total: 0,
      paidCount: 0,
      paidTotal: 0,
      returnedTotal: 0,
      unpaidCount: 0,
      dueTotal: 0,
      prepaidTotal: 0,
    }
  }
  const { where, params } = saleConditions(filter)
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN s.status = 'paid' THEN 1 ELSE 0 END) AS paid_count,
              SUM(CASE WHEN s.status = 'paid'
                       THEN MAX(0, s.total - COALESCE(r.returned_total, 0)) ELSE 0 END) AS paid_total,
              SUM(COALESCE(r.returned_total, 0)) AS returned_total,
              SUM(CASE WHEN s.status IN ('new', 'preorder') THEN 1 ELSE 0 END) AS unpaid_count,
              SUM(CASE WHEN s.status IN ('new', 'preorder')
                       THEN MAX(0, s.total - s.paid_total) ELSE 0 END) AS due_total,
              SUM(s.prepaid_total) AS prepaid_total
       ${SALE_FROM}
       LEFT JOIN (
         SELECT sale_id, SUM(returned_total) AS returned_total
         FROM sale_returns GROUP BY sale_id
       ) r ON r.sale_id = s.id
       WHERE ${where}`,
    )
    .get(...params) as Row | undefined
  return {
    total: num(row?.total),
    paidCount: num(row?.paid_count),
    paidTotal: roundMoney(num(row?.paid_total)),
    returnedTotal: roundMoney(num(row?.returned_total)),
    unpaidCount: num(row?.unpaid_count),
    dueTotal: roundMoney(num(row?.due_total)),
    prepaidTotal: roundMoney(num(row?.prepaid_total)),
  }
}

export interface SaleListPage {
  items: Sale[]
  total: number
  summary: SaleListSummary
}

export function listSalesPage(db: DatabaseSync, filter: SaleFilter): SaleListPage {
  const summary = saleSummary(db, filter)
  return {
    items: listSales(db, filter),
    total: summary.total,
    summary,
  }
}

export function listPreorders(db: DatabaseSync, filter: Omit<SaleFilter, 'status'>): Sale[] {
  return listSales(db, { ...filter, status: 'preorder' })
}

interface DocumentLineRow {
  id: string
  product_id: string | null
  name: string
  unit: string
  qty: number
  price: number
  cost: number
}

function documentLines(db: DatabaseSync, documentId: string): DocumentLineRow[] {
  const rows = db
    .prepare('SELECT * FROM document_items WHERE document_id = ? ORDER BY rowid ASC')
    .all(documentId) as Row[]
  return rows.map((row) => ({
    id: str(row.id),
    product_id: row.product_id ? String(row.product_id) : null,
    name: str(row.name),
    unit: str(row.unit) || 'шт',
    qty: num(row.qty),
    price: num(row.price),
    cost: num(row.cost),
  }))
}

function warehouseForDocument(db: DatabaseSync, documentId: string): string {
  const row = db
    .prepare('SELECT from_warehouse_id AS warehouse_id FROM documents WHERE id = ?')
    .get(documentId) as Row | undefined
  return str(row?.warehouse_id)
}

// Товара не хватает к моменту выдачи: это только предупреждение, продажа
// разрешена, а остаток после списания станет отрицательным. Свободный остаток
// учитывает резерв других неоплаченных заказов, но не собственный резерв
// проверяемого заказа. Услуги склад не двигают, поэтому в список не попадают.
function saleShortages(db: DatabaseSync, sale: Sale): SaleShortage[] {
  const warehouseId = warehouseForDocument(db, sale.documentId)
  if (!warehouseId) return []
  const shortages: SaleShortage[] = []
  for (const line of documentLines(db, sale.documentId)) {
    if (!line.product_id) continue
    const product = getProduct(db, line.product_id)
    if (product?.kind === 'service') continue
    const reserved = reservedQty(db, warehouseId, line.product_id, sale.id)
    const available = stockQty(db, warehouseId, line.product_id) - reserved
    if (available < line.qty) {
      shortages.push({
        productId: line.product_id,
        name: line.name,
        need: line.qty,
        available,
        reserved,
        unit: line.unit,
      })
    }
  }
  return shortages
}


// Сумма возвращённых штук по каждому товару: по ней считается, сколько
// ещё можно вернуть и не превысить количество в заказе.
function returnedQtyByProduct(db: DatabaseSync, saleId: string): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT di.product_id AS product_id, COALESCE(SUM(di.qty), 0) AS qty
       FROM sale_returns r
       JOIN document_items di ON di.document_id = r.document_id
       WHERE r.sale_id = ? AND di.product_id IS NOT NULL
       GROUP BY di.product_id`,
    )
    .all(saleId) as Row[]
  return new Map(rows.map((row) => [str(row.product_id), num(row.qty)]))
}

function saleReturns(db: DatabaseSync, saleId: string): SaleReturn[] {
  const rows = db
    .prepare(
      `SELECT r.*, d.number AS document_number, d.date AS document_date,
              COALESCE(u.name, '') AS author_name
       FROM sale_returns r
       JOIN documents d ON d.id = r.document_id
       LEFT JOIN users u ON u.id = r.author_id
       WHERE r.sale_id = ?
       ORDER BY r.created_at ASC, r.rowid ASC`,
    )
    .all(saleId) as Row[]
  return rows.map((row) => {
    const items = documentLines(db, str(row.document_id)).map((item) => ({
      productId: item.product_id ?? '',
      name: item.name,
      unit: item.unit,
      qty: item.qty,
      price: item.price,
      sum: roundMoney(item.qty * item.price),
    }))
    const method: ReturnRefundMethod =
      row.refund_method === 'cash' || row.refund_method === 'card'
        ? row.refund_method
        : 'none'
    return {
      id: str(row.id),
      saleId: str(row.sale_id),
      documentId: str(row.document_id),
      number: str(row.document_number),
      date: str(row.document_date),
      returnedTotal: roundMoney(num(row.returned_total)),
      refundMethod: method,
      refundTotal: roundMoney(num(row.refund_total)),
      authorName: str(row.author_name) || '—',
      createdAt: str(row.created_at),
      items,
    }
  })
}

export function getSale(db: DatabaseSync, id: string): SaleDetail | null {
  const row = db.prepare(`${SALE_SELECT} WHERE s.id = ?`).get(id) as Row | undefined
  if (!row) return null
  const sale = mapSaleRow(row)
  const returned = returnedQtyByProduct(db, sale.id)
  const items: SaleItem[] = documentLines(db, sale.documentId).map((item) => {
    const returnedQty = returned.get(item.product_id ?? '') ?? 0
    return {
      productId: item.product_id ?? '',
      name: item.name,
      unit: item.unit,
      qty: item.qty,
      price: item.price,
      cost: item.cost,
      sum: roundMoney(item.qty * item.price),
      returnedQty,
      returnableQty: Math.max(0, item.qty - returnedQty),
    }
  })
  const paymentRows = db
    .prepare(
      `SELECT p.*, COALESCE(u.name, '') AS author_name
       FROM sale_payments p
       LEFT JOIN users u ON u.id = p.author_id
       WHERE p.sale_id = ? ORDER BY p.created_at ASC, p.rowid ASC`,
    )
    .all(sale.id) as Row[]
  return {
    ...sale,
    items,
    payments: paymentRows.map(mapPaymentRow),
    returns: saleReturns(db, sale.id),
    shortages: sale.status === 'new' || sale.status === 'preorder' ? saleShortages(db, sale) : [],
    fiscal: listSaleReceipts(db, sale.id),
  }
}

// Карточка клиента с историей заказов по доступным точкам. Клиент живёт
// глобально, а продажи — на точках, поэтому список заказов ограничен теми
// складами, которые пользователь вправе видеть.
export function getCustomerDetail(
  db: DatabaseSync,
  id: string,
  warehouseIds: string[],
): CustomerDetail | null {
  const customer = getCustomer(db, id)
  if (!customer) return null
  const sales = listSales(db, { warehouseIds, customerId: customer.id, limit: 500 })
  return {
    ...customer,
    sales,
    ordersCount: sales.length,
    paidTotal: roundMoney(sales.reduce((sum, sale) => sum + sale.netTotal, 0)),
    lastOrderAt: sales[0]?.date ?? null,
  }
}

// Сводка покупок клиента для модального окна «Купленные товары». Учитываются
// только проведённые заказы по доступным пользователю точкам. Возвраты
// вычитаются из количества: в сводке остаётся то, что клиент действительно
// оставил себе. Один заказ даёт одну строку на товар — по ней в интерфейсе
// открывается карточка заказа.
export function getCustomerPurchases(
  db: DatabaseSync,
  customerId: string,
  warehouseIds: string[],
): CustomerPurchase[] {
  if (warehouseIds.length === 0) return []
  const placeholders = warehouseIds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT s.id AS sale_id, d.number AS sale_number, d.date AS sale_date,
              di.product_id, di.name, di.unit, SUM(di.qty) AS qty,
              COALESCE(returned.qty, 0) AS returned_qty
       FROM sales s
       JOIN documents d ON d.id = s.document_id
       JOIN document_items di ON di.document_id = d.id
       LEFT JOIN (
         SELECT r.sale_id, rdi.product_id, SUM(rdi.qty) AS qty
         FROM sale_returns r
         JOIN document_items rdi ON rdi.document_id = r.document_id
         WHERE rdi.product_id IS NOT NULL
         GROUP BY r.sale_id, rdi.product_id
       ) returned ON returned.sale_id = s.id AND returned.product_id = di.product_id
       WHERE s.customer_id = ? AND s.status = 'paid'
         AND d.from_warehouse_id IN (${placeholders})
         AND di.product_id IS NOT NULL
       GROUP BY s.id, d.number, d.date, d.created_at, di.product_id, di.name, di.unit, returned.qty
       ORDER BY d.date DESC, d.created_at DESC, di.name ASC`,
    )
    .all(customerId, ...warehouseIds) as Row[]

  const products = new Map<string, CustomerPurchase>()
  for (const row of rows) {
    const qty = num(row.qty) - num(row.returned_qty)
    if (qty <= 0) continue
    const productId = str(row.product_id)
    let product = products.get(productId)
    if (!product) {
      product = {
        productId,
        name: str(row.name),
        unit: str(row.unit) || 'шт',
        qty: 0,
        orders: [],
      }
      products.set(productId, product)
    }
    product.qty += qty
    product.orders.push({
      saleId: str(row.sale_id),
      saleNumber: str(row.sale_number),
      date: str(row.sale_date),
      qty,
    })
  }

  return Array.from(products.values()).sort((a, b) => a.name.localeCompare(b.name, 'ru'))
}


interface DiscountResult {
  percent: number
  amount: number
  total: number
  promoCode: string
}

// Скидка заказа: вручную 1–10%, фиксированная сумма или промокод.
// Одновременно принимаем только один вид скидки — иначе непонятно, какая
// скидка главнее. Фиксированная сумма не может превышать сумму позиций.
export function resolveOrderDiscount(
  db: DatabaseSync,
  subtotal: number,
  discountPercentInput: unknown,
  promoCodeInput: unknown,
  discountAmountInput: unknown = undefined,
): DiscountResult {
  const promoText = optionalString(promoCodeInput, 32)
  const manualRaw = discountPercentInput
  const manual =
    manualRaw === undefined || manualRaw === null || manualRaw === ''
      ? 0
      : Number(manualRaw)
  if (!Number.isInteger(manual) || manual < 0 || manual > 10) {
    throw badRequest('Скидка должна быть целым числом от 1 до 10%')
  }

  const amountRaw = discountAmountInput
  const amount =
    amountRaw === undefined || amountRaw === null || amountRaw === ''
      ? 0
      : Number(amountRaw)
  if (!Number.isFinite(amount) || amount < 0) {
    throw badRequest('Скидка суммой должна быть положительным числом')
  }
  const fixed = roundMoney(amount)
  if (fixed > subtotal + 0.005) {
    throw badRequest('Скидка суммой не может быть больше суммы заказа')
  }

  let percent = manual
  let promoCode = ''
  if (promoText) {
    const promo = findPromoCode(db, promoText, true)
    if (!promo) throw badRequest(`Промокод «${promoText.toUpperCase()}» не найден или отключён`)
    percent = promo.percent
    promoCode = promo.code
  }

  const selected = [manual > 0, fixed > 0, promoCode !== ''].filter(Boolean).length
  if (selected > 1) {
    throw badRequest('Выберите одну скидку: промокод, процент или сумму')
  }
  if (fixed > 0) {
    return { percent: 0, amount: fixed, total: fixed, promoCode: '' }
  }
  const total = roundMoney(subtotal * percent / 100)
  return { percent, amount: 0, total, promoCode }
}

interface PreparedSaleItem {
  product: Product
  qty: number
  price: number
  cost: number
}

// Проверка позиций до записи: понятная ошибка и никаких полупустых заказов.
function prepareSaleItems(db: DatabaseSync, items: SaleItemInput[]): PreparedSaleItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw badRequest('Добавьте хотя бы один товар')
  }
  const merged = new Map<string, PreparedSaleItem>()
  for (const item of items) {
    if (!item || typeof item.productId !== 'string' || !item.productId) {
      throw badRequest('В заказе есть строка без товара')
    }
    const product = getProduct(db, item.productId)
    if (!product) throw badRequest('Товар не найден — обновите список и попробуйте снова')
    if (product.archived) throw badRequest(`Товар «${product.name}» в архиве`)
    if (merged.has(product.id)) throw badRequest(`Товар «${product.name}» указан дважды`)
    const qty = requirePositiveInt(item.qty, `Количество «${product.name}»`)
    const price =
      item.price === undefined || item.price === null
        ? product.price
        : requireMoney(item.price, `Цена «${product.name}»`)
    // Себестоимость фиксируем на момент продажи: позже закупочную цену
    // можно изменить, а прибыль прошлых чеков пересчитываться не должна.
    merged.set(product.id, { product, qty, price, cost: product.cost })
  }
  return Array.from(merged.values())
}

export function createOrder(db: DatabaseSync, input: CreateOrderInput): SaleDetail {
  const point = getPoint(db, input.pointId)
  if (!point) throw notFound('Торговая точка не найдена')
  if (!point.active) throw badRequest('Точка в архиве: заказы по ней недоступны')
  // Заказ всегда создаётся в смене автора и на её точке: так заказ, оплата и
  // складское движение остаются в одном кассовом дне.
  requireOpenShift(db, point.id, input.authorId)

  const prepared = prepareSaleItems(db, input.items)
  const comment = optionalString(input.comment, 500)
  const warehouseId = point.warehouseId
  const subtotal = roundMoney(prepared.reduce((sum, line) => sum + line.qty * line.price, 0))
  const costTotal = roundMoney(prepared.reduce((sum, line) => sum + line.qty * line.cost, 0))

  return transaction(db, () => {
    const customer = resolveSaleCustomer(db, input.customer)
    const discount = resolveOrderDiscount(
      db,
      subtotal,
      input.discountPercent,
      input.promoCode,
      input.discountAmount,
    )
    const total = roundMoney(subtotal - discount.total)
    const createdAt = nowIso()
    const seqRow = db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM documents WHERE type = ?')
      .get('sale') as { next: number }
    const seq = Number(seqRow.next)
    const number = formatDocumentNumber('sale', seq)
    const documentId = uid()
    const saleId = uid()
    const initialStatus: SaleStatus = input.preorder === true ? 'preorder' : 'new'

    db.prepare(
      `INSERT INTO documents
         (id, type, seq, number, date, comment, from_warehouse_id, to_warehouse_id, total, items_count, author_id, created_at)
       VALUES (?, 'sale', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    ).run(
      documentId,
      seq,
      number,
      createdAt,
      comment,
      warehouseId,
      total,
      prepared.length,
      input.authorId,
      createdAt,
    )

    // Позиции фиксируют цену и себестоимость сразу, но остаток пока не
    // меняют: движения появятся в момент оплаты/выдачи.
    for (const line of prepared) {
      db.prepare(
        `INSERT INTO document_items
           (id, document_id, product_id, name, unit, qty, price, cost, delta, stock_before, stock_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0)`,
      ).run(
        uid(),
        documentId,
        line.product.id,
        line.product.name,
        line.product.unit,
        line.qty,
        line.price,
        line.cost,
      )
    }

    db.prepare(
      `INSERT INTO sales
         (id, document_id, customer_id, customer_name, customer_phone,
          subtotal, discount_percent, discount_amount, discount_total, promo_code, total,
          paid_total, paid_cash, paid_card, prepaid_total, status, paid_at,
          cost_total, comment, author_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, NULL, ?, ?, ?, ?)`,
    ).run(
      saleId,
      documentId,
      customer ? customer.id : null,
      // Имя и телефон храним как снимок на момент продажи: карточку клиента
      // можно потом переименовать, а чек должен остаться прежним.
      customer ? customer.name : '',
      customer ? customer.phone : '',
      subtotal,
      discount.percent,
      discount.amount,
      discount.total,
      discount.promoCode,
      total,
      initialStatus,
      costTotal,
      comment,
      input.authorId,
      createdAt,
    )

    const created = getSale(db, saleId)
    if (!created) throw notFound('Заказ создан, но не найден — обновите страницу')
    return created
  })
}

// Правка непроведённого заказа. Меняются только состав, покупатель, скидка и
// комментарий: оплаты и склад остаются как есть. Документ и заказ обновляются
// в одной транзакции, поэтому при ошибке не останется полупустого состава.
//
// Статус paid означает, что товар уже списан и мог быть возвращён, поэтому
// такой заказ не редактируется. Для new/preorder дополнительно проверяем
// отсутствие движений и возвратов: так правка не разойдётся с историей склада.
export function updateOrder(db: DatabaseSync, input: UpdateOrderInput): SaleDetail {
  return transaction(db, () => {
    const sale = getSale(db, input.saleId)
    if (!sale) throw notFound('Заказ не найден')
    if (sale.status === 'paid') throw badRequest('Проведённый заказ нельзя редактировать')
    if (sale.status === 'cancelled') throw badRequest('Отменённый заказ нельзя редактировать')
    if (sale.status !== 'new' && sale.status !== 'preorder') {
      throw badRequest('Заказ в этом статусе нельзя редактировать')
    }
    if (!sale.pointId) throw badRequest('У заказа нет торговой точки — правка недоступна')
    requireOpenShift(db, sale.pointId, input.authorId)

    const moves = db
      .prepare('SELECT COUNT(*) AS count FROM stock_moves WHERE document_id = ?')
      .get(sale.documentId) as Row
    if (num(moves.count) > 0) {
      throw badRequest('По заказу уже есть движения склада — редактирование недоступно')
    }
    const returns = db
      .prepare('SELECT COUNT(*) AS count FROM sale_returns WHERE sale_id = ?')
      .get(sale.id) as Row
    if (num(returns.count) > 0) {
      throw badRequest('По заказу уже есть возвраты — редактирование недоступно')
    }

    const prepared = prepareSaleItems(db, input.items)
    const comment = optionalString(input.comment, 500)
    const subtotal = roundMoney(prepared.reduce((sum, line) => sum + line.qty * line.price, 0))
    const costTotal = roundMoney(prepared.reduce((sum, line) => sum + line.qty * line.cost, 0))

    const customer = resolveSaleCustomer(db, input.customer)
    const discount = resolveOrderDiscount(
      db,
      subtotal,
      input.discountPercent,
      input.promoCode,
      input.discountAmount,
    )
    const total = roundMoney(subtotal - discount.total)
    // Уменьшать итог ниже уже принятых денег нельзя: сервер не умеет
    // возвращать переплату из непроведённого заказа. Сначала увеличивают
    // состав/скидку, а лишнюю предоплату возвращают отдельной операцией.
    if (total + 0.005 < sale.paidTotal) {
      throw badRequest(
        `Итог заказа не может быть меньше уже принятых оплат (${sale.paidTotal.toFixed(2)} ₽)`,
      )
    }

    db.prepare(
      'UPDATE documents SET comment = ?, total = ?, items_count = ? WHERE id = ?',
    ).run(comment, total, prepared.length, sale.documentId)

    // У непроведённого заказа delta/stock_* ещё нулевые. Старые строки
    // заменяем целиком, чтобы порядок и состав совпадали с новым расчётом.
    db.prepare('DELETE FROM document_items WHERE document_id = ?').run(sale.documentId)
    for (const line of prepared) {
      db.prepare(
        `INSERT INTO document_items
           (id, document_id, product_id, name, unit, qty, price, cost, delta, stock_before, stock_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0)`,
      ).run(
        uid(),
        sale.documentId,
        line.product.id,
        line.product.name,
        line.product.unit,
        line.qty,
        line.price,
        line.cost,
      )
    }

    db.prepare(
      `UPDATE sales
       SET customer_id = ?, customer_name = ?, customer_phone = ?,
           subtotal = ?, discount_percent = ?, discount_amount = ?, discount_total = ?,
           promo_code = ?, total = ?, cost_total = ?, comment = ?
       WHERE id = ?`,
    ).run(
      customer ? customer.id : null,
      customer ? customer.name : '',
      customer ? customer.phone : '',
      subtotal,
      discount.percent,
      discount.amount,
      discount.total,
      discount.promoCode,
      total,
      costTotal,
      comment,
      sale.id,
    )

    const updated = getSale(db, sale.id)
    if (!updated) throw notFound('Заказ не найден после изменения')
    return updated
  })
}

export interface DeleteSalePaymentInput {
  saleId: string
  paymentId: string
  authorId: string
}

// Удаление ошибочно принятой оплаты до проведения заказа. Суммы заказа
// пересчитываются по оставшимся строкам, а не вычитанием: так округление и
// смешанная оплата наличными/картой всегда сходятся. Деньги, принятые в
// закрытую смену, тоже можно исправить — кассовые итоги пересчитаются по
// первичным платежам.
export function deletePayment(db: DatabaseSync, input: DeleteSalePaymentInput): SaleDetail {
  return transaction(db, () => {
    const sale = getSale(db, input.saleId)
    if (!sale) throw notFound('Заказ не найден')
    if (sale.status === 'paid') throw badRequest('Проведённый заказ нельзя изменять')
    if (sale.status === 'cancelled') throw badRequest('Отменённый заказ нельзя изменять')
    if (sale.status !== 'new' && sale.status !== 'preorder') {
      throw badRequest('Заказ в этом статусе нельзя изменять')
    }
    if (!sale.pointId) throw badRequest('У заказа нет торговой точки — удаление оплаты недоступно')
    requireOpenShift(db, sale.pointId, input.authorId)

    const moves = db
      .prepare('SELECT COUNT(*) AS count FROM stock_moves WHERE document_id = ?')
      .get(sale.documentId) as Row
    if (num(moves.count) > 0) {
      throw badRequest('По заказу уже есть движения склада — удаление оплаты недоступно')
    }
    const returns = db
      .prepare('SELECT COUNT(*) AS count FROM sale_returns WHERE sale_id = ?')
      .get(sale.id) as Row
    if (num(returns.count) > 0) {
      throw badRequest('По заказу уже есть возвраты — удаление оплаты недоступно')
    }

    const payment = db
      .prepare('SELECT id FROM sale_payments WHERE id = ? AND sale_id = ?')
      .get(input.paymentId, sale.id) as Row | undefined
    if (!payment) throw notFound('Оплата не найдена — возможно, её уже удалили')

    db.prepare('DELETE FROM sale_payments WHERE id = ? AND sale_id = ?').run(
      input.paymentId,
      sale.id,
    )

    const totals = db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS paid_total,
                COALESCE(SUM(CASE WHEN method = 'cash' THEN amount ELSE 0 END), 0) AS paid_cash,
                COALESCE(SUM(CASE WHEN method = 'card' THEN amount ELSE 0 END), 0) AS paid_card,
                COALESCE(SUM(CASE WHEN kind = 'prepayment' THEN amount ELSE 0 END), 0) AS prepaid_total
         FROM sale_payments WHERE sale_id = ?`,
      )
      .get(sale.id) as Row
    db.prepare(
      `UPDATE sales
       SET paid_total = ?, paid_cash = ?, paid_card = ?, prepaid_total = ?
       WHERE id = ?`,
    ).run(
      roundMoney(num(totals.paid_total)),
      roundMoney(num(totals.paid_cash)),
      roundMoney(num(totals.paid_card)),
      roundMoney(num(totals.prepaid_total)),
      sale.id,
    )

    const updated = getSale(db, sale.id)
    if (!updated) throw notFound('Заказ не найден после удаления оплаты')
    return updated
  })
}

export interface DeleteOrderInput {
  saleId: string
  authorId: string
}

// Удаление непроведённого заказа. Склад по таким заказам ещё не двигался,
// поэтому удаление не меняет остатки. Заказ с принятыми оплатами удалить
// нельзя: сначала нужно удалить сами оплаты, иначе кассовые итоги смены
// изменятся незаметно. Заказ и его документ удаляются в одной транзакции;
// позиции и связи оплат уходят каскадом.
export function deleteOrder(db: DatabaseSync, input: DeleteOrderInput): void {
  transaction(db, () => {
    const sale = getSale(db, input.saleId)
    if (!sale) throw notFound('Заказ не найден')
    if (sale.status === 'paid') throw badRequest('Проведённый заказ нельзя удалить')
    if (sale.status === 'cancelled') throw badRequest('Отменённый заказ нельзя удалить')
    if (sale.status !== 'new' && sale.status !== 'preorder') {
      throw badRequest('Заказ в этом статусе нельзя удалить')
    }
    if (!sale.pointId) throw badRequest('У заказа нет торговой точки — удаление недоступно')
    requireOpenShift(db, sale.pointId, input.authorId)

    const moves = db
      .prepare('SELECT COUNT(*) AS count FROM stock_moves WHERE document_id = ?')
      .get(sale.documentId) as Row
    if (num(moves.count) > 0) {
      throw badRequest('По заказу уже есть движения склада — удаление недоступно')
    }
    const returns = db
      .prepare('SELECT COUNT(*) AS count FROM sale_returns WHERE sale_id = ?')
      .get(sale.id) as Row
    if (num(returns.count) > 0) {
      throw badRequest('По заказу уже есть возвраты — удаление недоступно')
    }
    const payments = db
      .prepare('SELECT COUNT(*) AS count FROM sale_payments WHERE sale_id = ?')
      .get(sale.id) as Row
    if (num(payments.count) > 0 || sale.paidTotal > 0) {
      throw badRequest(
        'По заказу уже приняты оплаты. Сначала удалите их — иначе пострадают кассовые итоги смены',
      )
    }

    // Сначала заказ: каскадом уходят платежи и возвраты (если появятся в
    // старых данных). Затем документ — его позиции и возможные движения.
    db.prepare('DELETE FROM sales WHERE id = ?').run(sale.id)
    db.prepare('DELETE FROM documents WHERE id = ?').run(sale.documentId)
  })
}

function applyFulfillment(db: DatabaseSync, sale: Sale): void {
  const warehouseId = warehouseForDocument(db, sale.documentId)
  if (!warehouseId) throw badRequest('У заказа нет склада — проверьте торговую точку')
  const createdAt = nowIso()
  for (const line of documentLines(db, sale.documentId)) {
    if (!line.product_id) continue
    const product = getProduct(db, line.product_id)
    if (!product) throw badRequest(`Товар «${line.name}» удалён — заказ нельзя выдать`)
    const isService = product.kind === 'service'
    const before = isService ? 0 : stockQty(db, warehouseId, line.product_id)
    const delta = isService ? 0 : -line.qty
    const after = before + delta
    db.prepare(
      'UPDATE document_items SET delta = ?, stock_before = ?, stock_after = ? WHERE id = ?',
    ).run(delta, before, after, line.id)
    if (delta !== 0) {
      const qtyAfter = applyStock(db, warehouseId, line.product_id, delta)
      writeMove(db, sale.documentId, warehouseId, line.product_id, delta, qtyAfter, createdAt)
    }
  }
  db.prepare("UPDATE sales SET status = 'paid', paid_at = ? WHERE id = ?").run(createdAt, sale.id)
  // Фискальный чек — после списания и фиксации оплаты. Если у точки нет
  // активной ККТ, функция просто ничего не делает; ошибка печати не отменяет
  // продажу и остаётся в журнале чеков для повтора.
  queueSaleReceipt(db, sale.id)
}

export interface SalePaymentInput {
  method: unknown
  amount: unknown
}

export interface PayOrderInput {
  saleId: string
  authorId: string
  payments: SalePaymentInput[]
  // true — оплатить и сразу выдать (можно даже при нехватке товара),
  // false — сохранить платёж как предоплату, даже если он закрывает сумму.
  fulfill?: boolean
}

interface PreparedPayment {
  method: PaymentMethod
  amount: number
}

function preparePayments(rows: SalePaymentInput[]): PreparedPayment[] {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw badRequest('Укажите сумму оплаты')
  }
  return rows.map((row) => {
    if (!row || typeof row !== 'object') {
      throw badRequest('Платёж указан неверно')
    }
    if (row.method !== 'cash' && row.method !== 'card') {
      throw badRequest('Способ оплаты: наличные или карта')
    }
    const amount = requireMoney(row.amount, 'Сумма оплаты')
    if (amount <= 0) throw badRequest('Сумма оплаты должна быть больше нуля')
    return { method: row.method, amount }
  })
}



// Оплата заказа. Принимаем и частичную сумму: до полной оплаты каждый
// платёж считается предоплатой и сохраняется сразу, поэтому уход с экрана
// не теряет деньги. Проведение заказа — отдельное действие (fulfillOrder):
// именно поэтому чек не открывается сам, а появляется кнопкой.
export function payOrder(db: DatabaseSync, input: PayOrderInput): SaleDetail {
  const result = transaction(db, () => {
    const sale = getSale(db, input.saleId)
    if (!sale) throw notFound('Заказ не найден')
    if (sale.status === 'paid') throw badRequest('Заказ уже проведён')
    if (sale.status === 'cancelled') throw badRequest('Заказ отменён')
    if (sale.due <= 0) {
      throw badRequest('Заказ уже полностью оплачен — проведите его')
    }

    // Смена обязательна: иначе платёж не попадёт в кассовый отчёт. Переданный
    // автор не даёт принять деньги по заказу другой точки.
    const shift = requireOpenShift(db, sale.pointId, input.authorId)

    const payments = preparePayments(input.payments)
    const sum = roundMoney(payments.reduce((total, payment) => total + payment.amount, 0))
    const remaining = sale.due
    if (sum > remaining + 0.005) {
      throw badRequest(`Сумма оплаты больше остатка: осталось ${remaining.toFixed(2)} ₽`)
    }

    const covers = sum >= remaining - 0.005
    // Проведение возможно только по полной оплате и только по явной команде.
    if (input.fulfill === true && !covers) {
      throw badRequest('Для проведения оплатите заказ полностью')
    }
    const final = input.fulfill === true && covers
    const kind: PaymentKind = final ? 'payment' : 'prepayment'
    const createdAt = nowIso()
    const cash = roundMoney(
      payments
        .filter((payment) => payment.method === 'cash')
        .reduce((total, payment) => total + payment.amount, 0),
    )
    const card = roundMoney(
      payments
        .filter((payment) => payment.method === 'card')
        .reduce((total, payment) => total + payment.amount, 0),
    )
    for (const payment of payments) {
      db.prepare(
        `INSERT INTO sale_payments (id, sale_id, method, kind, amount, shift_id, author_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        uid(),
        sale.id,
        payment.method,
        kind,
        payment.amount,
        shift.id,
        input.authorId,
        createdAt,
      )
    }

    db.prepare(
      `UPDATE sales
       SET paid_total = ROUND(paid_total + ?, 2),
           paid_cash = ROUND(paid_cash + ?, 2),
           paid_card = ROUND(paid_card + ?, 2),
           prepaid_total = ROUND(prepaid_total + ?, 2)
       WHERE id = ?`,
    ).run(sum, cash, card, kind === 'prepayment' ? sum : 0, sale.id)

    if (final) applyFulfillment(db, { ...sale, paidTotal: sale.paidTotal + sum })
    const updated = getSale(db, sale.id)
    if (!updated) throw notFound('Заказ не найден после оплаты')
    return updated
  })
  // Чек поставлен в очередь внутри транзакции (атомарно с продажей), а
  // печатается после коммита: сетевой провайдер не должен держать транзакцию.
  drainFiscalQueue(db)
  return getSale(db, input.saleId) ?? result
}

// Выдача без нового платежа: заказ оплачен полностью (например, предоплатой)
// либо бесплатный. Товар списывается один раз. Автор передаётся из API, чтобы
// нельзя было провести заказ чужой точки при открытой смене.
export function fulfillOrder(db: DatabaseSync, saleId: string, authorId?: string): SaleDetail {
  const result = transaction(db, () => {
    const sale = getSale(db, saleId)
    if (!sale) throw notFound('Заказ не найден')
    if (sale.status === 'paid') throw badRequest('Заказ уже проведён')
    if (sale.status === 'cancelled') throw badRequest('Заказ отменён')
    if (sale.due > 0) {
      throw badRequest(`Сначала оплатите заказ: осталось ${sale.due.toFixed(2)} ₽`)
    }
    requireOpenShift(db, sale.pointId, authorId)
    applyFulfillment(db, sale)
    const updated = getSale(db, saleId)
    if (!updated) throw notFound('Заказ не найден после выдачи')
    return updated
  })
  drainFiscalQueue(db)
  return getSale(db, saleId) ?? result
}


// Перевод уже созданного заказа в предзаказ. Меняется только состояние:
// принятые предоплаты остаются на месте, склад не двигается. Проведённый
// заказ перевести нельзя — товар уже списан; отменённый тоже.
export function convertSaleToPreorder(
  db: DatabaseSync,
  saleId: string,
  authorId: string,
): SaleDetail {
  return transaction(db, () => {
    const sale = getSale(db, saleId)
    if (!sale) throw notFound('Заказ не найден')
    if (sale.status === 'preorder') throw badRequest('Заказ уже переведён в предзаказ')
    if (sale.status !== 'new') {
      throw badRequest('В предзаказ можно перевести только непроведённый заказ')
    }
    // Перевод не денежная операция, но карточка заказа изменяется только в
    // рабочей смене точки: так же защищены оплата и проведение.
    requireOpenShift(db, sale.pointId, authorId)
    db.prepare("UPDATE sales SET status = 'preorder' WHERE id = ?").run(sale.id)
    const updated = getSale(db, sale.id)
    if (!updated) throw notFound('Заказ не найден после перевода в предзаказ')
    return updated
  })
}

export interface SaleReturnInput {
  saleId: string
  authorId: string
  items: Array<{ productId: unknown; qty: unknown }>
  refundMethod: unknown
  comment?: unknown
}

function refundMethod(value: unknown): ReturnRefundMethod {
  if (value === 'cash' || value === 'card' || value === 'none') return value
  throw badRequest('Выберите возврат средств: наличные, карта или без возврата')
}

// Возврат по оплаченному заказу. Позиции возвращаются на склад отдельным
// документом, в истории движения остаётся комментарий «Возврат по заказу №…».
// Деньги возвращаются только при выбранном способе; сумма не может превысить
// фактически оплаченное по заказу.
export function returnSale(db: DatabaseSync, input: SaleReturnInput): SaleDetail {
  const result = transaction(db, () => {
    const sale = getSale(db, input.saleId)
    if (!sale) throw notFound('Заказ не найден')
    if (sale.status !== 'paid') throw badRequest('Возврат возможен только по проведённому заказу')
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw badRequest('Выберите хотя бы одну позицию для возврата')
    }
    const shift = requireOpenShift(db, sale.pointId, input.authorId)
    const warehouseId = warehouseForDocument(db, sale.documentId)
    if (!warehouseId) throw badRequest('У заказа нет склада — возврат невозможен')

    const sold = new Map<string, DocumentLineRow>()
    for (const line of documentLines(db, sale.documentId)) {
      if (line.product_id) sold.set(line.product_id, line)
    }
    const alreadyReturned = returnedQtyByProduct(db, sale.id)
    const requested = new Map<string, number>()
    for (const row of input.items) {
      if (!row || typeof row.productId !== 'string' || !row.productId) {
        throw badRequest('В возврате есть строка без товара')
      }
      const line = sold.get(row.productId)
      if (!line) throw badRequest('Такой позиции нет в заказе')
      if (requested.has(row.productId)) throw badRequest(`Позиция «${line.name}» указана дважды`)
      const qty = requirePositiveInt(row.qty, `Количество «${line.name}»`)
      const left = Math.max(0, line.qty - (alreadyReturned.get(row.productId) ?? 0))
      if (qty > left) {
        throw badRequest(`По позиции «${line.name}» можно вернуть не больше ${left}`)
      }
      requested.set(row.productId, qty)
    }

    const method = refundMethod(input.refundMethod)
    const ratio = sale.subtotal > 0 ? sale.total / sale.subtotal : 1
    const prepared = Array.from(requested.entries()).map(([productId, qty]) => {
      const line = sold.get(productId) as DocumentLineRow
      const price = roundMoney(line.price * ratio)
      return {
        line,
        qty,
        price,
        sum: roundMoney(price * qty),
        cost: line.cost,
      }
    })
    const returnedTotal = roundMoney(prepared.reduce((sum, item) => sum + item.sum, 0))
    const existingRefund = roundMoney(
      num(
        (
          db
            .prepare('SELECT COALESCE(SUM(refund_total), 0) AS total FROM sale_returns WHERE sale_id = ?')
            .get(sale.id) as Row | undefined
        )?.total,
      ),
    )
    const refundLimit = Math.max(0, roundMoney(sale.paidTotal - existingRefund))
    const refundTotal =
      method === 'none' ? 0 : Math.min(returnedTotal, refundLimit)

    const createdAt = nowIso()
    const seqRow = db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM documents WHERE type = ?')
      .get('return') as { next: number }
    const seq = Number(seqRow.next)
    const number = formatDocumentNumber('return', seq)
    const documentId = uid()
    const comment = `Возврат по заказу № ${sale.number}${
      optionalString(input.comment, 300) ? ` · ${optionalString(input.comment, 300)}` : ''
    }`
    db.prepare(
      `INSERT INTO documents
         (id, type, seq, number, date, comment, from_warehouse_id, to_warehouse_id,
          total, items_count, author_id, created_at)
       VALUES (?, 'return', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    ).run(
      documentId,
      seq,
      number,
      createdAt,
      comment,
      warehouseId,
      returnedTotal,
      prepared.length,
      input.authorId,
      createdAt,
    )

    for (const item of prepared) {
      const product = getProduct(db, item.line.product_id ?? '')
      const before = product?.kind === 'service' ? 0 : stockQty(db, warehouseId, item.line.product_id ?? '')
      const delta = product?.kind === 'service' ? 0 : item.qty
      const after = before + delta
      db.prepare(
        `INSERT INTO document_items
           (id, document_id, product_id, name, unit, qty, price, cost, delta, stock_before, stock_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        uid(),
        documentId,
        item.line.product_id,
        item.line.name,
        item.line.unit,
        item.qty,
        item.price,
        item.cost,
        delta,
        before,
        after,
      )
      if (delta !== 0 && item.line.product_id) {
        const qtyAfter = applyStock(db, warehouseId, item.line.product_id, delta)
        writeMove(db, documentId, warehouseId, item.line.product_id, delta, qtyAfter, createdAt)
      }
    }

    const returnId = uid()
    db.prepare(
      `INSERT INTO sale_returns
         (id, sale_id, document_id, shift_id, refund_method, returned_total, refund_total,
          comment, author_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      returnId,
      sale.id,
      documentId,
      shift.id,
      method,
      returnedTotal,
      refundTotal,
      optionalString(input.comment, 300),
      input.authorId,
      createdAt,
    )

    return { saleId: sale.id, returnId }
  })

  // Чек возврата печатается после коммита: как и чек продажи, он не должен
  // отменять возврат и не должен держать транзакцию, пока отвечает ККТ.
  queueRefundReceipt(db, result.returnId)
  drainFiscalQueue(db)
  const updated = getSale(db, result.saleId)
  if (!updated) throw notFound('Возврат оформлен, но заказ не найден — обновите страницу')
  return updated
}


// Итоги дня: сколько чеков проведено сегодня и на какую сумму. Неоплаченные
// заказы и предзаказы в выручку не попадают, возвращённые позиции вычитаются.
export function salesToday(
  db: DatabaseSync,
  warehouseId: string,
): { count: number; total: number } {
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(
                s.total - COALESCE((SELECT SUM(r.returned_total) FROM sale_returns r WHERE r.sale_id = s.id), 0)
              ), 0) AS total
       FROM sales s
       JOIN documents d ON d.id = s.document_id
       WHERE d.from_warehouse_id = ? AND s.status = 'paid' AND s.paid_at >= ?`,
    )
    .get(warehouseId, start.toISOString()) as Row | undefined
  return { count: num(row?.count), total: roundMoney(num(row?.total)) }
}
