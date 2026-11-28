import type { DatabaseSync } from 'node:sqlite'
import type {
  FiscalAlert,
  FiscalDevice,
  FiscalDeviceKind,
  FiscalLine,
  FiscalOperation,
  FiscalPaymentLine,
  FiscalPaymentMethod,
  FiscalPaymentObject,
  FiscalPrintSettings,
  FiscalReceipt,
  FiscalReceiptPayload,
  FiscalReceiptPrintData,
  FiscalReceiptStatus,
  FiscalReceiptType,
  FiscalTaxationType,
  FiscalVatType,
  FiscalZReportTotals,
  CompanyInfo,
} from '../shared/types.js'
import { emptyCompany } from '../shared/types.js'
import { getAppSettings, getCompany, getPoint } from './store.js'
import { badRequest, notFound, nowIso, optionalString, requireString, uid } from './util.js'

// Фискальный слой: устройства, очередь чеков и провайдеры печати.
//
// Браузер не имеет доступа к USB/COM, поэтому печать всегда идёт через
// посредника. Здесь описан общий интерфейс FiscalProvider; первым работает
// эмулятор (без железа), затем появятся облачный API и локальный агент АТОЛ.
// Продажа не должна зависеть от доступности ККТ: чек ставится в очередь,
// а ошибка печати сохраняется в журнале и повторяется вручную.

type Row = Record<string, unknown>

function str(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  return String(value)
}

function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

// ----- данные чека -----

// Формат чека общий с клиентом: браузер собирает из него задание АТОЛ,
// поэтому типы живут в shared/types.ts. Реэкспорт сохраняет прежние
// импорты из server/fiscal.js в тестах и других модулях.
export type {
  FiscalLine,
  FiscalPaymentLine,
  FiscalReceiptPayload,
  FiscalZReportTotals,
} from '../shared/types.js'

export interface FiscalPrintContext {
  device: FiscalDevice
  receiptId: string
  // Порядковый номер чека на устройстве: эмулятор строит из него номер ФД.
  sequence: number
  // Номер смены ККТ. Для эмулятора — порядковый номер кассовой смены точки.
  shiftNumber: string
  payload: FiscalReceiptPayload
  createdAt: string
}

export interface FiscalPrintResult {
  fdNumber: string
  fiscalSign: string
  shiftNumber: string
  printedAt: string
}

// Провайдер может печатать синхронно (эмулятор, локальный агент с быстрым
// ответом) или асинхронно (сетевой API). Очередь умеет и то, и другое:
// синхронный результат записывается сразу, промис — по завершении, а чек
// до этого остаётся в статусе queued.
export type FiscalPrintOutcome = FiscalPrintResult | Promise<FiscalPrintResult>

export interface FiscalProvider {
  kind: FiscalDeviceKind
  label: string
  // external — печатает не сервер, а внешний исполнитель: браузер кассира,
  // обращающийся к локальному веб-серверу АТОЛ. Чек остаётся queued, пока
  // клиент не вернёт фискальные реквизиты.
  external?: boolean
  print(context: FiscalPrintContext): FiscalPrintOutcome
}

function isPromise(value: FiscalPrintOutcome): value is Promise<FiscalPrintResult> {
  return typeof (value as Promise<FiscalPrintResult>).then === 'function'
}

// Фискальный признак в эмуляторе детерминирован: один и тот же чек при
// повторном расчёте даёт тот же ФПД, а разные чеки — разные.
function fiscalSignFor(seed: string): string {
  let hash = 2166136261
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return String(1000000000 + ((hash >>> 0) % 9000000000))
}

const EMULATOR: FiscalProvider = {
  kind: 'emulator',
  label: 'Эмулятор ККТ',
  print(context) {
    return {
      fdNumber: String(1000 + context.sequence),
      fiscalSign: fiscalSignFor(`${context.receiptId}:${context.sequence}`),
      shiftNumber: context.shiftNumber,
      printedAt: context.createdAt,
    }
  },
}

// Браузерный режим: сервер не может дотянуться до 127.0.0.1 кассира, поэтому
// чек остаётся в очереди, а печатает его открытая вкладка CRM через
// веб-сервер АТОЛ (ДТО 10). Результат возвращается отдельным запросом.
const BROWSER: FiscalProvider = {
  kind: 'browser',
  label: 'Веб-сервер АТОЛ (браузер)',
  external: true,
  print() {
    throw new Error('Чек печатается в браузере кассира')
  },
}

// Провайдеры подключаются по мере готовности. null — режим объявлен, но
// печатать ещё некуда: чек получит понятную ошибку, а не «тихую» потерю.
const PROVIDERS: Record<FiscalDeviceKind, FiscalProvider | null> = {
  emulator: EMULATOR,
  cloud: null,
  agent: null,
  browser: BROWSER,
}

export function fiscalProviderLabel(kind: FiscalDeviceKind): string {
  return PROVIDERS[kind]?.label ?? 'Провайдер не подключён'
}

// Подключение провайдера. Ядро печати не знает, какой провайдер настоящий:
// облачный API и агент АТОЛ регистрируются здесь, а тесты подставляют
// управляемую реализацию вместо реальной ККТ. Возвращается предыдущий
// провайдер — тест может вернуть реестр в исходное состояние.
export function registerFiscalProvider(provider: FiscalProvider): FiscalProvider | null {
  const previous = PROVIDERS[provider.kind]
  PROVIDERS[provider.kind] = provider
  return previous
}

// ----- реквизиты и смена -----

// Реквизиты точки важнее общих: пустые поля берутся из настроек организации.
export function companyForPoint(db: DatabaseSync, pointId: string): CompanyInfo {
  const base = getCompany(db)
  const point = getPoint(db, pointId)
  if (!point) return base
  const own = point.company
  const merged = { ...emptyCompany() }
  for (const key of Object.keys(merged) as Array<keyof CompanyInfo>) {
    merged[key] = own[key] || base[key]
  }
  return merged
}

// Порядковый номер кассовой смены точки. ККТ-смена в эмуляторе повторяет
// смену CRM: так реквизиты в чеке не расходятся с кассовым отчётом.
function shiftNumberFor(db: DatabaseSync, pointId: string, at: string): string {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM cash_shifts WHERE point_id = ? AND opened_at <= ?')
    .get(pointId, at) as Row | undefined
  return String(Math.max(0, num(row?.count)))
}

// ----- чтение устройств -----

