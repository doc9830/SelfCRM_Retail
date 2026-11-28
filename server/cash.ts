import type { DatabaseSync } from 'node:sqlite'
import { formatDocumentNumber } from '../shared/documents.js'
import type {
  CashOperation,
  CashShift,
  CashShiftClosePreview,
  CashShiftState,
  CashShiftSummary,
  CashOperationType,
} from '../shared/types.js'
import { transaction } from './db.js'
import { drainFiscalQueue, queueZReportReceipt } from './fiscal.js'
import { badRequest, nowIso, notFound, optionalString, requireMoney, uid } from './util.js'

// Кассовый день. Смена открывается на точке и живёт не дольше 24 часов.
// Все платежи и возвраты, оформленные в это время, привязываются к смене;
// по ней считаются наличные, карта, внесения, расходы и возвраты.
//
// Остаток на начало — фактически посчитанная касса предыдущей закрытой смены
// (если смена закрывалась с расхождением, переносится факт, а не ожидание).
// При открытии продавец вводит фактически посчитанную сумму: разница
// становится внесением или расходом с пометкой «корректировка при открытии».

type Row = Record<string, unknown>

const str = (value: unknown): string => (value === null || value === undefined ? '' : String(value))
const num = (value: unknown): number => {
  const result = Number(value)
  return Number.isFinite(result) ? result : 0
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

const SHIFT_SELECT = `
  SELECT cs.*, p.name AS point_name,
         COALESCE(open_user.name, '') AS opened_by_name,
         COALESCE(close_user.name, '') AS closed_by_name
  FROM cash_shifts cs
  JOIN points p ON p.id = cs.point_id
  LEFT JOIN users open_user ON open_user.id = cs.opened_by
  LEFT JOIN users close_user ON close_user.id = cs.closed_by
`

const SHIFT_LIMIT_MS = 24 * 60 * 60 * 1000

interface ShiftBase {
  id: string
  pointId: string
  pointName: string
  status: 'open' | 'closed'
  openedByName: string
  openedAt: string
  closedByName: string
  closedAt: string | null
  openingCash: number
  openingActualCash: number
  openingDifference: number
  previousShiftId: string | null
  actualCash: number | null
  actualCard: number | null
  discrepancyCash: number | null
  discrepancyCard: number | null
  closeMode: 'normal' | 'discrepancy'
  reportDocumentId: string | null
  note: string
}

function mapShiftBase(row: Row): ShiftBase {
  const status = row.status === 'closed' ? 'closed' : 'open'
  return {
    id: str(row.id),
    pointId: str(row.point_id),
    pointName: str(row.point_name),
    status,
    openedByName: str(row.opened_by_name) || '—',
    openedAt: str(row.opened_at),
    closedByName: str(row.closed_by_name),
    closedAt: row.closed_at ? str(row.closed_at) : null,
    openingCash: num(row.opening_cash),
    openingActualCash: num(row.opening_actual_cash),
    openingDifference: num(row.opening_difference),
    previousShiftId: row.previous_shift_id ? String(row.previous_shift_id) : null,
    actualCash: row.actual_cash === null || row.actual_cash === undefined ? null : num(row.actual_cash),
    actualCard: row.actual_card === null || row.actual_card === undefined ? null : num(row.actual_card),
    discrepancyCash:
      row.discrepancy_cash === null || row.discrepancy_cash === undefined
        ? null
        : num(row.discrepancy_cash),
    discrepancyCard:
      row.discrepancy_card === null || row.discrepancy_card === undefined
        ? null
        : num(row.discrepancy_card),
    closeMode: row.close_mode === 'discrepancy' ? 'discrepancy' : 'normal',
    reportDocumentId: row.report_document_id ? str(row.report_document_id) : null,
    note: str(row.note),
  }
}

function mapOperationRow(row: Row): CashOperation {
  return {
    id: str(row.id),
    type: row.type === 'out' ? 'out' : 'in',
    kind: row.kind === 'opening' ? 'opening' : 'manual',
    amount: num(row.amount),
    comment: str(row.comment),
    authorName: str(row.author_name) || '—',
    createdAt: str(row.created_at),
  }
}

function shiftOperations(db: DatabaseSync, shiftId: string): CashOperation[] {
  const rows = db
    .prepare(
      `SELECT o.*, COALESCE(u.name, '') AS author_name
       FROM cash_operations o
       LEFT JOIN users u ON u.id = o.author_id
       WHERE o.shift_id = ?
       ORDER BY o.created_at ASC, o.rowid ASC`,
    )
    .all(shiftId) as Row[]
  return rows.map(mapOperationRow)
}

// Итоги смены считаются из первичных записей, а не из сохранённых полей:
// открытая смена меняется на глазах, а закрытая остаётся неизменной.
export function shiftSummary(
  db: DatabaseSync,
  shiftId: string,
  openingCash: number,
): CashShiftSummary {
  const payments = db
    .prepare(
      `SELECT COUNT(DISTINCT p.sale_id) AS sales_count,
              COALESCE(SUM(CASE WHEN p.method = 'cash' THEN p.amount ELSE 0 END), 0) AS cash_sales,
              COALESCE(SUM(CASE WHEN p.method = 'card' THEN p.amount ELSE 0 END), 0) AS card_sales
       FROM sale_payments p
       WHERE p.shift_id = ?`,
    )
    .get(shiftId) as Row | undefined
  const returns = db
    .prepare(
      `SELECT COUNT(DISTINCT r.sale_id) AS returns_count,
              COALESCE(SUM(r.returned_total), 0) AS returns_total,
              COALESCE(SUM(CASE WHEN r.refund_method = 'cash' THEN r.refund_total ELSE 0 END), 0) AS cash_refunds,
              COALESCE(SUM(CASE WHEN r.refund_method = 'card' THEN r.refund_total ELSE 0 END), 0) AS card_refunds
       FROM sale_returns r
       WHERE r.shift_id = ?`,
    )
    .get(shiftId) as Row | undefined
  const operations = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN type = 'in' THEN amount ELSE 0 END), 0) AS cash_in,
              COALESCE(SUM(CASE WHEN type = 'out' THEN amount ELSE 0 END), 0) AS cash_out
       FROM cash_operations WHERE shift_id = ?`,
    )
    .get(shiftId) as Row | undefined

  const cashSales = roundMoney(num(payments?.cash_sales))
  const cardSales = roundMoney(num(payments?.card_sales))
  const cashRefunds = roundMoney(num(returns?.cash_refunds))
  const cardRefunds = roundMoney(num(returns?.card_refunds))
  const cashIn = roundMoney(num(operations?.cash_in))
  const cashOut = roundMoney(num(operations?.cash_out))
  return {
    salesCount: num(payments?.sales_count),
    returnsCount: num(returns?.returns_count),
    grossSales: roundMoney(cashSales + cardSales),
    cashSales,
    cardSales,
    returnsTotal: roundMoney(num(returns?.returns_total)),
    cashRefunds,
    cardRefunds,
    cashIn,
    cashOut,
    openingCash: roundMoney(openingCash),
    expectedCash: roundMoney(openingCash + cashSales - cashRefunds + cashIn - cashOut),
    expectedCard: roundMoney(cardSales - cardRefunds),
    netSales: roundMoney(cashSales + cardSales - cashRefunds - cardRefunds),
  }
}

function hydrateShift(db: DatabaseSync, base: ShiftBase): CashShift {
  return {
    ...base,
    ...shiftSummary(db, base.id, base.openingCash),
    operations: shiftOperations(db, base.id),
  }
}

function getShiftRow(db: DatabaseSync, id: string): Row | undefined {
  return db.prepare(`${SHIFT_SELECT} WHERE cs.id = ?`).get(id) as Row | undefined
}

function openShiftRow(db: DatabaseSync, pointId: string): Row | undefined {
  return db
    .prepare(
      `${SHIFT_SELECT} WHERE cs.point_id = ? AND cs.status = 'open'
       ORDER BY cs.opened_at DESC LIMIT 1`,
    )
    .get(pointId) as Row | undefined
}

// Открытая смена сотрудника: у одного пользователя она может быть только
// одна. Это не даёт открыть смену на второй точке и потом «переключать»
// операции заголовком X-Point-Id.
function openShiftRowForUser(db: DatabaseSync, userId: string): Row | undefined {
  return db
    .prepare(
      `${SHIFT_SELECT} WHERE cs.opened_by = ? AND cs.status = 'open'
       ORDER BY cs.opened_at DESC LIMIT 1`,
    )
    .get(userId) as Row | undefined
}

function lastClosedRow(db: DatabaseSync, pointId: string): Row | undefined {
  return db
    .prepare(
      `${SHIFT_SELECT} WHERE cs.point_id = ? AND cs.status = 'closed'
       ORDER BY cs.closed_at DESC LIMIT 1`,
    )
    .get(pointId) as Row | undefined
}

export function getCashShift(db: DatabaseSync, id: string): CashShift | null {
  const row = getShiftRow(db, id)
  return row ? hydrateShift(db, mapShiftBase(row)) : null
}

// Открытая смена пользователя независимо от выбранной сейчас точки.
// Нужна интерфейсу для предупреждения и bootstrap, а также проверкам API.
export function getOpenShiftForUser(db: DatabaseSync, userId: string): CashShift | null {
  const row = openShiftRowForUser(db, userId)
  return row ? hydrateShift(db, mapShiftBase(row)) : null
}

export function getOpenShiftForPoint(db: DatabaseSync, pointId: string): CashShift | null {
  const row = openShiftRow(db, pointId)
  return row ? hydrateShift(db, mapShiftBase(row)) : null
}

export function isShiftExpired(shift: Pick<CashShift, 'openedAt'>): boolean {
  return Date.now() - new Date(shift.openedAt).getTime() >= SHIFT_LIMIT_MS
}

// Любая денежная операция возможна только в открытой смене. Просроченную
// смену нельзя продолжать: сначала её нужно закрыть, иначе кассовый день
// потеряет границу.
//
// Если передан userId, операция разрешена только в смене этого сотрудника.
// Проверка по точке без пользователя оставлена для внутренних расчётов, но
// все маршруты API передают автора операции.
export function requireOpenShift(
  db: DatabaseSync,
  pointId: string | null,
  userId?: string,
): CashShift {
  const shift = requireOpenShiftForClose(db, pointId, userId)
  if (isShiftExpired(shift)) {
    throw badRequest('Кассовая смена длится больше 24 часов. Закройте смену в разделе «Касса».')
  }
  return shift
}

// Закрытие — единственное действие, разрешённое для просроченной смены:
// иначе остаток «зависнет» и новую смену будет невозможно открыть.
function requireOpenShiftForClose(
  db: DatabaseSync,
  pointId: string | null,
  userId?: string,
): CashShift {
  if (!pointId) throw badRequest('У заказа нет торговой точки — касса недоступна')

  if (userId) {
    const userRow = openShiftRowForUser(db, userId)
    if (!userRow) {
      const pointShift = openShiftRow(db, pointId)
      if (pointShift) {
        throw badRequest('На этой точке смена открыта другим сотрудником — операции доступны только её кассиру')
      }
      throw badRequest('У вас нет открытой кассовой смены. Откройте смену в разделе «Касса».')
    }
    const shift = hydrateShift(db, mapShiftBase(userRow))
    if (shift.pointId !== pointId) {
      throw badRequest(
        `У вас открыта смена на точке «${shift.pointName}». Закройте её, чтобы работать на другой точке.`,
      )
    }
    return shift
  }

  const row = openShiftRow(db, pointId)
  if (!row) {
    throw badRequest('Кассовая смена не открыта. Откройте смену в разделе «Касса».')
  }
  return hydrateShift(db, mapShiftBase(row))
}

export function currentShiftState(
  db: DatabaseSync,
  pointId: string,
  userId?: string,
): CashShiftState {
  const openRow = openShiftRow(db, pointId)
  const shift = openRow ? hydrateShift(db, mapShiftBase(openRow)) : null
  const userShiftRow = userId ? openShiftRowForUser(db, userId) : undefined
  const userShift = userShiftRow ? hydrateShift(db, mapShiftBase(userShiftRow)) : null
  const lastClosedRowValue = lastClosedRow(db, pointId)
  const lastClosed = lastClosedRowValue
    ? hydrateShift(db, mapShiftBase(lastClosedRowValue))
    : null
  const historyRows = db
    .prepare(
      `${SHIFT_SELECT} WHERE cs.point_id = ? AND cs.status = 'closed'
       ORDER BY cs.closed_at DESC LIMIT 12`,
    )
    .all(pointId) as Row[]
  return {
    shift,
    userShift,
    lastClosed,
    carryCash: lastClosed ? (lastClosed.actualCash ?? lastClosed.expectedCash) : 0,
    expired: shift ? isShiftExpired(shift) : false,
    history: historyRows.map((row) => hydrateShift(db, mapShiftBase(row))),
  }
}


export interface OpenShiftInput {
  pointId: string
  authorId: string
  // Фактически посчитанные деньги при открытии. Не указано — переносим
  // ожидаемый остаток прошлой смены.
  openingCash?: unknown
  comment?: unknown
}

export function openShift(db: DatabaseSync, input: OpenShiftInput): CashShiftState {
  return transaction(db, () => {
    // Сначала проверяем смену самого сотрудника. Иначе можно открыть смену
    // на второй точке и заголовком X-Point-Id выбирать, где работать.
    const own = openShiftRowForUser(db, input.authorId)
    if (own) {
      const shift = hydrateShift(db, mapShiftBase(own))
      if (shift.pointId === input.pointId) {
        throw badRequest('У вас уже открыта смена на этой точке — сначала закройте её')
      }
      throw badRequest(
        `У вас уже открыта смена на точке «${shift.pointName}». Закройте её, чтобы открыть смену на другой точке.`,
      )
    }
    const existing = openShiftRow(db, input.pointId)
    if (existing) {
      throw badRequest('На точке уже открыта кассовая смена другим сотрудником — сначала закройте её')
    }
    const previousRow = lastClosedRow(db, input.pointId)
    const previous = previousRow ? hydrateShift(db, mapShiftBase(previousRow)) : null
    const carry = previous ? (previous.actualCash ?? previous.expectedCash) : 0
    const actual =
      input.openingCash === undefined || input.openingCash === null || input.openingCash === ''
        ? carry
        : requireMoney(input.openingCash, 'Остаток при открытии')
    const difference = roundMoney(actual - carry)
    const createdAt = nowIso()
    const id = uid()
    db.prepare(
      `INSERT INTO cash_shifts
         (id, point_id, status, opened_by, opened_at, opening_cash, opening_actual_cash,
          opening_difference, previous_shift_id, created_at)
       VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.pointId,
      input.authorId,
      createdAt,
      carry,
      actual,
      difference,
      previous?.id ?? null,
      createdAt,
    )

    if (Math.abs(difference) >= 0.005) {
      const note = optionalString(input.comment, 300)
      db.prepare(
        `INSERT INTO cash_operations
           (id, shift_id, type, kind, amount, comment, author_id, created_at)
         VALUES (?, ?, ?, 'opening', ?, ?, ?, ?)`,
      ).run(
        uid(),
        id,
        difference > 0 ? 'in' : 'out',
        Math.abs(difference),
        `Корректировка при открытии: фактические ${actual.toFixed(2)} ₽, перенос ${carry.toFixed(
          2,
        )} ₽${note ? ` · ${note}` : ''}`,
        input.authorId,
        createdAt,
      )
    }
    return currentShiftState(db, input.pointId, input.authorId)
  })
}

