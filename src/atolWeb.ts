import type {
  FiscalLine,
  FiscalPaymentLine,
  FiscalPrintSettings,
  FiscalReceiptPayload,
  FiscalTaxationType,
} from '../shared/types.js'

// Клиент веб-сервера АТОЛ ДТО 10. Печать идёт из браузера кассира: сервер CRM
// стоит на VPS и не видит 127.0.0.1 кассы, поэтому задание в очередь ККТ ставит
// вкладка CRM, открытая на компьютере с кассой.
//
// У веб-сервера две версии HTTP API:
//  - legacy — «АТОЛ ДТО 10 WEB-сервер» 10.3–10.9.5, база http://127.0.0.1:16732,
//    пути /requests и /stat/requests, задания sell / sellReturn / openShift /
//    closeShift / getDeviceStatus / getShiftStatus, ответ
//    results[0] = { status, errorCode, errorDescription, result, fiscalParams };
//  - v2 — новый сервер с префиксом /api/v2 (serverInfo, requests, operations).
//
// Режим определяется сам: сначала пробуем /stat/requests, затем
// /api/v2/serverInfo. В настройках адрес указывается без /api/v2 — суффикс
// добавляется автоматически, если сервер его требует.

export class AtolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AtolError'
  }
}

// Ответ веб-сервера. У legacy-сервера ошибка лежит в errorCode/errorDescription,
// у v2 — в error.code/error.description; читаем оба варианта. Реквизиты чека
// приходят в result.fiscalParams (у части версий — прямо в result).
interface AtolOperationResult {
  status?: string
  error?: { code?: number; description?: string; message?: string }
  errorCode?: number
  errorDescription?: string
  result?: Record<string, unknown> | null
  fiscalParams?: Record<string, unknown> | null
}