const DEVICE_SELECT = `
  SELECT d.*, p.name AS point_name,
    (SELECT COUNT(*) FROM fiscal_receipts r WHERE r.device_id = d.id) AS receipts_count,
    (SELECT COUNT(*) FROM fiscal_receipts r WHERE r.device_id = d.id AND r.status = 'failed') AS failed_count,
    (SELECT MAX(r.printed_at) FROM fiscal_receipts r WHERE r.device_id = d.id AND r.status = 'printed') AS last_printed_at
  FROM fiscal_devices d
  JOIN points p ON p.id = d.point_id
`

function deviceKind(value: unknown): FiscalDeviceKind {
  return value === 'cloud' || value === 'agent' || value === 'browser' ? value : 'emulator'
}

// Настройки веб-сервера АТОЛ. Адрес локальный, секретов нет: значение можно
// отдавать клиенту, чтобы браузер кассира сам собрал чек. Префикс /api/v2 не
// указывается — клиент сам определяет версию API (старый WEB-сервер или v2).
export const DEFAULT_PRINT_URL = 'http://127.0.0.1:16732'

const TAXATION_TYPES: readonly FiscalTaxationType[] = [
  'osn',
  'usnIncome',
  'usnIncomeOutcome',
  'esn',
  'patent',
]
const VAT_TYPES: readonly FiscalVatType[] = [
  'none',
  'vat0',
  'vat5',
  'vat7',
  'vat10',
  'vat20',
  'vat105',
  'vat107',
  'vat110',
  'vat120',
]
const PAYMENT_OBJECTS: readonly FiscalPaymentObject[] = ['commodity', 'service', 'work']
const PAYMENT_METHODS: readonly FiscalPaymentMethod[] = [
  'fullPayment',
  'prepayment',
  'advance',
  'fullSettlement',
  'partialSettlement',
  'credit',
  'creditPayment',
]

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}

export function defaultPrintSettings(): FiscalPrintSettings {
  return {
    url: DEFAULT_PRINT_URL,
    deviceId: '',
    cashier: '',
    taxationType: 'usnIncome',
    vatType: 'none',
    paymentObject: 'commodity',
    paymentMethod: 'fullPayment',
    timeoutMs: 45_000,
  }
}

// Адрес веб-сервера хранится без завершающего слэша: пути добавляются как
// «/requests». Пустое значение означает локальный порт по умолчанию.
function printSettingsFromRaw(raw: unknown): FiscalPrintSettings {
  const base = defaultPrintSettings()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const value = raw as Record<string, unknown>
  const url = str(value.url).trim().replace(/\/+$/, '')
  const timeout = Math.floor(num(value.timeoutMs))
  return {
    url: url || base.url,
    deviceId: str(value.deviceId).trim().slice(0, 64),
    cashier: str(value.cashier).trim().slice(0, 100),
    taxationType: oneOf(value.taxationType, TAXATION_TYPES, base.taxationType),
    vatType: oneOf(value.vatType, VAT_TYPES, base.vatType),
    paymentObject: oneOf(value.paymentObject, PAYMENT_OBJECTS, base.paymentObject),
    paymentMethod: oneOf(value.paymentMethod, PAYMENT_METHODS, base.paymentMethod),
    timeoutMs: timeout >= 5_000 && timeout <= 120_000 ? timeout : base.timeoutMs,
  }
}

function parseSettings(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

// Печать из браузера доступна только в режиме browser: для остальных
// провайдеров настройки не нужны, но отдаются с дефолтами — клиент не
// должен проверять kind перед чтением.
function printSettingsForRow(row: Row): FiscalPrintSettings {
  const parsed = parseSettings(row.settings)
  return printSettingsFromRaw(parsed.print ?? parsed)
}


function mapDeviceRow(row: Row): FiscalDevice {
  return {
    id: str(row.id),
    pointId: str(row.point_id),
    pointName: str(row.point_name),
    kind: deviceKind(row.kind),
    name: str(row.name),
    model: str(row.model),
    serial: str(row.serial),
    fnNumber: str(row.fn_number),
    fnEndDate: str(row.fn_end_date),
    active: Number(row.active) === 1,
    createdAt: str(row.created_at),
    printSettings: printSettingsForRow(row),
    receiptsCount: num(row.receipts_count),
    failedCount: num(row.failed_count),
    lastPrintedAt: str(row.last_printed_at) || null,
  }
}

export function listFiscalDevices(db: DatabaseSync, pointIds: string[]): FiscalDevice[] {
  if (pointIds.length === 0) return []
  const placeholders = pointIds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `${DEVICE_SELECT} WHERE d.point_id IN (${placeholders}) ORDER BY p.name ASC, d.created_at ASC`,
    )
    .all(...pointIds) as Row[]
  return rows.map(mapDeviceRow)
}

export function getFiscalDevice(db: DatabaseSync, id: string): FiscalDevice | null {
  const row = db.prepare(`${DEVICE_SELECT} WHERE d.id = ?`).get(id) as Row | undefined
  return row ? mapDeviceRow(row) : null
}

function requireFiscalDevice(db: DatabaseSync, id: string): FiscalDevice {
  const device = getFiscalDevice(db, id)
  if (!device) throw notFound('Фискальное устройство не найдено')
  return device
}

// Устройство точки для чека. Активное в приоритете; если все отключены,
// возвращается отключённое — тогда чек попадёт в журнал со статусом failed,
// и продажа не останется без фискального документа незаметно.
export function deviceForPoint(db: DatabaseSync, pointId: string): FiscalDevice | null {
  const row = db
    .prepare(
      `${DEVICE_SELECT} WHERE d.point_id = ? ORDER BY d.active DESC, d.created_at ASC LIMIT 1`,
    )
    .get(pointId) as Row | undefined
  return row ? mapDeviceRow(row) : null
}

// ----- управление устройствами -----

export interface FiscalDeviceInput {
  pointId: string
  kind?: unknown
  name?: unknown
  model?: unknown
  serial?: unknown
  fnNumber?: unknown
  fnEndDate?: unknown
  active?: unknown
  settings?: unknown
}

function deviceKindInput(value: unknown): FiscalDeviceKind {
  if (value === undefined || value === 'emulator') return 'emulator'
  if (value === 'browser') return 'browser'
  if (value === 'cloud' || value === 'agent') {
    throw badRequest('Этот способ печати ещё не подключён — выберите эмулятор или веб-сервер АТОЛ')
  }
  throw badRequest('Неизвестный способ печати')
}

