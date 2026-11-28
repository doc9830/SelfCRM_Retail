import type { DatabaseSync } from 'node:sqlite'
import type {
  CashJournal,
  CashJournalEntry,
  CashJournalKind,
  CashJournalSummary,
  PeriodReport,
  PeriodReportDay,
  PeriodReportPoint,
  PeriodReportProduct,
  PeriodReportTotals,
} from '../shared/types.js'

// Отчёты за период и журнал кассы. Оба читают только первичные записи:
// платежи, возвраты, кассовые операции и смены. Никаких сохранённых итогов,
// поэтому цифры за прошлые дни не меняются задним числом.

type Row = Record<string, unknown>

const str = (value: unknown): string => (value === null || value === undefined ? '' : String(value))
const num = (value: unknown): number => {
  const result = Number(value)
  return Number.isFinite(result) ? result : 0
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

// Дата приходит из формы или URL. Невалидное значение заменяется на
// сегодняшнее, чтобы отчёт не падал из-за опечатки в адресе.
export function normalizeReportDate(value: unknown, fallback = new Date()): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (DATE_RE.test(text)) {
    const parsed = new Date(`${text}T00:00:00`)
    if (!Number.isNaN(parsed.getTime())) return text
  }
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${fallback.getFullYear()}-${pad(fallback.getMonth() + 1)}-${pad(fallback.getDate())}`
}

export function localDateKey(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// Границы периода в ISO: начало первого дня и начало дня после последнего.
// Сервер и база работают в одной локальной зоне, поэтому «день» в отчёте
// совпадает с днём в интерфейсе.
export function reportRange(from: string, to: string): { fromIso: string; toIso: string } {
  const start = new Date(`${from}T00:00:00`)
  const end = new Date(`${to}T00:00:00`)
  end.setDate(end.getDate() + 1)
  return { fromIso: start.toISOString(), toIso: end.toISOString() }
}

function dateRangeDays(from: string, to: string): string[] {
  const days: string[] = []
  const cursor = new Date(`${from}T00:00:00`)
  const end = new Date(`${to}T00:00:00`)
  while (cursor <= end) {
    days.push(localDateKey(cursor.toISOString()))
    cursor.setDate(cursor.getDate() + 1)
    // Защита от случайного периода длиной в годы: отчёт не должен
    // превращаться в бесконечный цикл из-за опечатки.
    if (days.length > 366) break
  }
  return days
}

function pointNames(db: DatabaseSync, pointIds: string[]): Map<string, string> {
  if (pointIds.length === 0) return new Map()
  const placeholders = pointIds.map(() => '?').join(', ')
  const rows = db
    .prepare(`SELECT id, name FROM points WHERE id IN (${placeholders})`)
    .all(...pointIds) as Row[]
  return new Map(rows.map((row) => [str(row.id), str(row.name)]))
}

interface SaleRow {
  id: string
  pointId: string
  cost: number
  discount: number
  paidAt: string
}

interface PaymentRow {
  saleId: string
  pointId: string
  method: string
  amount: number
  createdAt: string
}

interface ReturnRow {
  saleId: string
  pointId: string
  method: string
  refundTotal: number
  returnedTotal: number
  cost: number
  createdAt: string
}

interface OperationRow {
  pointId: string
  type: string
  amount: number
  createdAt: string
}

interface ShiftRow {
  pointId: string
  discrepancyCash: number
  discrepancyCard: number
}

export interface PeriodReportInput {
  pointIds: string[]
  from: string
  to: string
}

function emptyTotals(): PeriodReportTotals {
  return {
    salesCount: 0,
    revenue: 0,
    cashRevenue: 0,
    cardRevenue: 0,
    returnsCount: 0,
    returnsTotal: 0,
    cashRefunds: 0,
    cardRefunds: 0,
    discountTotal: 0,
    costTotal: 0,
    profit: 0,
    averageCheck: 0,
    cashIn: 0,
    cashOut: 0,
    shiftsCount: 0,
    discrepancyCash: 0,
    discrepancyCard: 0,
  }
}

interface AggregateInput {
  sales: SaleRow[]
  payments: PaymentRow[]
  returns: ReturnRow[]
  operations: OperationRow[]
  shifts: ShiftRow[]
  totals: PeriodReportTotals
  dayMap: Map<string, PeriodReportDay>
  dayCost: Map<string, number>
  pointMap: Map<string, PeriodReportPoint>
  pointCost: Map<string, number>
}

function aggregateReport(input: AggregateInput): void {
  const dayOf = (iso: string): PeriodReportDay | undefined => input.dayMap.get(localDateKey(iso))
  const pointOf = (pointId: string): PeriodReportPoint | undefined => input.pointMap.get(pointId)
  const totals = input.totals

  for (const sale of input.sales) {
    totals.salesCount += 1
    totals.discountTotal += sale.discount
    totals.costTotal += sale.cost
    const key = localDateKey(sale.paidAt)
    const day = dayOf(sale.paidAt)
    if (day) {
      day.salesCount += 1
      day.discountTotal += sale.discount
      input.dayCost.set(key, (input.dayCost.get(key) ?? 0) + sale.cost)
    }
    const point = pointOf(sale.pointId)
    if (point) {
      point.salesCount += 1
      input.pointCost.set(sale.pointId, (input.pointCost.get(sale.pointId) ?? 0) + sale.cost)
    }
  }

  for (const payment of input.payments) {
    totals.revenue += payment.amount
    if (payment.method === 'cash') totals.cashRevenue += payment.amount
    else totals.cardRevenue += payment.amount
    const day = dayOf(payment.createdAt)
    if (day) {
      day.revenue += payment.amount
      if (payment.method === 'cash') day.cashRevenue += payment.amount
      else day.cardRevenue += payment.amount
    }
    const point = pointOf(payment.pointId)
    if (point) point.revenue += payment.amount
  }

  for (const refund of input.returns) {
    totals.returnsCount += 1
    totals.returnsTotal += refund.refundTotal
    if (refund.method === 'cash') totals.cashRefunds += refund.refundTotal
    if (refund.method === 'card') totals.cardRefunds += refund.refundTotal
    // Возвращённый товар вернулся на склад: его себестоимость уменьшает
    // итоговую себестоимость периода.
    totals.costTotal -= refund.cost
    const key = localDateKey(refund.createdAt)
    const day = dayOf(refund.createdAt)
    if (day) {
      day.returnsTotal += refund.refundTotal
      input.dayCost.set(key, (input.dayCost.get(key) ?? 0) - refund.cost)
    }
    const point = pointOf(refund.pointId)
    if (point) {
      point.returnsTotal += refund.refundTotal
      input.pointCost.set(refund.pointId, (input.pointCost.get(refund.pointId) ?? 0) - refund.cost)
    }
  }

  for (const operation of input.operations) {
    if (operation.type === 'in') {
      totals.cashIn += operation.amount
      const day = dayOf(operation.createdAt)
      if (day) day.cashIn += operation.amount
      const point = pointOf(operation.pointId)
      if (point) point.cashIn += operation.amount
    } else {
      totals.cashOut += operation.amount
      const day = dayOf(operation.createdAt)
      if (day) day.cashOut += operation.amount
      const point = pointOf(operation.pointId)
      if (point) point.cashOut += operation.amount
    }
  }

  for (const shift of input.shifts) {
    totals.shiftsCount += 1
    totals.discrepancyCash += shift.discrepancyCash
    totals.discrepancyCard += shift.discrepancyCard
  }
}

// Сводка за период: продажи, деньги, возвраты, прибыль, дни, точки и топ
// товаров. Один запрос на каждый источник — магазину этого достаточно.
export function buildPeriodReport(db: DatabaseSync, input: PeriodReportInput): PeriodReport {
  const { pointIds, from, to } = input
  const { fromIso, toIso } = reportRange(from, to)
  const names = pointNames(db, pointIds)
  const totals = emptyTotals()

  const dayMap = new Map<string, PeriodReportDay>()
  const dayCost = new Map<string, number>()
  for (const date of dateRangeDays(from, to)) {
    dayMap.set(date, {
      date,
      salesCount: 0,
      revenue: 0,
      cashRevenue: 0,
      cardRevenue: 0,
      returnsTotal: 0,
      discountTotal: 0,
      profit: 0,
      cashIn: 0,
      cashOut: 0,
    })
    dayCost.set(date, 0)
  }
  const pointMap = new Map<string, PeriodReportPoint>()
  const pointCost = new Map<string, number>()
  for (const pointId of pointIds) {
    pointMap.set(pointId, {
      pointId,
      pointName: names.get(pointId) ?? '—',
      salesCount: 0,
      revenue: 0,
      returnsTotal: 0,
      profit: 0,
      cashIn: 0,
      cashOut: 0,
    })
    pointCost.set(pointId, 0)
  }

  if (pointIds.length === 0) {
    return {
      from,
      to,
      pointNames: [],
      totals,
      days: Array.from(dayMap.values()),
      points: [],
      products: [],
    }
  }

  const placeholders = pointIds.map(() => '?').join(', ')

  const saleRows = db
    .prepare(
      `SELECT s.id, sw.point_id AS point_id, s.cost_total, s.discount_total, s.paid_at
       FROM sales s
       JOIN documents sd ON sd.id = s.document_id
       JOIN warehouses sw ON sw.id = sd.from_warehouse_id
       WHERE s.status = 'paid' AND sw.point_id IN (${placeholders})
         AND s.paid_at >= ? AND s.paid_at < ?`,
    )
    .all(...pointIds, fromIso, toIso) as Row[]
  const sales: SaleRow[] = saleRows.map((row) => ({
    id: str(row.id),
    pointId: str(row.point_id),
    cost: num(row.cost_total),
    discount: num(row.discount_total),
    paidAt: str(row.paid_at),
  }))

  const paymentRows = db
    .prepare(
      `SELECT p.sale_id, sw.point_id AS point_id, p.method, p.amount, p.created_at
       FROM sale_payments p
       JOIN sales s ON s.id = p.sale_id
       JOIN documents sd ON sd.id = s.document_id
       JOIN warehouses sw ON sw.id = sd.from_warehouse_id
       WHERE sw.point_id IN (${placeholders})
         AND p.created_at >= ? AND p.created_at < ?`,
    )
    .all(...pointIds, fromIso, toIso) as Row[]
  const payments: PaymentRow[] = paymentRows.map((row) => ({
    saleId: str(row.sale_id),
    pointId: str(row.point_id),
    method: str(row.method),
    amount: num(row.amount),
    createdAt: str(row.created_at),
  }))

  const returnRows = db
    .prepare(
      `SELECT r.sale_id, sw.point_id AS point_id, r.refund_method, r.refund_total, r.returned_total,
              COALESCE((SELECT SUM(di.cost * di.qty) FROM document_items di
                        WHERE di.document_id = r.document_id), 0) AS return_cost,
              r.created_at
       FROM sale_returns r
       JOIN sales s ON s.id = r.sale_id
       JOIN documents sd ON sd.id = s.document_id
       JOIN warehouses sw ON sw.id = sd.from_warehouse_id
       WHERE sw.point_id IN (${placeholders})
         AND r.created_at >= ? AND r.created_at < ?`,
    )
    .all(...pointIds, fromIso, toIso) as Row[]
  const returns: ReturnRow[] = returnRows.map((row) => ({
    saleId: str(row.sale_id),
    pointId: str(row.point_id),
    method: str(row.refund_method),
    refundTotal: num(row.refund_total),
    returnedTotal: num(row.returned_total),
    cost: num(row.return_cost),
    createdAt: str(row.created_at),
  }))

  const operationRows = db
    .prepare(
      `SELECT cs.point_id, o.type, o.amount, o.created_at
       FROM cash_operations o
       JOIN cash_shifts cs ON cs.id = o.shift_id
       WHERE cs.point_id IN (${placeholders})
         AND o.created_at >= ? AND o.created_at < ?`,
    )
    .all(...pointIds, fromIso, toIso) as Row[]
  const operations: OperationRow[] = operationRows.map((row) => ({
    pointId: str(row.point_id),
    type: str(row.type),
    amount: num(row.amount),
    createdAt: str(row.created_at),
  }))

  const shiftRows = db
    .prepare(
      `SELECT point_id, discrepancy_cash, discrepancy_card
       FROM cash_shifts
       WHERE point_id IN (${placeholders}) AND status = 'closed'
         AND closed_at >= ? AND closed_at < ?`,
    )
    .all(...pointIds, fromIso, toIso) as Row[]
  const shifts: ShiftRow[] = shiftRows.map((row) => ({
    pointId: str(row.point_id),
    discrepancyCash: num(row.discrepancy_cash),
    discrepancyCard: num(row.discrepancy_card),
  }))

  aggregateReport({
    sales,
    payments,
    returns,
    operations,
    shifts,
    totals,
    dayMap,
    dayCost,
    pointMap,
    pointCost,
  })
  return finishReport(db, pointIds, from, to, names, totals, dayMap, dayCost, pointMap, pointCost)
}

// Прибыль считается по первичным деньгам и себестоимости: выручка минус
// возвраты минус стоимость проданного (возвращённое возвращает себестоимость).
function finishReport(
  db: DatabaseSync,
  pointIds: string[],
  from: string,
  to: string,
  names: Map<string, string>,
  totals: PeriodReportTotals,
  dayMap: Map<string, PeriodReportDay>,
  dayCost: Map<string, number>,
  pointMap: Map<string, PeriodReportPoint>,
  pointCost: Map<string, number>,
): PeriodReport {
  const { fromIso, toIso } = reportRange(from, to)
  const products = buildProductTotals(db, pointIds, fromIso, toIso)

  const days = Array.from(dayMap.values()).map((day) => {
    const cost = dayCost.get(day.date) ?? 0
    return {
      ...day,
      revenue: roundMoney(day.revenue),
      cashRevenue: roundMoney(day.cashRevenue),
      cardRevenue: roundMoney(day.cardRevenue),
      returnsTotal: roundMoney(day.returnsTotal),
      discountTotal: roundMoney(day.discountTotal),
      profit: roundMoney(day.revenue - day.returnsTotal - cost),
      cashIn: roundMoney(day.cashIn),
      cashOut: roundMoney(day.cashOut),
    }
  })

  const points = Array.from(pointMap.values()).map((point) => {
    const cost = pointCost.get(point.pointId) ?? 0
    return {
      ...point,
      revenue: roundMoney(point.revenue),
      returnsTotal: roundMoney(point.returnsTotal),
      cashIn: roundMoney(point.cashIn),
      cashOut: roundMoney(point.cashOut),
      profit: roundMoney(point.revenue - point.returnsTotal - cost),
    }
  })

  totals.revenue = roundMoney(totals.revenue)
  totals.cashRevenue = roundMoney(totals.cashRevenue)
  totals.cardRevenue = roundMoney(totals.cardRevenue)
  totals.returnsTotal = roundMoney(totals.returnsTotal)
  totals.cashRefunds = roundMoney(totals.cashRefunds)
  totals.cardRefunds = roundMoney(totals.cardRefunds)
  totals.discountTotal = roundMoney(totals.discountTotal)
  totals.costTotal = roundMoney(totals.costTotal)
  totals.cashIn = roundMoney(totals.cashIn)
  totals.cashOut = roundMoney(totals.cashOut)
  totals.discrepancyCash = roundMoney(totals.discrepancyCash)
  totals.discrepancyCard = roundMoney(totals.discrepancyCard)
  totals.profit = roundMoney(totals.revenue - totals.returnsTotal - totals.costTotal)
  totals.averageCheck = totals.salesCount > 0 ? roundMoney(totals.revenue / totals.salesCount) : 0

  return {
    from,
    to,
    pointNames: pointIds.map((id) => names.get(id) ?? '—'),
    totals,
    days,
    points,
    products,
  }
}



// Товарная сводка: продажи из позиций документа продажи минус возвраты.
// Так видно, что именно принесло выручку и прибыль за период.
function buildProductTotals(
  db: DatabaseSync,
  pointIds: string[],
  fromIso: string,
  toIso: string,
): PeriodReportProduct[] {
  if (pointIds.length === 0) return []
  const placeholders = pointIds.map(() => '?').join(', ')
  const sold = db
    .prepare(
      `SELECT di.product_id, di.name, di.unit,
              SUM(di.qty) AS qty,
              SUM(di.qty * di.price) AS revenue,
              SUM(di.qty * di.cost) AS cost
       FROM document_items di
       JOIN documents d ON d.id = di.document_id
       JOIN sales s ON s.document_id = d.id
       JOIN warehouses sw ON sw.id = d.from_warehouse_id
       WHERE s.status = 'paid' AND sw.point_id IN (${placeholders})
         AND s.paid_at >= ? AND s.paid_at < ?
         AND di.delta < 0
       GROUP BY di.product_id`,
    )
    .all(...pointIds, fromIso, toIso) as Row[]
  const returned = db
    .prepare(
      `SELECT di.product_id, di.name, di.unit,
              SUM(di.qty) AS qty,
              SUM(di.qty * di.price) AS revenue,
              SUM(di.qty * di.cost) AS cost
       FROM document_items di
       JOIN sale_returns r ON r.document_id = di.document_id
       JOIN sales s ON s.id = r.sale_id
       JOIN documents sd ON sd.id = s.document_id
       JOIN warehouses sw ON sw.id = sd.from_warehouse_id
       WHERE sw.point_id IN (${placeholders})
         AND r.created_at >= ? AND r.created_at < ?
       GROUP BY di.product_id`,
    )
    .all(...pointIds, fromIso, toIso) as Row[]

  const map = new Map<string, PeriodReportProduct>()
  for (const row of sold) {
    const productId = str(row.product_id)
    if (!productId) continue
    map.set(productId, {
      productId,
      name: str(row.name) || '—',
      unit: str(row.unit) || 'шт',
      qty: num(row.qty),
      revenue: num(row.revenue),
      cost: num(row.cost),
      profit: num(row.revenue) - num(row.cost),
    })
  }
  for (const row of returned) {
    const productId = str(row.product_id)
    if (!productId) continue
    const current = map.get(productId) ?? {
      productId,
      name: str(row.name) || '—',
      unit: str(row.unit) || 'шт',
      qty: 0,
      revenue: 0,
      cost: 0,
      profit: 0,
    }
    current.qty -= num(row.qty)
    current.revenue -= num(row.revenue)
    current.cost -= num(row.cost)
    current.profit = current.revenue - current.cost
    map.set(productId, current)
  }
  return Array.from(map.values())
    .filter((item) => item.qty > 0 || Math.abs(item.revenue) >= 0.005)
    .map((item) => ({
      ...item,
      qty: Math.round(item.qty * 1000) / 1000,
      revenue: roundMoney(item.revenue),
      cost: roundMoney(item.cost),
      profit: roundMoney(item.profit),
    }))
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 20)
}



// ----- журнал кассы -----

export interface CashJournalInput {
  pointIds: string[]
  from: string
  to: string
  kind?: CashJournalKind
  direction?: 'in' | 'out'
  query?: string
  limit?: number
  offset?: number
}

// База журнала — объединение трёх источников денег. Платежи и возвраты
// приходят из продаж (там есть номер заказа), ручные операции — из смены.
// Так один журнал показывает и продажи, и внесения, и расходы, и возвраты.
const JOURNAL_BASE = `
  SELECT p.id AS id,
         CASE WHEN s.status = 'preorder' THEN 'prepayment' ELSE 'sale' END AS kind,
         'in' AS direction,
         p.method AS method,
         p.amount AS amount,
         '' AS comment,
         s.id AS sale_id,
         sd.number AS sale_number,
         s.document_id AS document_id,
         sd.number AS document_number,
         COALESCE(p.shift_id, '') AS shift_id,
         sw.point_id AS point_id,
         pt.name AS point_name,
         COALESCE(u.name, '') AS author_name,
         p.created_at AS created_at
  FROM sale_payments p
  JOIN sales s ON s.id = p.sale_id
  JOIN documents sd ON sd.id = s.document_id
  JOIN warehouses sw ON sw.id = sd.from_warehouse_id
  JOIN points pt ON pt.id = sw.point_id
  LEFT JOIN users u ON u.id = p.author_id
  WHERE sw.point_id IN (__POINTS__)
    AND p.created_at >= ? AND p.created_at < ?
  UNION ALL
  SELECT r.id,
         'refund',
         'out',
         COALESCE(r.refund_method, 'none'),
         r.refund_total,
         r.comment,
         s.id,
         sd.number,
         r.document_id,
         rd.number,
         COALESCE(r.shift_id, ''),
         sw.point_id,
         pt.name,
         COALESCE(u.name, ''),
         r.created_at
  FROM sale_returns r
  JOIN sales s ON s.id = r.sale_id
  JOIN documents rd ON rd.id = r.document_id
  JOIN documents sd ON sd.id = s.document_id
  JOIN warehouses sw ON sw.id = sd.from_warehouse_id
  JOIN points pt ON pt.id = sw.point_id
  LEFT JOIN users u ON u.id = r.author_id
  WHERE sw.point_id IN (__POINTS__)
    AND r.refund_total > 0
    AND r.created_at >= ? AND r.created_at < ?
  UNION ALL
  SELECT o.id,
         CASE WHEN o.kind = 'opening' THEN 'opening'
              WHEN o.type = 'in' THEN 'cash_in' ELSE 'cash_out' END,
         o.type,
         'cash',
         o.amount,
         o.comment,
         NULL,
         '',
         NULL,
         '',
         o.shift_id,
         cs.point_id,
         pt.name,
         COALESCE(u.name, ''),
         o.created_at
  FROM cash_operations o
  JOIN cash_shifts cs ON cs.id = o.shift_id
  JOIN points pt ON pt.id = cs.point_id
  LEFT JOIN users u ON u.id = o.author_id
  WHERE cs.point_id IN (__POINTS__)
    AND o.created_at >= ? AND o.created_at < ?
`

export function buildCashJournal(db: DatabaseSync, input: CashJournalInput): CashJournal {
  const { fromIso, toIso } = reportRange(input.from, input.to)
  const empty: CashJournalSummary = {
    count: 0,
    cashIn: 0,
    cardIn: 0,
    cashOut: 0,
    cardOut: 0,
    net: 0,
  }
  if (input.pointIds.length === 0) {
    return { entries: [], summary: empty, total: 0 }
  }

  const placeholders = input.pointIds.map(() => '?').join(', ')
  const base = JOURNAL_BASE.replaceAll('__POINTS__', placeholders)
  const baseParams = [...input.pointIds, fromIso, toIso]
  const params = [...baseParams, ...baseParams, ...baseParams]

  const conditions: string[] = []
  const filterParams: Array<string | number> = []
  if (input.kind) {
    conditions.push('j.kind = ?')
    filterParams.push(input.kind)
  }
  if (input.direction) {
    conditions.push('j.direction = ?')
    filterParams.push(input.direction)
  }
  const query = input.query?.trim() ?? ''
  if (query) {
    conditions.push(
      `(text_matches(j.sale_number, ?) OR text_matches(j.comment, ?) OR
        text_matches(j.author_name, ?) OR text_matches(j.document_number, ?) OR
        text_matches(j.point_name, ?))`,
    )
    filterParams.push(query, query, query, query, query)
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  const summaryRow = db
    .prepare(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(CASE WHEN j.direction = 'in' AND j.method = 'cash' THEN j.amount ELSE 0 END), 0) AS cash_in,
              COALESCE(SUM(CASE WHEN j.direction = 'in' AND j.method = 'card' THEN j.amount ELSE 0 END), 0) AS card_in,
              COALESCE(SUM(CASE WHEN j.direction = 'out' AND j.method = 'cash' THEN j.amount ELSE 0 END), 0) AS cash_out,
              COALESCE(SUM(CASE WHEN j.direction = 'out' AND j.method = 'card' THEN j.amount ELSE 0 END), 0) AS card_out
       FROM (${base}) j ${where}`,
    )
    .get(...params, ...filterParams) as Row | undefined

  const limit = Math.min(Math.max(input.limit ?? 100, 1), 500)
  const offset = Math.max(0, Math.trunc(input.offset ?? 0))
  const rows = db
    .prepare(
      `SELECT j.* FROM (${base}) j ${where}
       ORDER BY j.created_at DESC, j.id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, ...filterParams, limit, offset) as Row[]

  const summary: CashJournalSummary = {
    count: num(summaryRow?.count),
    cashIn: roundMoney(num(summaryRow?.cash_in)),
    cardIn: roundMoney(num(summaryRow?.card_in)),
    cashOut: roundMoney(num(summaryRow?.cash_out)),
    cardOut: roundMoney(num(summaryRow?.card_out)),
    net: 0,
  }
  summary.net = roundMoney(summary.cashIn + summary.cardIn - summary.cashOut - summary.cardOut)

  return {
    entries: rows.map(mapJournalRow),
    summary,
    total: summary.count,
  }
}

function mapJournalRow(row: Row): CashJournalEntry {
  const kind = str(row.kind) as CashJournalKind
  const direction = row.direction === 'out' ? 'out' : 'in'
  const method = row.method === 'cash' || row.method === 'card' ? row.method : 'none'
  return {
    id: str(row.id),
    kind,
    direction,
    method,
    amount: roundMoney(num(row.amount)),
    comment: str(row.comment),
    saleId: row.sale_id ? str(row.sale_id) : null,
    saleNumber: str(row.sale_number),
    documentId: row.document_id ? str(row.document_id) : null,
    documentNumber: str(row.document_number),
    shiftId: str(row.shift_id),
    pointId: str(row.point_id),
    pointName: str(row.point_name),
    authorName: str(row.author_name) || '—',
    createdAt: str(row.created_at),
  }
}