interface AtolResponse {
  results?: AtolOperationResult[]
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function createUuid(): string {
  // crypto.randomUUID есть во всех браузерах, поддерживаемых CRM; fallback
  // оставлен для очень старых движков и тестового окружения.
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0
    const value = char === 'x' ? random : (random & 0x3) | 0x8
    return value.toString(16)
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Коды единиц измерения АТОЛ. Неизвестная единица печатается как «штука»:
// иначе ККТ отклонит чек из-за недопустимого значения.
const UNIT_CODES: Record<string, string> = {
  шт: 'piece',
  штук: 'piece',
  кг: 'kilogram',
  г: 'gram',
  гр: 'gram',
  т: 'ton',
  тонна: 'ton',
  л: 'liter',
  литр: 'liter',
  мл: 'milliliter',
  м: 'meter',
  метр: 'meter',
  см: 'centimeter',
  км: 'kilometer',
  м2: 'squareMeter',
  м3: 'cubicMeter',
  час: 'hour',
  мин: 'minute',
  день: 'day',
  месяц: 'month',
  год: 'year',
  упак: 'package',
  уп: 'package',
  пач: 'pack',
  пачка: 'pack',
  услуга: 'service',
}

export function atolUnitCode(unit: string): string {
  const key = unit.trim().toLowerCase()
  return UNIT_CODES[key] ?? 'piece'
}

// Настройки по умолчанию для нового устройства. Должны совпадать с тем, что
// отдаёт сервер, если в settings устройства ещё ничего нет. Адрес — база
// веб-сервера без /api/v2: так он работает и со старым, и с новым API.
export function defaultAtolSettings(): FiscalPrintSettings {
  return {
    url: 'http://127.0.0.1:16732',
    deviceId: '',
    cashier: '',
    taxationType: 'usnIncome',
    vatType: 'none',
    paymentObject: 'commodity',
    paymentMethod: 'fullPayment',
    timeoutMs: 45_000,
  }
}

function atolPayments(
  lines: FiscalPaymentLine[],
  total: number,
): Array<{ type: string; sum: number }> {
  const payments = lines
    .filter((line) => round2(line.amount) > 0)
    .map((line) => ({
      type: line.method === 'cash' ? 'cash' : 'electronically',
      sum: round2(line.amount),
    }))
  // Возврат без денег (обмен товара) приходит без способа оплаты. ККТ требует
  // закрыть сумму платежа, поэтому подставляем наличные — иначе чек не
  // напечатается вовсе.
  if (payments.length === 0 && round2(total) > 0) {
    payments.push({ type: 'cash', sum: round2(total) })
  }
  return payments
}

// Позиция чека в формате ДТО 10: сумма позиции называется amount, а НДС
// задаётся объектом tax. Поля sum/vat ККТ не понимает и печатает чек без
// суммы либо отклоняет его, поэтому имена строго по протоколу.
function atolItems(
  settings: FiscalPrintSettings,
  lines: FiscalLine[],
): Array<Record<string, unknown>> {
  return lines
    .filter((line) => round2(line.sum) > 0 || line.qty > 0)
    .map((line) => ({
      type: 'position',
      name: line.name.slice(0, 128),
      price: round2(line.price),
      quantity: round2(line.qty),
      amount: round2(line.sum),
      measurementUnit: atolUnitCode(line.unit),
      paymentMethod: settings.paymentMethod,
      paymentObject: settings.paymentObject,
      tax: { type: settings.vatType },
    }))
}

// Сборка одного задания ККТ по снимку чека. Функция чистая и покрыта тестами:
// именно она определяет, что попадёт в фискальный документ.
export function buildAtolTask(
  settings: FiscalPrintSettings,
  payload: FiscalReceiptPayload,
): Record<string, unknown> {
  const cashier = settings.cashier || payload.cashier
  const operator = cashier ? { name: cashier } : undefined
  const total = round2(payload.total)

  if (payload.operation === 'z_report') {
    // Закрытие смены печатает Z-отчёт на самой ККТ. Суммы ККТ считает сама,
    // а кассовый отчёт CRM уже сохранён при закрытии смены.
    return { type: 'closeShift', ...(operator ? { operator } : {}) }
  }

  const type = payload.operation === 'refund' ? 'sellReturn' : 'sell'
  return {
    type,
    taxationType: settings.taxationType,
    ...(operator ? { operator } : {}),
    items: atolItems(settings, payload.items),
    payments: atolPayments(payload.payments, total),
    total,
  }
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function firstString(result: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = result[key]
    if (typeof value === 'string' && value) return value
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function errorCodeOf(result: AtolOperationResult): number {
  const code = Number(result.error?.code ?? result.errorCode ?? 0)
  return Number.isFinite(code) ? code : 0
}

function atolErrorText(result: AtolOperationResult): string {
  const description =
    result.error?.description || result.error?.message || result.errorDescription || ''
  if (description) return description
  const code = errorCodeOf(result)
  return code ? `ККТ вернула ошибку ${code}` : 'ККТ не напечатала чек'
}

function firstResult(data: unknown): AtolOperationResult | null {
  const object = objectOf(data)
  if (!object) return null
  const results = (object as AtolResponse).results
  if (Array.isArray(results) && results.length > 0) return results[0]
  // Некоторые версии веб-сервера отвечают сразу объектом результата.
  const direct = object as AtolOperationResult
  if (
    direct.status ||
    direct.result ||
    direct.fiscalParams ||
    direct.error ||
    direct.errorCode
  ) {
    return direct
  }
  return null
}

// Реквизиты чека ищем во всех местах, где их может положить веб-сервер:
// result.fiscalParams (актуальный формат), сам result и корень ответа.
function fiscalSources(result: AtolOperationResult): Array<Record<string, unknown>> {
  const sources: Array<Record<string, unknown>> = []
  const raw = objectOf(result.result)
  if (raw) {
    sources.push(raw)
    for (const key of ['fiscalParams', 'fiscalDocument', 'document', 'receipt']) {
      const nested = objectOf(raw[key])
      if (nested) sources.push(nested)
    }
  }
  const direct = objectOf(result.fiscalParams)
  if (direct) sources.push(direct)
  const root = objectOf(result)
  if (root) sources.push(root)
  return sources
}

function pickFiscal(result: AtolOperationResult, keys: string[]): string {
  for (const source of fiscalSources(result)) {
    const value = firstString(source, keys)
    if (value) return value
  }
  return ''
}

// --- адреса и режим API -------------------------------------------------

export type AtolApiMode = 'legacy' | 'v2'

export interface AtolApi {
  mode: AtolApiMode
  base: string
}

function normalizeAtolUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed || 'http://127.0.0.1:16732'
}

function stripApiSuffix(url: string): string {
  return url.replace(/\/api\/v\d+$/i, '')
}

export function atolLegacyBase(url: string): string {
  return stripApiSuffix(normalizeAtolUrl(url))
}

export function atolV2Base(url: string): string {
  return `${stripApiSuffix(normalizeAtolUrl(url))}/api/v2`
}

const apiCache = new Map<string, AtolApi>()

function describeError(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error)
}

// Определение версии API. Первый успешный ответ запоминается до перезагрузки
// страницы: лишние запросы на каждый чек не нужны.
export async function resolveAtolApi(
  settings: FiscalPrintSettings,
  force = false,
): Promise<AtolApi> {
  const key = normalizeAtolUrl(settings.url)
  const cached = force ? undefined : apiCache.get(key)
  if (cached) return cached

  const legacy: AtolApi = { mode: 'legacy', base: atolLegacyBase(key) }
  const v2: AtolApi = { mode: 'v2', base: atolV2Base(key) }
  const attempts: string[] = []

  try {
    await requestJson(`${legacy.base}/stat/requests`, { method: 'GET' }, 8_000)
    apiCache.set(key, legacy)
    return legacy
  } catch (error) {
    attempts.push(describeError(error))
  }

  try {
    await requestJson(`${v2.base}/serverInfo`, { method: 'GET' }, 8_000)
    apiCache.set(key, v2)
    return v2
  } catch (error) {
    attempts.push(describeError(error))
  }

  throw new AtolError(
    `Не удалось подключиться к веб-серверу АТОЛ. ${attempts.join('; ')}. ` +
      'Проверьте, что веб-сервер запущен и слушает порт 16732. Точную причину ' +
      'отказа CRM показывает в диагностике (CSP, CORS, блокировка локальной ' +
      'сети браузером или веб-сервер не запущен).',
  )
}

async function requestJson<T>(url: string, init: RequestInit, timeoutMs: number): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  // Content-Type только у запросов с телом: GET без лишнего заголовка не
  // требует preflight и работает даже там, где OPTIONS настроен частично.
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      mode: 'cors',
      cache: 'no-store',
      headers,
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const snippet = text.trim().slice(0, 160)
      throw new AtolError(
        `Веб-сервер АТОЛ ответил ${response.status} на ${url}${snippet ? `: ${snippet}` : ''}`,
      )
    }
    const text = await response.text()
    if (!text) return {} as T
    try {
      return JSON.parse(text) as T
    } catch {
      throw new AtolError(
        `Веб-сервер АТОЛ вернул не JSON по адресу ${url}: ${text.trim().slice(0, 160)}`,
      )
    }
  } catch (error) {
    if (error instanceof AtolError) throw error
    if (error instanceof Error && error.name === 'AbortError') {
      throw new AtolError(
        `Веб-сервер АТОЛ не ответил за ${Math.round(timeoutMs / 1000)} с (${url})`,
      )
    }
    const name = error instanceof Error ? error.name : 'Error'
    const message = error instanceof Error ? error.message : String(error)
    throw new AtolError(
      `Запрос ${url} заблокирован браузером или не дошёл до веб-сервера (${name}: ${message})`,
    )
  } finally {
    clearTimeout(timer)
  }
}