// Дата окончания ФН необязательна, но если указана — только как дата.
function fnEndDateInput(value: unknown): string {
  const text = optionalString(value, 10)
  if (!text) return ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw badRequest('Срок ФН укажите в формате ГГГГ-ММ-ДД')
  }
  return text
}

function settingsInput(value: unknown, kind: FiscalDeviceKind = 'emulator'): string {
  if (value === undefined) return '{}'
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '{}'
  // Для браузерного режима храним только нормализованный блок печати:
  // лишние поля не должны попадать в ответ клиенту.
  if (kind === 'browser') {
    return JSON.stringify({ print: printSettingsFromRaw(value) })
  }
  return JSON.stringify(value)
}

export function createFiscalDevice(db: DatabaseSync, input: FiscalDeviceInput): FiscalDevice {
  const point = getPoint(db, input.pointId)
  if (!point) throw badRequest('Торговая точка не найдена')
  if (!point.active) throw badRequest('Точка в архиве — подключите ККТ на действующей точке')
  const id = uid()
  const createdAt = nowIso()
  const kind = deviceKindInput(input.kind)
  db.prepare(
    `INSERT INTO fiscal_devices
       (id, point_id, kind, name, model, serial, fn_number, fn_end_date, settings, active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    point.id,
    kind,
    requireString(input.name, 'Название устройства', 100),
    optionalString(input.model, 100),
    optionalString(input.serial, 60),
    optionalString(input.fnNumber, 40),
    fnEndDateInput(input.fnEndDate),
    settingsInput(input.settings, kind),
    1,
    createdAt,
  )
  return requireFiscalDevice(db, id)
}

// Точка устройства не меняется: чеки уже связаны с точкой через устройство,
// перенос исказил бы историю. Для другой точки заводят новое устройство.
export function updateFiscalDevice(
  db: DatabaseSync,
  id: string,
  input: FiscalDeviceInput,
): FiscalDevice {
  const current = requireFiscalDevice(db, id)
  const name =
    input.name === undefined ? current.name : requireString(input.name, 'Название устройства', 100)
  const active = typeof input.active === 'boolean' ? input.active : current.active
  const settings =
    input.settings === undefined ? null : settingsInput(input.settings, current.kind)
  db.prepare(
    `UPDATE fiscal_devices
     SET name = ?, model = ?, serial = ?, fn_number = ?, fn_end_date = ?,
         settings = COALESCE(?, settings), active = ?
     WHERE id = ?`,
  ).run(
    name,
    input.model === undefined ? current.model : optionalString(input.model, 100),
    input.serial === undefined ? current.serial : optionalString(input.serial, 60),
    input.fnNumber === undefined ? current.fnNumber : optionalString(input.fnNumber, 40),
    input.fnEndDate === undefined ? current.fnEndDate : fnEndDateInput(input.fnEndDate),
    settings,
    active ? 1 : 0,
    current.id,
  )
  return requireFiscalDevice(db, current.id)
}

// Удалять можно только устройство без чеков. Иначе — отключение: история
// фискальных документов должна остаться, её нельзя стирать вместе с ККТ.
export function deleteFiscalDevice(db: DatabaseSync, id: string): void {
  const device = requireFiscalDevice(db, id)
  if (device.receiptsCount > 0) {
    throw badRequest('По устройству уже есть чеки — отключите его, чтобы сохранить историю')
  }
  db.prepare('DELETE FROM fiscal_devices WHERE id = ?').run(device.id)
}

// ----- чеки -----

const RECEIPT_SELECT = `
  SELECT r.*, d.name AS device_name, d.kind AS device_kind, d.point_id AS point_id
  FROM fiscal_receipts r
  JOIN fiscal_devices d ON d.id = r.device_id
`

function receiptType(value: unknown): FiscalReceiptType {
  return value === 'refund' || value === 'test' || value === 'z_report' || value === 'copy'
    ? value
    : 'sale'
}

function receiptStatus(value: unknown): FiscalReceiptStatus {
  return value === 'printed' || value === 'failed' || value === 'skipped' ? value : 'queued'
}

function deviceKindValue(value: unknown): FiscalDeviceKind {
  return value === 'cloud' || value === 'agent' || value === 'browser' ? value : 'emulator'
}

function mapReceiptRow(row: Row): FiscalReceipt {
  return {
    id: str(row.id),
    saleId: str(row.sale_id) || null,
    returnId: str(row.return_id) || null,
    shiftId: str(row.shift_id) || null,
    deviceId: str(row.device_id),
    deviceName: str(row.device_name) || 'ККТ',
    deviceKind: deviceKindValue(row.device_kind),
    type: receiptType(row.type),
    status: receiptStatus(row.status),
    total: num(row.total),
    fdNumber: str(row.fd_number),
    fiscalSign: str(row.fiscal_sign),
    shiftNumber: str(row.shift_number),
    printedAt: str(row.printed_at) || null,
    error: str(row.error),
    attempts: num(row.attempts),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  }
}

export function getFiscalReceipt(db: DatabaseSync, id: string): FiscalReceipt | null {
  const row = db.prepare(`${RECEIPT_SELECT} WHERE r.id = ?`).get(id) as Row | undefined
  return row ? mapReceiptRow(row) : null
}

// История чеков по продаже: нужна карточке заказа и печатной форме, чтобы
// показать реквизиты и предложить повтор после ошибки.
export function listSaleReceipts(db: DatabaseSync, saleId: string): FiscalReceipt[] {
  const rows = db
    .prepare(`${RECEIPT_SELECT} WHERE r.sale_id = ? ORDER BY r.created_at DESC, r.rowid DESC`)
    .all(saleId) as Row[]
  return rows.map(mapReceiptRow)
}

export interface FiscalReceiptFilter {
  pointIds: string[]
  deviceId?: string
  saleId?: string
  // Чеки кассовой смены: продажи, возвраты и Z-отчёт закрытия.
  shiftId?: string
  limit?: number
}

export function listFiscalReceipts(
  db: DatabaseSync,
  filter: FiscalReceiptFilter,
): FiscalReceipt[] {
  if (filter.pointIds.length === 0) return []
  const placeholders = filter.pointIds.map(() => '?').join(', ')
  const where = [`d.point_id IN (${placeholders})`]
  const params: Array<string | number> = [...filter.pointIds]
  if (filter.deviceId) {
    where.push('r.device_id = ?')
    params.push(filter.deviceId)
  }
  if (filter.saleId) {
    where.push('r.sale_id = ?')
    params.push(filter.saleId)
  }
  if (filter.shiftId) {
    where.push('r.shift_id = ?')
    params.push(filter.shiftId)
  }
  const limit = Math.min(200, Math.max(1, Math.floor(filter.limit ?? 50)))
  params.push(limit)
  const rows = db
    .prepare(
      `${RECEIPT_SELECT} WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`,
    )
    .all(...params) as Row[]
  return rows.map(mapReceiptRow)
}


// ----- очередь и печать -----

interface ReceiptInsert {
  saleId: string | null
  returnId: string | null
  deviceId: string
  type: FiscalReceiptType
  total: number
  payload: FiscalReceiptPayload
  shiftId?: string | null
}

function operationOf(value: unknown, fallback: FiscalOperation): FiscalOperation {
  return value === 'sale' || value === 'refund' || value === 'z_report' || value === 'test'
    ? value
    : fallback
}

// Тип чека и операция ККТ совпадают не всегда: копия печатается как исходный
// расчёт, поэтому для copy операция берётся из сохранённого payload.
function operationForType(type: FiscalReceiptType): FiscalOperation {
  if (type === 'refund') return 'refund'
  if (type === 'z_report') return 'z_report'
  if (type === 'test') return 'test'
  return 'sale'
}

function emptyPayload(operation: FiscalOperation = 'sale'): FiscalReceiptPayload {
  return {
    saleNumber: '',
    saleDate: '',
    pointName: '',
    company: emptyCompany(),
    cashier: '',
    customer: '',
    items: [],
    payments: [],
    total: 0,
    operation,
  }
}

function parsePayload(
  raw: unknown,
  fallback: FiscalOperation = 'sale',
): FiscalReceiptPayload {
  if (typeof raw !== 'string' || !raw) return emptyPayload(fallback)
  try {
    const parsed = JSON.parse(raw) as Partial<FiscalReceiptPayload>
    return {
      ...emptyPayload(fallback),
      ...parsed,
      company: { ...emptyCompany(), ...(parsed.company ?? {}) },
      items: Array.isArray(parsed.items) ? parsed.items : [],
      payments: Array.isArray(parsed.payments) ? parsed.payments : [],
      operation: operationOf(parsed.operation, fallback),
    }
  } catch {
    return emptyPayload(fallback)
  }
}

function insertReceipt(db: DatabaseSync, input: ReceiptInsert): string {
  const id = uid()
  const createdAt = nowIso()
  db.prepare(
    `INSERT INTO fiscal_receipts
       (id, sale_id, return_id, shift_id, device_id, type, status, total, payload, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
  ).run(
    id,
    input.saleId,
    input.returnId,
    input.shiftId ?? null,
    input.deviceId,
    input.type,
    input.total,
    JSON.stringify(input.payload),
    createdAt,
    createdAt,
  )
  return id
}

function saleRowForReceipt(db: DatabaseSync, saleId: string): Row | undefined {
  return db
    .prepare(
      `SELECT s.id, s.total, s.paid_cash, s.paid_card, s.customer_name,
              s.document_id, d.number AS sale_number, d.date AS sale_date,
              COALESCE(u.name, '') AS author_name,
              (SELECT sp.shift_id FROM sale_payments sp
                WHERE sp.sale_id = s.id AND sp.shift_id IS NOT NULL
                ORDER BY sp.created_at DESC LIMIT 1) AS shift_id,
              w.point_id AS point_id, p.name AS point_name
       FROM sales s
       JOIN documents d ON d.id = s.document_id
       LEFT JOIN warehouses w ON w.id = d.from_warehouse_id
       LEFT JOIN points p ON p.id = w.point_id
       LEFT JOIN users u ON u.id = s.author_id
       WHERE s.id = ?`,
    )
    .get(saleId) as Row | undefined
}

function buildSalePayload(db: DatabaseSync, sale: Row): FiscalReceiptPayload {
  const lines = db
    .prepare(
      `SELECT name, unit, qty, price FROM document_items
       WHERE document_id = ? ORDER BY rowid ASC`,
    )
    .all(str(sale.document_id)) as Row[]
  const payments: FiscalPaymentLine[] = []
  const cash = num(sale.paid_cash)
  const card = num(sale.paid_card)
  if (cash > 0) payments.push({ method: 'cash', amount: cash })
  if (card > 0) payments.push({ method: 'card', amount: card })
  return {
    saleNumber: str(sale.sale_number),
    saleDate: str(sale.sale_date),
    pointName: str(sale.point_name),
    company: companyForPoint(db, str(sale.point_id)),
    cashier: str(sale.author_name),
    customer: str(sale.customer_name),
    items: lines.map((line) => ({
      name: str(line.name),
      unit: str(line.unit) || 'шт',
      qty: num(line.qty),
      price: num(line.price),
      sum: num(line.qty) * num(line.price),
    })),
    payments,
    total: num(sale.total),
    operation: 'sale',
  }
}

// Чек продажи ставится в очередь при проведении заказа. Печать выполняется
// отдельно, после коммита продажи (drainFiscalQueue): сетевой провайдер может
// отвечать секундами, а держать транзакцию SQLite открытой нельзя. Ошибка
// фискализации не должна отменять продажу: товар уже списан, деньги приняты,
// поэтому функция никогда не бросает исключение — проблема останется в журнале.
// Фискализация включается и выключается в настройках CRM. Когда режим
// выключен, продажи, возвраты и закрытие смены работают как обычно, но чеки в
// очередь не ставятся: CRM ведёт только учёт. Проверка живёт здесь, рядом с
// очередью, чтобы её нельзя было обойти через любой экран.
export function isFiscalEnabled(db: DatabaseSync): boolean {
  return getAppSettings(db).fiscalEnabled
}

export function assertFiscalEnabled(db: DatabaseSync): void {
  if (isFiscalEnabled(db)) return
  throw badRequest(
    'Фискализация выключена в настройках CRM. Включите режим «Печатать фискальные чеки», ' +
      'когда ККТ настроена и готова к работе.',
  )
}

// При выключении режима незавершённые чеки не должны висеть в очереди: они
// помечаются как «без чека», и это видно в журнале оборудования. Вернуть чек в
// очередь можно повторной печатью после включения режима.
export function markQueuedReceiptsSkipped(db: DatabaseSync, reason: string): number {
  const result = db
    .prepare(
      `UPDATE fiscal_receipts
       SET status = 'skipped', error = ?, attempts = attempts + 1, updated_at = ?
       WHERE status = 'queued'`,
    )
    .run(reason, nowIso())
  return Number(result.changes ?? 0)
}

export function queueSaleReceipt(db: DatabaseSync, saleId: string): FiscalReceipt | null {
  if (!isFiscalEnabled(db)) return null
  let sale: Row | undefined
  try {
    sale = saleRowForReceipt(db, saleId)
  } catch (error) {
    console.error('[fiscal] не удалось прочитать продажу', error)
    return null
  }
  if (!sale) return null
  const pointId = str(sale.point_id)
  if (!pointId) return null
  const device = deviceForPoint(db, pointId)
  if (!device) return null
  // Один заказ — один чек продажи. Повторное проведение не создаёт дубль.
  const existing = db
    .prepare("SELECT id FROM fiscal_receipts WHERE sale_id = ? AND type = 'sale' LIMIT 1")
    .get(saleId) as Row | undefined
  if (existing) return getFiscalReceipt(db, str(existing.id))

  let payload: FiscalReceiptPayload
  try {
    payload = buildSalePayload(db, sale)
  } catch (error) {
    console.error('[fiscal] не удалось собрать чек', error)
    return null
  }
  let receiptId = ''
  try {
    receiptId = insertReceipt(db, {
      saleId,
      returnId: null,
      deviceId: device.id,
      type: 'sale',
      total: num(sale.total),
      payload,
      // Чек привязан к смене, в которой принята оплата: по этой связи
      // отчёт смены показывает все её фискальные документы.
      shiftId: str(sale.shift_id) || null,
    })
  } catch {
    return null
  }
  return getFiscalReceipt(db, receiptId)
}

function failReceipt(db: DatabaseSync, id: string, message: string): void {
  db.prepare(
    `UPDATE fiscal_receipts
     SET status = 'failed', error = ?, attempts = attempts + 1, updated_at = ?
     WHERE id = ?`,
  ).run(message.slice(0, 500), nowIso(), id)
}

// Порядковый номер чека на устройстве. Эмулятор печатает ФД начиная с 1001;
// для реального провайдера номер приходит от ККТ, счётчик служебный.
function nextSequence(db: DatabaseSync, deviceId: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(MAX(CAST(fd_number AS INTEGER)), 1000) AS max
       FROM fiscal_receipts WHERE device_id = ? AND fd_number <> ''`,
    )
    .get(deviceId) as Row | undefined
  return Math.max(0, num(row?.max) - 1000) + 1
}

// Чеки, отправленные асинхронному провайдеру и ещё не получившие ответ.
// Повторная обработка очереди не должна отправить тот же чек второй раз.
const IN_FLIGHT = new Set<string>()

interface PreparedPrint {
  provider: FiscalProvider
  context: FiscalPrintContext
}

// Переход к печати: проверка записи, устройства и провайдера. Ошибки
// фиксируются прямо в чеке — вызывающий получает актуальную запись.
function preparePrint(
  db: DatabaseSync,
  id: string,
): { ok: true; prepared: PreparedPrint } | { ok: false; receipt: FiscalReceipt | null } {
  const row = db.prepare(`${RECEIPT_SELECT} WHERE r.id = ?`).get(id) as Row | undefined
  if (!row) return { ok: false, receipt: null }
  if (receiptStatus(row.status) === 'printed') return { ok: false, receipt: mapReceiptRow(row) }

  const device = getFiscalDevice(db, str(row.device_id))
  if (!device) {
    failReceipt(db, id, 'Фискальное устройство не найдено')
    return { ok: false, receipt: getFiscalReceipt(db, id) }
  }
  if (!device.active) {
    failReceipt(db, id, 'Устройство отключено — включите его и повторите чек')
    return { ok: false, receipt: getFiscalReceipt(db, id) }
  }
  const provider = PROVIDERS[device.kind]
  if (!provider) {
    failReceipt(db, id, `Провайдер «${device.kind}» ещё не подключён`)
    return { ok: false, receipt: getFiscalReceipt(db, id) }
  }
  // Внешний провайдер (браузер) не печатает на сервере: чек остаётся в
  // очереди, пока клиент не вернёт реквизиты ККТ.
  if (provider.external) return { ok: false, receipt: mapReceiptRow(row) }
  return {
    ok: true,
    prepared: {
      provider,
      context: {
        device,
        receiptId: id,
        sequence: nextSequence(db, device.id),
        shiftNumber: shiftNumberFor(db, device.pointId, str(row.created_at)),
        payload: parsePayload(row.payload, operationForType(receiptType(row.type))),
        createdAt: nowIso(),
      },
    },
  }
}

function markPrinted(db: DatabaseSync, id: string, result: FiscalPrintResult): void {
  db.prepare(
    `UPDATE fiscal_receipts
     SET status = 'printed', fd_number = ?, fiscal_sign = ?, shift_number = ?,
         printed_at = ?, error = '', attempts = attempts + 1, updated_at = ?
     WHERE id = ?`,
  ).run(result.fdNumber, result.fiscalSign, result.shiftNumber, result.printedAt, nowIso(), id)
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'Не удалось напечатать чек'
}

// Печать одного чека. Возвращает актуальную запись; ошибка провайдера
// сохраняется в статусе failed, чтобы её было видно в интерфейсе и можно
// было повторить, не перепроводя продажу. Если провайдер отвечает промисом,
// чек остаётся queued, а результат записывается по завершении запроса.
export function processFiscalReceipt(db: DatabaseSync, id: string): FiscalReceipt | null {
  if (IN_FLIGHT.has(id)) return getFiscalReceipt(db, id)
  const prep = preparePrint(db, id)
  if (!prep.ok) return prep.receipt
  const { provider, context } = prep.prepared

  try {
    const outcome = provider.print(context)
    if (isPromise(outcome)) {
      IN_FLIGHT.add(id)
      void outcome
        .then((result) => markPrinted(db, id, result))
        .catch((error) => failReceipt(db, id, errorMessage(error)))
        .finally(() => IN_FLIGHT.delete(id))
      return getFiscalReceipt(db, id)
    }
    markPrinted(db, id, outcome)
  } catch (error) {
    failReceipt(db, id, errorMessage(error))
  }
  return getFiscalReceipt(db, id)
}

// То же самое, но с ожиданием ответа провайдера. Нужно тестам и ручной
// обработке очереди: после завершения чек гарантированно в статусе printed
// или failed.
export async function processFiscalReceiptAsync(
  db: DatabaseSync,
  id: string,
): Promise<FiscalReceipt | null> {
  if (IN_FLIGHT.has(id)) return getFiscalReceipt(db, id)
  const prep = preparePrint(db, id)
  if (!prep.ok) return prep.receipt
  const { provider, context } = prep.prepared

  IN_FLIGHT.add(id)
  try {
    const outcome = provider.print(context)
    markPrinted(db, id, isPromise(outcome) ? await outcome : outcome)
  } catch (error) {
    failReceipt(db, id, errorMessage(error))
  } finally {
    IN_FLIGHT.delete(id)
  }
  return getFiscalReceipt(db, id)
}

function pendingReceiptIds(db: DatabaseSync, limit: number): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM fiscal_receipts WHERE status = 'queued'
       ORDER BY created_at ASC, rowid ASC LIMIT ?`,
    )
    .all(Math.max(1, Math.floor(limit))) as Row[]
  return rows.map((row) => str(row.id)).filter((id) => !IN_FLIGHT.has(id))
}