export interface CashOperationInput {
  pointId: string
  authorId: string
  type: unknown
  amount: unknown
  comment?: unknown
}

export function addCashOperation(db: DatabaseSync, input: CashOperationInput): CashShift {
  return transaction(db, () => {
    const shift = requireOpenShift(db, input.pointId, input.authorId)
    const type: CashOperationType = input.type === 'out' ? 'out' : 'in'
    const amount = requireMoney(
      input.amount,
      type === 'in' ? 'Сумма внесения' : 'Сумма расхода',
    )
    if (amount <= 0) throw badRequest('Сумма должна быть больше нуля')
    const createdAt = nowIso()
    db.prepare(
      `INSERT INTO cash_operations
         (id, shift_id, type, kind, amount, comment, author_id, created_at)
       VALUES (?, ?, ?, 'manual', ?, ?, ?, ?)`,
    ).run(
      uid(),
      shift.id,
      type,
      amount,
      optionalString(input.comment, 300),
      input.authorId,
      createdAt,
    )
    return getCashShift(db, shift.id) as CashShift
  })
}

export function previewCloseShift(
  db: DatabaseSync,
  pointId: string,
  actualCash: unknown,
  actualCard: unknown,
  authorId?: string,
): CashShiftClosePreview {
  const shift = requireOpenShiftForClose(db, pointId, authorId)
  const cash = requireMoney(actualCash, 'Фактическая сумма в кассе')
  const card = requireMoney(actualCard, 'Фактическая сумма по терминалу')
  const discrepancyCash = roundMoney(cash - shift.expectedCash)
  const discrepancyCard = roundMoney(card - shift.expectedCard)
  return {
    shift,
    actualCash: cash,
    actualCard: card,
    discrepancyCash,
    discrepancyCard,
    hasDiscrepancy:
      Math.abs(discrepancyCash) >= 0.005 || Math.abs(discrepancyCard) >= 0.005,
  }
}