function deviceField(settings: FiscalPrintSettings): Record<string, string> {
  return settings.deviceId ? { deviceID: settings.deviceId } : {}
}

// Постановка задания. Эталонный клиент ДТО 10 и 1С-интеграции передают одно
// задание объектом; новые сборки принимают и массив. При отказе 4xx пробуем
// второй вариант, чтобы не зависеть от версии WEB-сервера.
async function postTask(
  api: AtolApi,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<void> {
  try {
    await requestJson(
      `${api.base}/requests`,
      { method: 'POST', body: JSON.stringify(body) },
      timeoutMs,
    )
  } catch (error) {
    const request = body.request
    const rejected = error instanceof AtolError && /ответил 4\d\d/.test(error.message)
    if (!rejected || !objectOf(request)) throw error
    await requestJson(
      `${api.base}/requests`,
      { method: 'POST', body: JSON.stringify({ ...body, request: [request] }) },
      timeoutMs,
    )
  }
}

// Выполнение задания: постановка в очередь и ожидание ready/error. Пока
// status === 'inProgress', чек ещё печатается.
async function runAtolTask(
  api: AtolApi,
  task: Record<string, unknown>,
  settings: FiscalPrintSettings,
): Promise<AtolOperationResult> {
  const uuid = createUuid()
  const body: Record<string, unknown> = { uuid, request: task }
  if (api.mode === 'v2' && settings.deviceId) body.deviceID = settings.deviceId
  await postTask(api, body, Math.min(20_000, settings.timeoutMs))

  const deadline = Date.now() + settings.timeoutMs
  let missing = 0
  for (;;) {
    let data: unknown
    try {
      data = await requestJson<unknown>(
        `${api.base}/requests/${uuid}`,
        { method: 'GET' },
        Math.min(20_000, settings.timeoutMs),
      )
    } catch (error) {
      // Сразу после постановки задание может быть ещё не в очереди, и сервер
      // отвечает 404. Несколько раз пробуем снова, а не срываем печать.
      const notFound =
        error instanceof AtolError && /ответил 404/.test(error.message) && missing < 3
      if (!notFound) throw error
      missing += 1
      await sleep(400)
      continue
    }
    const result = firstResult(data)
    if (!result) throw new AtolError('Веб-сервер АТОЛ вернул пустой результат')
    const status = String(result.status ?? '')
    if (status === 'error') throw new AtolError(atolErrorText(result))
    // Готовый result без status встречается у самых старых версий WEB-сервера.
    const done = status === 'ready' || status === 'done'
    if (done || (!status && (result.result || result.fiscalParams))) {
      if (errorCodeOf(result) !== 0) throw new AtolError(atolErrorText(result))
      return result
    }
    if (Date.now() >= deadline) {
      throw new AtolError(
        `ККТ не ответила за ${Math.round(settings.timeoutMs / 1000)} с. Проверьте бумажный чек: если он напечатан, отметьте его как напечатанный; если нет — повторите.`,
      )
    }
    await sleep(700)
  }
}

// Перед первым чеком смена на ККТ должна быть открыта, иначе задание продажи
// завершится ошибкой. Эталонный клиент АТОЛ открывает её сам, повторяем это
// поведение. Ошибку запроса статуса не прерываем: если смена действительно
// закрыта, задание печати сообщит об этом понятным текстом.
async function ensureShiftOpened(
  api: AtolApi,
  settings: FiscalPrintSettings,
  operator: string,
): Promise<void> {
  if (api.mode !== 'legacy') return
  const quick: FiscalPrintSettings = {
    ...settings,
    timeoutMs: Math.min(settings.timeoutMs, 20_000),
  }
  let shift: AtolOperationResult
  try {
    shift = await runAtolTask(api, { type: 'getShiftStatus' }, quick)
  } catch {
    return
  }
  const raw = objectOf(objectOf(shift.result)?.shiftStatus) ?? objectOf(shift.result) ?? {}
  if (String(raw.state ?? '') === 'opened') return

  const task: Record<string, unknown> = { type: 'openShift' }
  if (operator) task.operator = { name: operator }
  await runAtolTask(api, task, quick)
}

export interface AtolPrintResult {
  fdNumber: string
  fiscalSign: string
  shiftNumber: string
  printedAt: string
}

// Печать чека: постановка задания, ожидание ready и извлечение реквизитов.
// Таймаут не считается ошибкой печати: чек мог напечататься, поэтому
// вызывающий код оставляет его в очереди и предлагает проверить бумагу.
export async function printAtolReceipt(
  settings: FiscalPrintSettings,
  payload: FiscalReceiptPayload,
): Promise<AtolPrintResult> {
  const api = await resolveAtolApi(settings)
  const task = buildAtolTask(settings, payload)
  if (task.type !== 'closeShift') {
    const operator = firstString(objectOf(task.operator) ?? {}, ['name'])
    await ensureShiftOpened(api, settings, operator)
  }
  const result = await runAtolTask(api, task, settings)

  const fdNumber = pickFiscal(result, [
    'fiscalDocumentNumber',
    'fiscalReceiptNumber',
    'documentNumber',
    'receiptNumber',
  ])
  const fiscalSign = pickFiscal(result, [
    'fiscalDocumentSign',
    'fiscalSign',
    'fiscalSignValue',
  ])
  if (!fdNumber) {
    throw new AtolError('ККТ напечатала чек, но не вернула номер фискального документа')
  }
  return {
    fdNumber,
    fiscalSign,
    shiftNumber: pickFiscal(result, ['shiftNumber', 'cashShiftNumber']),
    printedAt: new Date().toISOString(),
  }
}

export interface AtolCheckResult {
  device: string
  shiftOpened: boolean
  shiftNumber: string
  api: AtolApiMode
}

function legacyDeviceName(result: AtolOperationResult): string {
  const raw = objectOf(result.result) ?? {}
  const candidates = [raw.deviceStatus, raw.deviceInfo, raw.device, raw]
  for (const candidate of candidates) {
    const object = objectOf(candidate)
    if (!object) continue
    const name = firstString(object, ['deviceModel', 'model', 'name', 'deviceName', 'title'])
    if (name) return name
  }
  return 'ККТ'
}

// Проверка связи: сервер веб-сервиса, статус ККТ и статус смены. Печати нет,
// поэтому проверку можно делать в любой момент, даже без открытой смены.
export async function checkAtolConnection(
  settings: FiscalPrintSettings,
): Promise<AtolCheckResult> {
  const api = await resolveAtolApi(settings, true)
  const quick: FiscalPrintSettings = {
    ...settings,
    timeoutMs: Math.min(settings.timeoutMs, 12_000),
  }

  if (api.mode === 'legacy') {
    await requestJson(`${api.base}/stat/requests`, { method: 'GET' }, 8_000)
    const device = await runAtolTask(api, { type: 'getDeviceStatus' }, quick)
    const shift = await runAtolTask(api, { type: 'getShiftStatus' }, quick)
    const shiftRaw =
      objectOf(objectOf(shift.result)?.shiftStatus) ?? objectOf(shift.result) ?? {}
    return {
      device: legacyDeviceName(device),
      shiftOpened: String(shiftRaw.state ?? '') === 'opened',
      shiftNumber: firstString(shiftRaw, ['shiftNumber']),
      api: 'legacy',
    }
  }

  await requestJson(`${api.base}/serverInfo`, { method: 'GET' }, 8_000)
  const deviceBody = JSON.stringify(deviceField(settings))
  const deviceData = await requestJson<unknown>(
    `${api.base}/operations/queryDeviceStatus`,
    { method: 'POST', body: deviceBody },
    15_000,
  )
  const deviceResult = firstResult(deviceData)
  if (!deviceResult) throw new AtolError('ККТ не вернула статус устройства')
  if (errorCodeOf(deviceResult) !== 0) throw new AtolError(atolErrorText(deviceResult))

  const shiftData = await requestJson<unknown>(
    `${api.base}/operations/queryShiftStatus`,
    { method: 'POST', body: deviceBody },
    15_000,
  )
  const shiftResult = firstResult(shiftData)
  if (!shiftResult) throw new AtolError('ККТ не вернула статус смены')
  if (errorCodeOf(shiftResult) !== 0) throw new AtolError(atolErrorText(shiftResult))

  const raw = objectOf(shiftResult.result) ?? {}
  const nested = objectOf(raw.shiftStatus) ?? {}
  const deviceRaw = objectOf(deviceResult.result) ?? {}
  return {
    device: firstString(deviceRaw, ['deviceModel', 'model', 'name']) || 'ККТ',
    shiftOpened: String(nested.state ?? raw.state ?? '') === 'opened',
    shiftNumber: firstString(nested, ['shiftNumber']) || firstString(raw, ['shiftNumber']),
    api: 'v2',
  }
}


// --- чтение данных устройства -------------------------------------------
//
// WEB-сервер отдаёт не только статус связи, но и паспорт ККТ: модель,
// заводской номер, номер ФН, срок действия ФН и СНО из регистрации. Это нужно
// перед подключением устройства: СНО в чеке должна совпадать с той, что
// записана в ФН, иначе продажи уходят в ОФД с неверным режимом.
//
// Итоги закрытой смены (выручка, наличные, карты) WEB-сервер в JSON не
// отдаёт: Z-отчёт ККТ печатает на бумаге, суммы считает её собственный ФН.
// Поэтому CRM показывает статус смены и реквизиты, а суммы сверяются по
// бумажному Z-отчёту или в личном кабинете ОФД.
//
// Разбор не зависит от версии API: поля ищутся рекурсивно по именам, потому
// что legacy-сервер и v2 кладут их в разные объекты.

export type AtolFlatFields = Map<string, string>

// Плоский список «ключ → значение» из произвольного JSON ККТ. Значения
// приводятся к строке, вложенные объекты обходятся, первые совпадения по
// ключу сохраняются: они ближе к корню ответа.
export function flattenAtolFields(
  value: unknown,
  target: AtolFlatFields = new Map(),
  depth = 0,
): AtolFlatFields {
  if (depth > 6 || value === null || value === undefined) return target
  if (Array.isArray(value)) {
    for (const item of value) flattenAtolFields(item, target, depth + 1)
    return target
  }
  if (typeof value !== 'object') return target
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const name = key.toLowerCase()
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      if (item === '') continue
      if (!target.has(name)) target.set(name, String(item))
    } else {
      flattenAtolFields(item, target, depth + 1)
    }
  }
  return target
}