// Обработка очереди после коммита продажи, возврата или закрытия смены.
// Вызывать только вне транзакции: сетевой провайдер может отвечать долго.
export function drainFiscalQueue(db: DatabaseSync, limit = 50): void {
  for (const id of pendingReceiptIds(db, limit)) processFiscalReceipt(db, id)
}

// Обработка очереди с ожиданием — для тестов и ручной кнопки в интерфейсе.
export async function flushFiscalQueue(db: DatabaseSync, limit = 50): Promise<void> {
  for (const id of pendingReceiptIds(db, limit)) {
    await processFiscalReceiptAsync(db, id)
  }
}

// Тестовая печать — служебный чек без денег. Нужна, чтобы проверить связь
// с ККТ до первой продажи; в журнале она помечена типом test.
export function printTestFiscalReceipt(db: DatabaseSync, deviceId: string): FiscalReceipt {
  assertFiscalEnabled(db)
  const device = requireFiscalDevice(db, deviceId)
  if (!device.active) throw badRequest('Устройство отключено — включите его перед тестом')
  if (device.kind === 'browser') {
    throw badRequest(
      'В браузерном режиме тестовый чек не печатается — проверьте связь с веб-сервером АТОЛ',
    )
  }
  const createdAt = nowIso()
  const id = insertReceipt(db, {
    saleId: null,
    returnId: null,
    deviceId: device.id,
    type: 'test',
    total: 0,
    payload: {
      ...emptyPayload('test'),
      saleDate: createdAt,
      pointName: device.pointName,
      company: companyForPoint(db, device.pointId),
    },
  })
  const receipt = processFiscalReceipt(db, id)
  if (!receipt) throw badRequest('Не удалось создать тестовый чек')
  return receipt
}