export interface CloseShiftInput {
  pointId: string
  authorId: string
  actualCash: unknown
  actualCard: unknown
  closeWithDiscrepancy?: boolean
  note?: unknown
}

export function closeShift(db: DatabaseSync, input: CloseShiftInput): CashShift {
  const shiftId = transaction(db, () => {
    const shift = requireOpenShiftForClose(db, input.pointId, input.authorId)
    const actualCash = requireMoney(input.actualCash, 'Фактическая сумма в кассе')
    const actualCard = requireMoney(input.actualCard, 'Фактическая сумма по терминалу')
    const discrepancyCash = roundMoney(actualCash - shift.expectedCash)
    const discrepancyCard = roundMoney(actualCard - shift.expectedCard)
    const hasDiscrepancy =
      Math.abs(discrepancyCash) >= 0.005 || Math.abs(discrepancyCard) >= 0.005
    if (hasDiscrepancy && input.closeWithDiscrepancy !== true) {
      throw badRequest(
        'Суммы не сходятся. Проверьте фактические остатки или закройте смену с расхождением.',
      )
    }

    const createdAt = nowIso()
    const point = db
      .prepare('SELECT w.id AS warehouse_id FROM warehouses w WHERE w.point_id = ?')
      .get(input.pointId) as Row | undefined
    const seqRow = db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM documents WHERE type = ?')
      .get('shift') as { next: number }
    const seq = Number(seqRow.next)
    const number = formatDocumentNumber('shift', seq)
    const documentId = uid()
    const comment = [
      'Кассовая смена',
      shift.openedAt ? new Date(shift.openedAt).toLocaleString('ru-RU') : '',
      '—',
      new Date(createdAt).toLocaleString('ru-RU'),
      hasDiscrepancy
        ? `· расхождение: касса ${discrepancyCash.toFixed(2)} ₽, терминал ${discrepancyCard.toFixed(2)} ₽`
        : '· расхождений нет',
    ]
      .filter(Boolean)
      .join(' ')

    db.prepare(
      `INSERT INTO documents
         (id, type, seq, number, date, comment, from_warehouse_id, to_warehouse_id,
          total, items_count, author_id, created_at)
       VALUES (?, 'shift', ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`,
    ).run(
      documentId,
      seq,
      number,
      createdAt,
      comment,
      point?.warehouse_id ? String(point.warehouse_id) : null,
      shift.netSales,
      input.authorId,
      createdAt,
    )

    db.prepare(
      `UPDATE cash_shifts SET
         status = 'closed', closed_by = ?, closed_at = ?,
         total_sales = ?, cash_sales = ?, card_sales = ?,
         total_returns = ?, cash_refunds = ?, card_refunds = ?,
         cash_in = ?, cash_out = ?,
         expected_cash = ?, actual_cash = ?, expected_card = ?, actual_card = ?,
         discrepancy_cash = ?, discrepancy_card = ?, close_mode = ?,
         report_document_id = ?, note = ?
       WHERE id = ?`,
    ).run(
      input.authorId,
      createdAt,
      shift.grossSales,
      shift.cashSales,
      shift.cardSales,
      shift.returnsTotal,
      shift.cashRefunds,
      shift.cardRefunds,
      shift.cashIn,
      shift.cashOut,
      shift.expectedCash,
      actualCash,
      shift.expectedCard,
      actualCard,
      discrepancyCash,
      discrepancyCard,
      hasDiscrepancy ? 'discrepancy' : 'normal',
      documentId,
      optionalString(input.note, 500),
      shift.id,
    )
    return shift.id
  })

  // Z-отчёт печатается после коммита закрытия смены. Если ККТ нет или она
  // недоступна, смена всё равно закрыта: чек останется в журнале оборудования.
  queueZReportReceipt(db, shiftId)
  drainFiscalQueue(db)
  const closed = getCashShift(db, shiftId)
  if (!closed) throw notFound('Смена закрыта, но не найдена — обновите страницу')
  return closed
}