export function pickAtolField(fields: AtolFlatFields, names: readonly string[]): string {
  for (const name of names) {
    const value = fields.get(name.toLowerCase())
    if (value) return value
  }
  return ''
}

// Срок действия ФН приходит как «2027-03-12», «12.03.2027», «12.03.27» или
// ISO-дата с временем. Приводим к YYYY-MM-DD: в этом виде дата хранится в
// карточке устройства и сравнивается с текущей датой.
export function normalizeFnDate(value: string): string {
  const text = value.trim()
  if (!text) return ''
  const iso = text.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/)
  if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`
  const ru = text.match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{2}|\d{4})$/)
  if (ru) {
    const year = ru[3].length === 2 ? `20${ru[3]}` : ru[3]
    return `${year}-${ru[2].padStart(2, '0')}-${ru[1].padStart(2, '0')}`
  }
  return ''
}


// Числовые коды СНО из регистрационных данных ККТ: 0 — ОСН, 1 — УСН доходы,
// 2 — УСН доходы минус расходы, 4 — ЕСХН, 5 — патент. Код 3 (ЕНВД) больше не
// применяется и CRM его не поддерживает — вернём пусто, чтобы не подставить
// чужой режим.
const TAXATION_BY_CODE: Record<string, FiscalTaxationType> = {
  '0': 'osn',
  '1': 'usnIncome',
  '2': 'usnIncomeOutcome',
  '4': 'esn',
  '5': 'patent',
}

export function taxationFromAtol(value: string): FiscalTaxationType | '' {
  const raw = value.trim()
  if (!raw) return ''
  if (/^\d+$/.test(raw)) return TAXATION_BY_CODE[raw] ?? ''
  const key = raw.toLowerCase().replace(/[\s_-]+/g, '')
  if (key === 'patent' || key === 'psn' || key.includes('патент')) return 'patent'
  if (key === 'esn' || key.includes('есхн')) return 'esn'
  if (key === 'osn' || key.includes('общая')) return 'osn'
  if (key.startsWith('usn') || key.startsWith('усн')) {
    // usnIncomeOutcome / «УСН доходы минус расходы»
    return key.includes('outcome') || key.includes('расход') ? 'usnIncomeOutcome' : 'usnIncome'
  }
  return ''
}

export function taxationLabel(value: FiscalTaxationType | ''): string {
  switch (value) {
    case 'usnIncome':
      return 'УСН доходы'
    case 'usnIncomeOutcome':
      return 'УСН доходы минус расходы'
    case 'osn':
      return 'ОСН'
    case 'esn':
      return 'ЕСХН'
    case 'patent':
      return 'Патент'
    default:
      return 'не сообщена'
  }
}

export interface AtolDeviceInfo {
  device: string
  serial: string
  fnNumber: string
  // Срок действия ФН в формате YYYY-MM-DD; пусто — ККТ не сообщила.
  fnEndDate: string
  // СНО из регистрации ККТ; пусто — версия WEB-сервера её не отдаёт.
  taxationType: FiscalTaxationType | ''
  shiftOpened: boolean
  shiftNumber: string
  documentsCount: number | null
  api: AtolApiMode
  // Сырой ответ для разбора спорных случаев: в карточке показывается
  // свёрнутым. Ограничен по длине — статус устройства бывает объёмным.
  raw: string
}

export interface AtolDeviceInfoParts {
  device?: unknown
  shift?: unknown
  registration?: unknown
}


// Объект статуса устройства: legacy кладёт его в result.deviceStatus, часть
// сборок — прямо в result.
function deviceStatusObject(result: unknown): Record<string, unknown> {
  const raw = objectOf(result)
  if (!raw) return {}
  const direct = objectOf(raw.deviceStatus)
  if (direct) return direct
  return objectOf(raw.result) ?? raw
}

function shiftStatusObject(result: unknown): Record<string, unknown> {
  const raw = objectOf(result)
  if (!raw) return {}
  const direct = objectOf(raw.shiftStatus)
  if (direct) return direct
  const nested = objectOf(raw.result)
  const nestedShift = nested ? objectOf(nested.shiftStatus) : null
  return nestedShift ?? nested ?? raw
}

function countOf(value: string): number | null {
  if (!value) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

// Чистый разбор ответов ККТ — покрыт тестами, сети не требует.
export function atolDeviceInfoFrom(
  parts: AtolDeviceInfoParts,
): Omit<AtolDeviceInfo, 'api' | 'raw'> {
  const deviceFields = flattenAtolFields(deviceStatusObject(parts.device))
  const shiftFields = flattenAtolFields(shiftStatusObject(parts.shift))

  // Реквизиты ФН и СНО чаще лежат в регистрационных данных, но часть версий
  // WEB-сервера отдаёт их в статусе устройства — смотрим оба источника,
  // сначала вложенный объект, затем ответ целиком.
  const sources: AtolFlatFields[] = [
    flattenAtolFields(parts.registration),
    deviceFields,
    flattenAtolFields(parts.device),
    flattenAtolFields(parts.registration),
  ]
  const pick = (names: readonly string[]): string => {
    for (const source of sources) {
      const value = pickAtolField(source, names)
      if (value) return value
    }
    return ''
  }

  const state = pickAtolField(shiftFields, ['state', 'shiftstate']).toLowerCase()
  return {
    device: pick(['devicemodel', 'model', 'modelname', 'devicename', 'name']),
    serial: pick([
      'serialnumber',
      'deviceserialnumber',
      'ecrserialnumber',
      'serialno',
      'serial',
    ]),
    fnNumber: pick(['fnnumber', 'fiscalnumber', 'fnsnumber', 'fnserialnumber', 'fnserial']),
    fnEndDate: normalizeFnDate(
      pick([
        'fnenddate',
        'fnexpirationdate',
        'fnvaliddate',
        'fndateend',
        'fnsenddate',
        'validitydate',
      ]),
    ),
    taxationType: taxationFromAtol(
      pick(['taxationtype', 'taxsystem', 'taxationsystem', 'taxmode', 'taxation']),
    ),
    shiftOpened: state === 'opened',
    shiftNumber: pickAtolField(shiftFields, ['shiftnumber', 'cashshiftnumber', 'shift']),
    documentsCount: countOf(
      pickAtolField(shiftFields, [
        'documentscount',
        'receiptscount',
        'documentquantity',
        'documentsquantity',
      ]),
    ),
  }
}


function rawSnippet(parts: AtolDeviceInfoParts): string {
  try {
    const text = JSON.stringify(parts, null, 1)
    return text.length > 6000 ? `${text.slice(0, 6000)}\n…` : text
  } catch {
    return ''
  }
}

async function v2Result(
  api: AtolApi,
  path: string,
  body: string,
  timeoutMs: number,
  what: string,
): Promise<AtolOperationResult> {
  const data = await requestJson<unknown>(
    `${api.base}/${path}`,
    { method: 'POST', body },
    timeoutMs,
  )
  const result = firstResult(data)
  if (!result) throw new AtolError(`ККТ не вернула ${what}`)
  if (errorCodeOf(result) !== 0) throw new AtolError(atolErrorText(result))
  return result
}

// Чтение паспорта ККТ. Печати нет, ФН не трогается — читать можно в любой
// момент, в том числе при закрытой смене.
export async function readAtolDeviceInfo(
  settings: FiscalPrintSettings,
): Promise<AtolDeviceInfo> {
  const api = await resolveAtolApi(settings, true)
  const quick: FiscalPrintSettings = {
    ...settings,
    timeoutMs: Math.min(settings.timeoutMs, 20_000),
  }
  const parts: AtolDeviceInfoParts = {}

  if (api.mode === 'legacy') {
    const device = await runAtolTask(api, { type: 'getDeviceStatus' }, quick)
    parts.device = device.result ?? device
    const shift = await runAtolTask(api, { type: 'getShiftStatus' }, quick)
    parts.shift = shift.result ?? shift
    // Регистрационные данные отдают не все версии WEB-сервера. Отказ по
    // этому заданию не мешает подключению: ФН и срок можно ввести вручную.
    try {
      const registration = await runAtolTask(api, { type: 'getRegistrationInfo' }, quick)
      parts.registration = registration.result ?? registration
    } catch {
      // Версия WEB-сервера без регистрационных данных.
    }
  } else {
    const deviceBody = JSON.stringify(deviceField(settings))
    const device = await v2Result(
      api,
      'operations/queryDeviceStatus',
      deviceBody,
      15_000,
      'статус устройства',
    )
    parts.device = device.result ?? device
    const shift = await v2Result(
      api,
      'operations/queryShiftStatus',
      deviceBody,
      15_000,
      'статус смены',
    )
    parts.shift = shift.result ?? shift
    try {
      const registration = await v2Result(
        api,
        'operations/queryRegistrationInfo',
        deviceBody,
        15_000,
        'данные регистрации',
      )
      parts.registration = registration.result ?? registration
    } catch {
      // Версия API без регистрационных данных.
    }
  }

  return { ...atolDeviceInfoFrom(parts), api: api.mode, raw: rawSnippet(parts) }
}