// Повтор несостоявшегося чека. Уже зарегистрированный чек повторять нельзя:
// это создало бы второй фискальный документ на тот же расчёт.
export function retryFiscalReceipt(db: DatabaseSync, id: string): FiscalReceipt {
  const receipt = getFiscalReceipt(db, id)
  if (!receipt) throw notFound('Фискальный чек не найден')
  if (receipt.status === 'printed') {
    throw badRequest('Чек уже зарегистрирован в ККТ — повтор не нужен')
  }
  db.prepare(
    "UPDATE fiscal_receipts SET status = 'queued', error = '', updated_at = ? WHERE id = ?",
  ).run(nowIso(), id)
  const updated = processFiscalReceipt(db, id)
  if (!updated) throw badRequest('Не удалось повторить печать чека')
  return updated
}


// ----- чек возврата -----

function returnRowForReceipt(db: DatabaseSync, returnId: string): Row | undefined {
  return db
    .prepare(
      `SELECT r.id, r.sale_id, r.document_id, r.refund_method, r.returned_total,
              r.refund_total, r.shift_id, r.created_at,
              d.number AS return_number, d.date AS return_date,
              COALESCE(u.name, '') AS author_name,
              w.point_id AS point_id, p.name AS point_name,
              COALESCE(s.customer_name, '') AS customer_name,
              COALESCE(sd.number, '') AS sale_number
       FROM sale_returns r
       JOIN documents d ON d.id = r.document_id
       LEFT JOIN users u ON u.id = r.author_id
       LEFT JOIN sales s ON s.id = r.sale_id
       LEFT JOIN documents sd ON sd.id = s.document_id
       LEFT JOIN warehouses w ON w.id = d.from_warehouse_id
       LEFT JOIN points p ON p.id = w.point_id
       WHERE r.id = ?`,
    )
    .get(returnId) as Row | undefined
}

// Позиции возврата печатаются положительными суммами: тип документа (refund)
// говорит ККТ, что это возврат прихода.
function buildRefundPayload(db: DatabaseSync, row: Row): FiscalReceiptPayload {
  const lines = db
    .prepare(
      `SELECT name, unit, qty, price FROM document_items
       WHERE document_id = ? ORDER BY rowid ASC`,
    )
    .all(str(row.document_id)) as Row[]
  const method = str(row.refund_method)
  const refundTotal = num(row.refund_total)
  const payments: FiscalPaymentLine[] = []
  if ((method === 'cash' || method === 'card') && refundTotal > 0) {
    payments.push({ method, amount: refundTotal })
  }
  return {
    saleNumber: str(row.return_number),
    saleDate: str(row.return_date),
    pointName: str(row.point_name),
    company: companyForPoint(db, str(row.point_id)),
    cashier: str(row.author_name),
    customer: str(row.customer_name),
    items: lines.map((line) => ({
      name: str(line.name),
      unit: str(line.unit) || 'шт',
      qty: num(line.qty),
      price: num(line.price),
      sum: num(line.qty) * num(line.price),
    })),
    payments,
    total: refundTotal,
    operation: 'refund',
  }
}

// Чек возврата ставится в очередь после оформления возврата. Как и чек
// продажи, он не печатается внутри транзакции: печать запускает вызывающий
// код после коммита. Один возврат — один фискальный документ.
export function queueRefundReceipt(db: DatabaseSync, returnId: string): FiscalReceipt | null {
  if (!isFiscalEnabled(db)) return null
  try {
    const row = returnRowForReceipt(db, returnId)
    if (!row) return null
    const pointId = str(row.point_id)
    if (!pointId) return null
    const device = deviceForPoint(db, pointId)
    if (!device) return null
    const existing = db
      .prepare("SELECT id FROM fiscal_receipts WHERE return_id = ? AND type = 'refund' LIMIT 1")
      .get(returnId) as Row | undefined
    if (existing) return getFiscalReceipt(db, str(existing.id))
    const id = insertReceipt(db, {
      saleId: str(row.sale_id) || null,
      returnId,
      shiftId: str(row.shift_id) || null,
      deviceId: device.id,
      type: 'refund',
      total: num(row.refund_total),
      payload: buildRefundPayload(db, row),
    })
    return getFiscalReceipt(db, id)
  } catch (error) {
    console.error('[fiscal] не удалось поставить чек возврата', error)
    return null
  }
}



// ----- Z-отчёт -----

function shiftRowForReceipt(db: DatabaseSync, shiftId: string): Row | undefined {
  return db
    .prepare(
      `SELECT cs.*, p.name AS point_name, COALESCE(u.name, '') AS closer_name,
              COALESCE(d.number, '') AS report_number, COALESCE(d.date, '') AS report_date
       FROM cash_shifts cs
       JOIN points p ON p.id = cs.point_id
       LEFT JOIN users u ON u.id = cs.closed_by
       LEFT JOIN documents d ON d.id = cs.report_document_id
       WHERE cs.id = ?`,
    )
    .get(shiftId) as Row | undefined
}

// Z-отчёт печатается один раз на закрытую смену. Повторно закрыть ту же смену
// нельзя, но защита от дубля остаётся: это фискальный документ.
export function queueZReportReceipt(db: DatabaseSync, shiftId: string): FiscalReceipt | null {
  if (!isFiscalEnabled(db)) return null
  try {
    const row = shiftRowForReceipt(db, shiftId)
    if (!row) return null
    if (str(row.status) !== 'closed') return null
    const pointId = str(row.point_id)
    const device = deviceForPoint(db, pointId)
    if (!device) return null
    const existing = db
      .prepare("SELECT id FROM fiscal_receipts WHERE shift_id = ? AND type = 'z_report' LIMIT 1")
      .get(shiftId) as Row | undefined
    if (existing) return getFiscalReceipt(db, str(existing.id))

    const totals: FiscalZReportTotals = {
      shiftId,
      openedAt: str(row.opened_at),
      closedAt: str(row.closed_at),
      salesTotal: num(row.total_sales),
      returnsTotal: num(row.total_returns),
      cashTotal: num(row.cash_sales),
      cardTotal: num(row.card_sales),
      cashRefunds: num(row.cash_refunds),
      cardRefunds: num(row.card_refunds),
      expectedCash: num(row.expected_cash),
      actualCash: row.actual_cash === null ? null : num(row.actual_cash),
      discrepancyCash: row.discrepancy_cash === null ? null : num(row.discrepancy_cash),
    }
    const total = Math.round((totals.salesTotal - totals.returnsTotal) * 100) / 100
    const id = insertReceipt(db, {
      saleId: null,
      returnId: null,
      shiftId,
      deviceId: device.id,
      type: 'z_report',
      total,
      payload: {
        ...emptyPayload('z_report'),
        saleNumber: str(row.report_number),
        saleDate: str(row.report_date) || str(row.closed_at),
        pointName: str(row.point_name),
        company: companyForPoint(db, pointId),
        cashier: str(row.closer_name),
        total,
        zReport: totals,
      },
    })
    return getFiscalReceipt(db, id)
  } catch (error) {
    console.error('[fiscal] не удалось поставить Z-отчёт', error)
    return null
  }
}

// ----- копия чека -----

// Копия печатается по уже зарегистрированному чеку: новый ФД, но тот же
// расчёт. Для незарегистрированного чека копия бессмысленна — нужен повтор.
export function queueReceiptCopy(db: DatabaseSync, receiptId: string): FiscalReceipt {
  assertFiscalEnabled(db)
  const source = getFiscalReceipt(db, receiptId)
  if (!source) throw notFound('Фискальный чек не найден')
  if (source.status !== 'printed') {
    throw badRequest('Копия возможна только для зарегистрированного чека')
  }
  if (source.type === 'test') {
    throw badRequest('Тестовый чек не копируется — напечатайте новый тест')
  }
  const row = db.prepare('SELECT payload FROM fiscal_receipts WHERE id = ?').get(receiptId) as
    | Row
    | undefined
  const id = insertReceipt(db, {
    saleId: source.saleId,
    returnId: source.returnId,
    shiftId: source.shiftId,
    deviceId: source.deviceId,
    type: 'copy',
    total: source.total,
    payload: parsePayload(row?.payload, operationForType(source.type)),
  })
  const receipt = processFiscalReceipt(db, id)
  if (!receipt) throw badRequest('Не удалось напечатать копию чека')
  return receipt
}


// ----- предупреждения -----

const QUEUE_STUCK_MS = 15 * 60 * 1000
const FN_WARN_DAYS = 45

function daysUntil(date: string): number | null {
  const end = new Date(`${date}T23:59:59`).getTime()
  if (!Number.isFinite(end)) return null
  return Math.ceil((end - Date.now()) / 86_400_000)
}

// Сводка проблем оборудования. Считается на сервере, чтобы правило «ФН
// истекает» и «очередь зависла» не расходилось между экранами.
export function fiscalAlerts(db: DatabaseSync, pointIds: string[]): FiscalAlert[] {
  if (pointIds.length === 0) return []
  const placeholders = pointIds.map(() => '?').join(', ')
  const devices = db
    .prepare(
      `SELECT d.id, d.name, d.point_id, d.active, d.fn_end_date, p.name AS point_name
       FROM fiscal_devices d
       JOIN points p ON p.id = d.point_id
       WHERE d.point_id IN (${placeholders})
       ORDER BY p.name ASC, d.created_at ASC`,
    )
    .all(...pointIds) as Row[]

  const alerts: FiscalAlert[] = []
  for (const row of devices) {
    const base = {
      pointId: str(row.point_id),
      pointName: str(row.point_name),
      deviceId: str(row.id),
      deviceName: str(row.name),
    }

    if (Number(row.active) !== 1) {
      alerts.push({
        ...base,
        code: 'device_off',
        severity: 'warning',
        title: 'ККТ отключена',
        message: 'Продажи проходят, но чеки на этой точке не печатаются.',
        receiptId: null,
      })
    }

    const failed = db
      .prepare(
        `SELECT COUNT(*) AS count FROM fiscal_receipts
         WHERE device_id = ? AND status = 'failed'`,
      )
      .get(base.deviceId) as Row | undefined
    const failedCount = num(failed?.count)
    if (failedCount > 0) {
      const last = db
        .prepare(
          `SELECT id, error FROM fiscal_receipts
           WHERE device_id = ? AND status = 'failed'
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(base.deviceId) as Row | undefined
      alerts.push({
        ...base,
        code: 'failed_receipts',
        severity: 'error',
        title: `Чеков с ошибкой: ${failedCount}`,
        message: str(last?.error) || 'Откройте журнал и повторите печать.',
        receiptId: str(last?.id) || null,
      })
    }

    const queued = db
      .prepare(
        `SELECT id, created_at FROM fiscal_receipts
         WHERE device_id = ? AND status = 'queued'
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(base.deviceId) as Row | undefined
    if (queued) {
      const age = Date.now() - new Date(str(queued.created_at)).getTime()
      if (Number.isFinite(age) && age > QUEUE_STUCK_MS) {
        alerts.push({
          ...base,
          code: 'queue_stuck',
          severity: 'warning',
          title: 'Очередь чеков не проходит',
          message: 'Есть чек, который ждёт печати больше 15 минут. Проверьте связь с ККТ.',
          receiptId: str(queued.id) || null,
        })
      }
    }

    const fnEndDate = str(row.fn_end_date)
    if (fnEndDate) {
      const days = daysUntil(fnEndDate)
      if (days !== null && days < 0) {
        alerts.push({
          ...base,
          code: 'fn_expired',
          severity: 'error',
          title: 'Срок ФН истёк',
          message: `Фискальный накопитель просрочен ${Math.abs(days)} дн. назад — печать может остановиться.`,
          receiptId: null,
        })
      } else if (days !== null && days <= FN_WARN_DAYS) {
        alerts.push({
          ...base,
          code: 'fn_expiring',
          severity: 'warning',
          title: 'ФН скоро закончится',
          message: `До конца срока ФН осталось ${days} дн. Замените накопитель заранее.`,
          receiptId: null,
        })
      }
    }
  }

  const weight = (alert: FiscalAlert): number => (alert.severity === 'error' ? 0 : 1)
  return alerts.sort((a, b) => weight(a) - weight(b) || a.pointName.localeCompare(b.pointName))
}

// ----- печать из браузера -----

// Данные для печати на локальном веб-сервере АТОЛ. Сервер отдаёт снимок
// чека и настройки устройства: клиент не запрашивает ККТ сам и не может
// подменить суммы — он печатает ровно то, что сохранено при расчёте.
export function receiptPrintData(db: DatabaseSync, id: string): FiscalReceiptPrintData {
  const row = db.prepare(`${RECEIPT_SELECT} WHERE r.id = ?`).get(id) as Row | undefined
  if (!row) throw notFound('Фискальный чек не найден')
  const receipt = mapReceiptRow(row)
  if (receipt.status === 'printed') throw badRequest('Чек уже зарегистрирован в ККТ')
  if (receipt.status === 'skipped') {
    throw badRequest('Чек отмечен как «без чека» — печать недоступна, создайте копию вручную')
  }
  const device = getFiscalDevice(db, receipt.deviceId)
  if (!device) throw notFound('Фискальное устройство не найдено')
  return {
    receipt,
    device,
    payload: parsePayload(row.payload, operationForType(receipt.type)),
  }
}

export interface FiscalPrintedInput {
  fdNumber: unknown
  fiscalSign: unknown
  shiftNumber?: unknown
  printedAt?: unknown
}

// ФД и ФПД ККТ возвращает числами, а в базе они хранятся строками: принимаем
// оба варианта, чтобы клиент не зависел от типа поля в ответе АТОЛ.
function refString(value: unknown, label: string, max: number): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return requireString(value, label, max)
}

// Браузер вернул реквизиты ККТ. Это единственный путь отметить чек
// напечатанным в режиме browser: сервер сам ККТ не опрашивает.
export function markReceiptPrinted(
  db: DatabaseSync,
  id: string,
  input: FiscalPrintedInput,
): FiscalReceipt {
  const receipt = getFiscalReceipt(db, id)
  if (!receipt) throw notFound('Фискальный чек не найден')
  if (receipt.status === 'printed') {
    throw badRequest('Чек уже зарегистрирован в ККТ — повтор не нужен')
  }
  const fdNumber = refString(input.fdNumber, 'Номер фискального документа', 32)
  const fiscalSign = refString(input.fiscalSign, 'Фискальный признак', 32)
  const shiftNumber =
    (typeof input.shiftNumber === 'number' && Number.isFinite(input.shiftNumber)
      ? String(input.shiftNumber)
      : optionalString(input.shiftNumber, 16)) || receipt.shiftNumber
  const rawPrintedAt = optionalString(input.printedAt, 40)
  const printedAt =
    rawPrintedAt && Number.isFinite(new Date(rawPrintedAt).getTime()) ? rawPrintedAt : nowIso()
  markPrinted(db, id, { fdNumber, fiscalSign, shiftNumber, printedAt })
  return getFiscalReceipt(db, id) as FiscalReceipt
}

// «Закрыть без чека»: продажа уже проведена, но покупателю чек не выдали
// (нет бумаги, ККТ недоступна). Документ остаётся в журнале как skipped,
// чтобы расхождение было видно, а очередь не висела вечно.
export function skipFiscalReceipt(db: DatabaseSync, id: string, reason?: unknown): FiscalReceipt {
  const receipt = getFiscalReceipt(db, id)
  if (!receipt) throw notFound('Фискальный чек не найден')
  if (receipt.status === 'printed') {
    throw badRequest('Напечатанный чек нельзя закрыть без чека — используйте копию')
  }
  const text = optionalString(reason, 200) || 'Чек не напечатан: закрыто вручную'
  db.prepare(
    `UPDATE fiscal_receipts
     SET status = 'skipped', error = ?, attempts = attempts + 1, updated_at = ?
     WHERE id = ?`,
  ).run(text, nowIso(), id)
  return getFiscalReceipt(db, id) as FiscalReceipt
}

