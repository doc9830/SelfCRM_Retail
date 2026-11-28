import readXlsxFile from 'read-excel-file/node'
import type { DatabaseSync } from 'node:sqlite'
import type {
  Customer,
  ImportJob,
  ImportJobDetail,
  ImportRow,
  ImportStatus,
  ImportType,
  Point,
  Product,
  ProductKind,
} from '../shared/types.js'
import { transaction } from './db.js'
import { createCustomer, getCustomer, phoneKey, updateCustomer } from './sales.js'
import { createDocument } from './stock.js'
import {
  createProduct,
  getProduct,
  stockQty,
  updateProduct,
  type ProductInput,
} from './store.js'
import { HttpError, badRequest, nowIso, notFound, uid } from './util.js'

// Импорт справочников и остатков из CSV/XLSX. Файл сначала целиком проверяется
// и сохраняется как задание (import_jobs/import_rows): пользователь видит
// предпросмотр и только потом применяет его. Применение идёт одной
// транзакцией, поэтому половина файла не может попасть в базу.

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024
export const MAX_IMPORT_ROWS = 10_000
export const MAX_PREVIEW_ROWS = 100
export const IMPORT_TYPES: ImportType[] = ['products', 'customers', 'stock']

type RawRow = Record<string, string>
type Row = Record<string, unknown>

const str = (value: unknown): string => (value === null || value === undefined ? '' : String(value))
const num = (value: unknown): number => {
  const result = Number(value)
  return Number.isFinite(result) ? result : 0
}

export function isImportType(value: unknown): value is ImportType {
  return typeof value === 'string' && (IMPORT_TYPES as string[]).includes(value)
}

export function sanitizeImportFilename(value: unknown): string {
  const name = str(value).split(/[\\/]/).pop() ?? ''
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200)
  return cleaned || 'import.csv'
}

// ----- заголовки -----

// Пользователь может скачать шаблон на русском, переименовать столбцы или
// взять выгрузку из своей учётной системы. Поэтому у каждого поля есть
// несколько равноправных названий; сравнение идёт без регистра, пробелов и
// дефисов.
const COLUMNS: Record<ImportType, Record<string, string[]>> = {
  products: {
    name: ['name', 'наименование', 'название', 'товар', 'наименование товара'],
    sku: ['sku', 'артикул', 'код', 'код товара', 'артикул товара'],
    barcode: ['barcode', 'штрихкод', 'штрих код', 'штриховой код', 'штрихкод товара'],
    unit: ['unit', 'единица', 'ед', 'единица измерения', 'ед изм', 'единица измерения товара'],
    price: ['price', 'цена', 'стоимость', 'цена продажи', 'цена руб', 'цена р'],
    cost: [
      'cost',
      'закупка',
      'закупочная цена',
      'себестоимость',
      'цена закупки',
      'закупка руб',
      'себестоимость руб',
    ],
    min_stock: [
      'min stock',
      'minstock',
      'минимальный остаток',
      'мин остаток',
      'минимум',
      'минимальное количество',
    ],
    kind: ['kind', 'тип', 'вид', 'тип товара', 'вид товара'],
  },
  customers: {
    name: ['name', 'имя', 'наименование', 'название', 'клиент', 'фио'],
    phone: ['phone', 'телефон', 'тел', 'номер телефона', 'мобильный'],
    email: ['email', 'e mail', 'почта', 'электронная почта', 'email адрес'],
    address: ['address', 'адрес', 'адрес доставки'],
    note: ['note', 'заметка', 'примечание', 'комментарий', 'коммент'],
  },
  stock: {
    sku: ['sku', 'артикул', 'код', 'код товара'],
    barcode: ['barcode', 'штрихкод', 'штрих код', 'штриховой код'],
    quantity: [
      'quantity',
      'qty',
      'количество',
      'кол во',
      'колво',
      'остаток',
      'количество на складе',
      'количество шт',
      'кол во шт',
    ],
  },
}

function normalizeHeader(value: string): string {
  return value
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

const ALIASES: Record<ImportType, Map<string, string>> = {
  products: new Map(),
  customers: new Map(),
  stock: new Map(),
}
for (const type of IMPORT_TYPES) {
  for (const [field, names] of Object.entries(COLUMNS[type])) {
    for (const name of names) ALIASES[type].set(normalizeHeader(name), field)
  }
}

interface HeaderMap {
  columns: Map<string, number>
  labels: Map<string, string>
}

function mapHeaders(headers: string[], type: ImportType): HeaderMap {
  const columns = new Map<string, number>()
  const labels = new Map<string, string>()
  headers.forEach((header, index) => {
    const field = ALIASES[type].get(normalizeHeader(header))
    if (!field) return
    if (columns.has(field)) {
      throw badRequest(`Столбец «${header.trim()}» указан в файле дважды`)
    }
    columns.set(field, index)
    labels.set(field, header.trim())
  })

  const require = (field: string, label: string): void => {
    if (!columns.has(field)) throw badRequest(`В файле нет обязательного столбца «${label}»`)
  }
  const requireEither = (fields: string[], label: string): void => {
    if (!fields.some((field) => columns.has(field))) {
      throw badRequest(`В файле нет обязательного столбца «${label}»`)
    }
  }

  if (type === 'products') {
    require('name', 'Наименование')
    require('price', 'Цена')
    requireEither(['sku', 'barcode'], 'Артикул или Штрихкод')
  } else if (type === 'customers') {
    requireEither(['name', 'phone'], 'Имя или Телефон')
  } else {
    requireEither(['sku', 'barcode'], 'Артикул или Штрихкод')
    require('quantity', 'Количество')
  }
  return { columns, labels }
}

// ----- CSV -----

export function detectDelimiter(text: string): ',' | ';' {
  let quoted = false
  let commas = 0
  let semicolons = 0
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') index += 1
        else quoted = false
      }
      continue
    }
    if (char === '"') {
      quoted = true
      continue
    }
    if (char === '\n' || char === '\r') break
    if (char === ',') commas += 1
    else if (char === ';') semicolons += 1
  }
  return semicolons > commas ? ';' : ','
}

// Разбор CSV без внешних зависимостей: BOM, CRLF/LF, точка с запятой,
// кавычки, удвоенные кавычки и переносы строк внутри поля.
export function parseCsv(text: string, delimiter?: ',' | ';'): string[][] {
  const source = text.replace(/^\uFEFF/, '')
  const separator = delimiter ?? detectDelimiter(source)
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false

  function endRow(): void {
    row.push(field)
    field = ''
    rows.push(row)
    row = []
  }

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          quoted = false
        }
      } else if (char === '\r') {
        if (source[index + 1] === '\n') index += 1
        field += '\n'
      } else {
        field += char
      }
      continue
    }

    if (char === '"' && field.trim() === '') {
      field = ''
      quoted = true
    } else if (char === separator) {
      row.push(field)
      field = ''
    } else if (char === '\r') {
      if (source[index + 1] === '\n') index += 1
      endRow()
    } else if (char === '\n') {
      endRow()
    } else {
      field += char
    }
  }

  // Последняя строка без завершающего перевода строки.
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

function looksLikeZip(buffer: unknown): boolean {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false
  return buffer.readUInt32BE(0) === 0x504b0304
}

async function readTable(buffer: Buffer, filename: string): Promise<string[][]> {
  const lower = filename.toLowerCase()
  if (lower.endsWith('.xlsx') || looksLikeZip(buffer)) {
    try {
      const sheets = await readXlsxFile(buffer)
      const data = sheets[0]?.data
      if (!data || data.length === 0) throw badRequest('Первый лист XLSX пуст')
      return data.map((row) => row.map(cellText))
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw badRequest('Не удалось прочитать XLSX: проверьте, что файл не повреждён')
    }
  }
  if (lower.endsWith('.csv') || !lower.endsWith('.xls')) {
    return parseCsv(buffer.toString('utf8'))
  }
  throw badRequest('Поддерживаются файлы CSV и XLSX')
}

interface ParsedRecord {
  rowNumber: number
  data: RawRow
}

function buildRecords(rows: string[][], type: ImportType): ParsedRecord[] {
  const headerIndex = rows.findIndex((row) => row.some((cell) => cell.trim() !== ''))
  if (headerIndex < 0) throw badRequest('Файл пуст: нет строки заголовков')
  const headers = (rows[headerIndex] ?? []).map((cell) => cell.trim())
  const { columns } = mapHeaders(headers, type)

  const records: ParsedRecord[] = []
  for (let index = headerIndex + 1; index < rows.length; index += 1) {
    const cells = (rows[index] ?? []).map(cellText)
    if (cells.every((cell) => cell.trim() === '')) continue
    const data: RawRow = {}
    for (const [field, columnIndex] of columns) {
      data[field] = cells[columnIndex] ?? ''
    }
    records.push({ rowNumber: index + 1, data })
  }
  if (records.length === 0) throw badRequest('В файле нет строк с данными')
  if (records.length > MAX_IMPORT_ROWS) {
    throw badRequest(`В файле больше ${MAX_IMPORT_ROWS} строк — разделите его на части`)
  }
  return records
}

// ----- проверка строк -----

const text = (value: unknown): string => str(value).trim()
const present = (data: RawRow, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(data, key)

function parseMoney(value: string, label: string, issues: string[]): number | undefined {
  const raw = text(value)
  if (!raw) {
    issues.push(`не указана ${label.toLowerCase()}`)
    return undefined
  }
  let normalized = raw.replace(/[\s\u00a0]/g, '')
  if (normalized.includes(',') && normalized.includes('.')) {
    normalized = normalized.replace(/\./g, '').replace(',', '.')
  } else {
    normalized = normalized.replace(',', '.')
  }
  const result = Number(normalized)
  if (!Number.isFinite(result) || result < 0) {
    issues.push(`${label}: укажите неотрицательное число`)
    return undefined
  }
  if (result > 1_000_000_000) {
    issues.push(`${label}: слишком большое значение`)
    return undefined
  }
  return Math.round((result + Number.EPSILON) * 100) / 100
}

function parseInteger(
  value: string,
  label: string,
  issues: string[],
  required = true,
): number | undefined {
  const raw = text(value)
  if (!raw) {
    if (required) issues.push(`не указано ${label.toLowerCase()}`)
    return undefined
  }
  const normalized = raw.replace(/[\s\u00a0]/g, '').replace(',', '.')
  const result = Number(normalized)
  if (!Number.isFinite(result) || !Number.isInteger(result) || result < 0) {
    issues.push(`${label}: нужно целое неотрицательное число`)
    return undefined
  }
  if (result > 10_000_000) {
    issues.push(`${label}: слишком большое значение`)
    return undefined
  }
  return result
}

interface ProductValues {
  name: string
  sku: string
  barcode: string
  unit?: string
  price: number
  cost?: number
  minStock?: number
  kind?: ProductKind
}

function normalizeProduct(data: RawRow): { value?: ProductValues; issues: string[] } {
  const issues: string[] = []
  const name = text(data.name)
  const sku = text(data.sku)
  const barcode = text(data.barcode)
  if (!name) issues.push('не указано наименование')
  else if (name.length > 200) issues.push('наименование: не больше 200 символов')
  if (!sku && !barcode) issues.push('укажите артикул или штрихкод')
  if (sku.length > 60) issues.push('артикул: не больше 60 символов')
  if (barcode.length > 64) issues.push('штрихкод: не больше 64 символов')

  const price = present(data, 'price') ? parseMoney(data.price, 'Цена', issues) : undefined
  const cost = present(data, 'cost') && text(data.cost)
    ? parseMoney(data.cost, 'Закупка', issues)
    : undefined
  const minStock = present(data, 'min_stock') && text(data.min_stock)
    ? parseInteger(data.min_stock, 'Минимальный остаток', issues, false)
    : undefined

  let unit: string | undefined
  if (present(data, 'unit') && text(data.unit)) {
    unit = text(data.unit)
    if (unit.length > 20) issues.push('единица: не больше 20 символов')
  }

  let kind: ProductKind | undefined
  if (present(data, 'kind') && text(data.kind)) {
    const raw = text(data.kind).toLowerCase()
    if (['product', 'товар', 'штука', 'шт'].includes(raw)) kind = 'product'
    else if (['service', 'услуга', 'услуги', 'сервис'].includes(raw)) kind = 'service'
    else issues.push('тип: укажите product или service')
  }

  if (!name || price === undefined || (!sku && !barcode)) return { issues }
  return { value: { name, sku, barcode, unit, price, cost, minStock, kind }, issues }
}

interface CustomerValues {
  name: string
  phone: string
  email?: string
  address?: string
  note?: string
}

function normalizeCustomer(data: RawRow): { value?: CustomerValues; issues: string[] } {
  const issues: string[] = []
  const name = text(data.name)
  const phone = text(data.phone)
  if (!name && !phone) issues.push('укажите имя или телефон')
  if (name.length > 120) issues.push('имя: не больше 120 символов')
  if (phone.length > 40) issues.push('телефон: не больше 40 символов')
  const email = present(data, 'email') && text(data.email) ? text(data.email) : undefined
  const address = present(data, 'address') && text(data.address) ? text(data.address) : undefined
  const note = present(data, 'note') && text(data.note) ? text(data.note) : undefined
  if (email && email.length > 160) issues.push('email: не больше 160 символов')
  if (address && address.length > 300) issues.push('адрес: не больше 300 символов')
  if (note && note.length > 500) issues.push('заметка: не больше 500 символов')
  if (!name && !phone) return { issues }
  return { value: { name, phone, email, address, note }, issues }
}

interface StockValues {
  sku: string
  barcode: string
  quantity: number
}

function normalizeStock(data: RawRow): { value?: StockValues; issues: string[] } {
  const issues: string[] = []
  const sku = text(data.sku)
  const barcode = text(data.barcode)
  if (!sku && !barcode) issues.push('укажите артикул или штрихкод')
  const quantity = present(data, 'quantity')
    ? parseInteger(data.quantity, 'Количество', issues)
    : undefined
  if (quantity === undefined) return { issues }
  return { value: { sku, barcode, quantity }, issues }
}

function findProductBySku(db: DatabaseSync, sku: string): Product | null {
  const value = sku.trim()
  if (!value) return null
  const row = db
    .prepare("SELECT id FROM products WHERE sku <> '' AND sku = ? COLLATE NOCASE LIMIT 1")
    .get(value) as Row | undefined
  return row ? getProduct(db, str(row.id)) : null
}

function findProductByBarcode(db: DatabaseSync, barcode: string): Product | null {
  const value = barcode.trim()
  if (!value) return null
  const row = db
    .prepare("SELECT id FROM products WHERE barcode <> '' AND barcode = ? LIMIT 1")
    .get(value) as Row | undefined
  return row ? getProduct(db, str(row.id)) : null
}

function findProductForRow(db: DatabaseSync, sku: string, barcode: string): Product | null {
  return findProductBySku(db, sku) ?? findProductByBarcode(db, barcode)
}

function barcodeOwner(db: DatabaseSync, barcode: string, exceptId = ''): Product | null {
  const owner = findProductByBarcode(db, barcode)
  return owner && owner.id !== exceptId ? owner : null
}

export interface ValidatedRecord {
  rowNumber: number
  data: RawRow
  error: string
}

export function validateImportRecords(
  db: DatabaseSync,
  type: ImportType,
  records: ParsedRecord[],
): ValidatedRecord[] {
  const seenSku = new Map<string, number>()
  const seenBarcode = new Map<string, number>()
  const seenProduct = new Map<string, number>()

  return records.map((record) => {
    const issues: string[] = []
    if (type === 'products') {
      const { value, issues: normalized } = normalizeProduct(record.data)
      issues.push(...normalized)
      if (value) {
        if (value.sku) {
          const key = value.sku.toLowerCase()
          const first = seenSku.get(key)
          if (first) issues.push(`артикул «${value.sku}» уже встречался в строке ${first}`)
          else seenSku.set(key, record.rowNumber)
        }
        if (value.barcode) {
          const first = seenBarcode.get(value.barcode)
          if (first) {
            issues.push(`штрихкод ${value.barcode} уже встречался в строке ${first}`)
          } else {
            seenBarcode.set(value.barcode, record.rowNumber)
            const target = findProductForRow(db, value.sku, value.barcode)
            const owner = barcodeOwner(db, value.barcode, target?.id ?? '')
            if (owner) {
              issues.push(
                `штрихкод ${value.barcode} уже используется товаром «${owner.name || 'без названия'}»`,
              )
            }
          }
        }
      }
    } else if (type === 'customers') {
      const { issues: normalized } = normalizeCustomer(record.data)
      issues.push(...normalized)
    } else {
      const { value, issues: normalized } = normalizeStock(record.data)
      issues.push(...normalized)
      if (value) {
        const product = findProductForRow(db, value.sku, value.barcode)
        if (!product) {
          issues.push('товар не найден по артикулу или штрихкоду')
        } else if (product.archived) {
          issues.push(`товар «${product.name}» в архиве`)
        } else if (product.kind === 'service') {
          issues.push(`«${product.name}» — услуга, её нельзя провести по складу`)
        } else {
          const first = seenProduct.get(product.id)
          if (first) issues.push(`товар «${product.name}» уже указан в строке ${first}`)
          else seenProduct.set(product.id, record.rowNumber)
        }
      }
    }
    return {
      rowNumber: record.rowNumber,
      data: record.data,
      error: issues.join('; '),
    }
  })
}

function mapJobRow(row: Row): ImportJob {
  return {
    id: str(row.id),
    type: str(row.type) as ImportType,
    filename: str(row.filename),
    status: str(row.status) as ImportStatus,
    total: num(row.total),
    valid: num(row.valid),
    errors: num(row.errors),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    appliedAt: row.applied_at ? str(row.applied_at) : null,
    summary: str(row.summary),
  }
}

function storedRows(db: DatabaseSync, jobId: string, limit?: number): ImportRow[] {
  const sql = `SELECT row_number, data, error FROM import_rows WHERE job_id = ?
               ORDER BY row_number ASC${limit ? ' LIMIT ?' : ''}`
  const params: Array<string | number> = [jobId]
  if (limit) params.push(limit)
  const rows = db.prepare(sql).all(...params) as Row[]
  return rows.map((row) => {
    let data: RawRow = {}
    try {
      const parsed = JSON.parse(str(row.data)) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed as RawRow
      }
    } catch {
      data = {}
    }
    return {
      rowNumber: num(row.row_number),
      data,
      error: str(row.error),
    }
  })
}

export function getImportJob(
  db: DatabaseSync,
  id: string,
  withRows = true,
): ImportJobDetail | null {
  const row = db.prepare('SELECT * FROM import_jobs WHERE id = ?').get(id) as Row | undefined
  if (!row) return null
  return {
    ...mapJobRow(row),
    rows: withRows ? storedRows(db, id, MAX_PREVIEW_ROWS) : [],
  }
}

export interface ListImportOptions {
  limit?: number
  types?: ImportType[]
}

export function listImportJobs(db: DatabaseSync, options: ListImportOptions = {}): ImportJob[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50) || 50, 1), 50)
  const types = options.types && options.types.length > 0 ? options.types : IMPORT_TYPES
  const placeholders = types.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT * FROM import_jobs WHERE type IN (${placeholders})
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...types, limit) as Row[]
  return rows.map(mapJobRow)
}

export function pruneImports(db: DatabaseSync, days = 90): number {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  const result = db.prepare('DELETE FROM import_jobs WHERE created_at < ?').run(cutoff)
  return Number(result.changes)
}

export interface PreviewImportInput {
  type: ImportType
  filename: string
  buffer: Buffer
  userId: string
}

export async function createImportPreview(
  db: DatabaseSync,
  input: PreviewImportInput,
): Promise<ImportJobDetail> {
  if (!isImportType(input.type)) throw badRequest('Неизвестный тип импорта')
  const buffer = input.buffer
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw badRequest('Файл не получен')
  }
  if (buffer.length > MAX_IMPORT_BYTES) {
    throw badRequest('Файл больше 10 МБ — разделите его на части')
  }
  const filename = sanitizeImportFilename(input.filename)
  const rows = await readTable(buffer, filename)
  const records = buildRecords(rows, input.type)
  const validated = validateImportRecords(db, input.type, records)
  const errors = validated.filter((row) => row.error).length
  const total = validated.length
  const valid = total - errors
  const id = uid()
  const createdAt = nowIso()

  transaction(db, () => {
    db.prepare(
      `INSERT INTO import_jobs
         (id, type, filename, status, total, valid, errors, created_by, created_at, applied_at, summary)
       VALUES (?, ?, ?, 'preview', ?, ?, ?, ?, ?, NULL, '')`,
    ).run(id, input.type, filename, total, valid, errors, input.userId, createdAt)
    const insert = db.prepare(
      'INSERT INTO import_rows (id, job_id, row_number, data, error) VALUES (?, ?, ?, ?, ?)',
    )
    for (const row of validated) {
      insert.run(uid(), id, row.rowNumber, JSON.stringify(row.data), row.error)
    }
  })

  const job = getImportJob(db, id)
  if (!job) throw notFound('Импорт создан, но не найден — обновите страницу')
  return job
}

export interface ApplyImportOptions {
  authorId: string
  // Нужна только для остатков: импорт всегда применяется к текущей точке.
  point?: Point
}

function applyProducts(db: DatabaseSync, records: ImportRow[]): string {
  let created = 0
  let updated = 0
  for (const record of records) {
    const { value, issues } = normalizeProduct(record.data)
    if (!value) throw badRequest(`Строка ${record.rowNumber}: ${issues.join('; ')}`)
    const existing = findProductForRow(db, value.sku, value.barcode)
    if (value.barcode) {
      const owner = barcodeOwner(db, value.barcode, existing?.id ?? '')
      if (owner) {
        throw badRequest(
          `Строка ${record.rowNumber}: штрихкод ${value.barcode} уже используется товаром ` +
            `«${owner.name || 'без названия'}»`,
        )
      }
    }
    const input: ProductInput = {
      name: value.name,
      sku: value.sku || existing?.sku || '',
      barcode: value.barcode || existing?.barcode || '',
      unit: value.unit ?? existing?.unit ?? 'шт',
      price: value.price,
      cost: value.cost ?? existing?.cost ?? 0,
      minStock: value.minStock ?? existing?.minStock ?? 0,
      kind: value.kind ?? existing?.kind ?? 'product',
    }
    if (existing) {
      if (!updateProduct(db, existing.id, input)) {
        throw badRequest(`Строка ${record.rowNumber}: товар не найден`)
      }
      updated += 1
    } else {
      createProduct(db, input)
      created += 1
    }
  }
  return `Создано товаров: ${created}, обновлено: ${updated}`
}

function applyCustomers(db: DatabaseSync, records: ImportRow[]): string {
  let created = 0
  let updated = 0
  const byPhone = new Map<string, string>()
  const rows = db.prepare('SELECT id, phone FROM customers').all() as Row[]
  for (const row of rows) {
    const key = phoneKey(str(row.phone))
    if (key && !byPhone.has(key)) byPhone.set(key, str(row.id))
  }

  for (const record of records) {
    const { value, issues } = normalizeCustomer(record.data)
    if (!value) throw badRequest(`Строка ${record.rowNumber}: ${issues.join('; ')}`)
    const key = phoneKey(value.phone)
    const existingId = key ? byPhone.get(key) : undefined
    const current: Customer | null = existingId ? getCustomer(db, existingId) : null
    if (current) {
      updateCustomer(db, current.id, {
        name: value.name || current.name,
        phone: value.phone || current.phone,
        email: value.email ?? current.email,
        address: value.address ?? current.address,
        note: value.note ?? current.note,
      })
      updated += 1
    } else {
      const customer = createCustomer(db, {
        name: value.name,
        phone: value.phone,
        email: value.email,
        address: value.address,
        note: value.note,
      })
      if (key) byPhone.set(key, customer.id)
      created += 1
    }
  }
  return `Создано клиентов: ${created}, обновлено: ${updated}`
}

function applyStock(
  db: DatabaseSync,
  records: ImportRow[],
  job: ImportJob,
  options: ApplyImportOptions,
): string {
  if (!options.point) throw badRequest('Не выбрана торговая точка для импорта остатков')
  const items: Array<{ productId: string; qty: number }> = []
  let changed = 0
  for (const record of records) {
    const { value, issues } = normalizeStock(record.data)
    if (!value) throw badRequest(`Строка ${record.rowNumber}: ${issues.join('; ')}`)
    const product = findProductForRow(db, value.sku, value.barcode)
    if (!product) {
      throw badRequest(`Строка ${record.rowNumber}: товар не найден по артикулу или штрихкоду`)
    }
    if (product.archived) {
      throw badRequest(`Строка ${record.rowNumber}: товар «${product.name}» в архиве`)
    }
    if (product.kind === 'service') {
      throw badRequest(`Строка ${record.rowNumber}: «${product.name}» — услуга, её нельзя провести по складу`)
    }
    if (stockQty(db, options.point.warehouseId, product.id) !== value.quantity) changed += 1
    items.push({ productId: product.id, qty: value.quantity })
  }
  if (changed === 0) throw badRequest('Остатки не изменились: изменений нет')
  const document = createDocument(db, {
    type: 'adjustment',
    fromPointId: options.point.id,
    authorId: options.authorId,
    comment: `Импорт остатков: ${job.filename}`.slice(0, 500),
    items,
  })
  return `Обновлено позиций: ${changed}. Документ ${document.number}`
}

export function applyImport(
  db: DatabaseSync,
  jobId: string,
  options: ApplyImportOptions,
): ImportJobDetail {
  const job = getImportJob(db, jobId, false)
  if (!job) throw notFound('Импорт не найден')
  if (job.status === 'applied') throw badRequest('Импорт уже применён')
  if (job.status === 'failed') throw badRequest('Импорт завершился ошибкой — загрузите файл заново')
  if (job.errors > 0) {
    const message = 'В импорте есть ошибки — исправьте файл и загрузите снова'
    db.prepare("UPDATE import_jobs SET status = 'failed', summary = ? WHERE id = ? AND status = 'preview'").run(
      message,
      jobId,
    )
    throw badRequest(message)
  }

  let summary = ''
  try {
    summary = transaction(db, () => {
      const current = db.prepare('SELECT status FROM import_jobs WHERE id = ?').get(jobId) as
        | Row
        | undefined
      if (!current || str(current.status) !== 'preview') {
        throw badRequest('Импорт уже применён или недоступен')
      }
      const rows = storedRows(db, jobId)
      if (rows.length === 0) throw badRequest('В импорте нет строк для применения')
      const invalid = rows.find((row) => row.error)
      if (invalid) {
        throw badRequest(`Строка ${invalid.rowNumber}: ${invalid.error}`)
      }

      const validated = validateImportRecords(
        db,
        job.type,
        rows.map((row) => ({ rowNumber: row.rowNumber, data: row.data })),
      )
      const firstError = validated.find((row) => row.error)
      if (firstError) {
        throw badRequest(`Строка ${firstError.rowNumber}: ${firstError.error}`)
      }

      let result: string
      if (job.type === 'products') result = applyProducts(db, rows)
      else if (job.type === 'customers') result = applyCustomers(db, rows)
      else result = applyStock(db, rows, job, options)

      db.prepare('DELETE FROM import_rows WHERE job_id = ?').run(jobId)
      db.prepare(
        "UPDATE import_jobs SET status = 'applied', applied_at = ?, summary = ? WHERE id = ?",
      ).run(nowIso(), result, jobId)
      return result
    })
  } catch (error) {
    const current = db.prepare('SELECT status FROM import_jobs WHERE id = ?').get(jobId) as
      | Row
      | undefined
    if (current && str(current.status) === 'preview') {
      const message =
        error instanceof HttpError ? error.message : 'Не удалось применить импорт'
      db.prepare("UPDATE import_jobs SET status = 'failed', summary = ? WHERE id = ?").run(
        message.slice(0, 500),
        jobId,
      )
    }
    throw error
  }

  const applied = getImportJob(db, jobId)
  if (!applied) throw notFound('Импорт применён, но не найден — обновите страницу')
  return { ...applied, summary }
}

// ----- шаблоны -----

export interface ImportTemplate {
  filename: string
  csv: string
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

export function importTemplate(type: ImportType): ImportTemplate {
  if (!isImportType(type)) throw badRequest('Неизвестный тип импорта')
  const data: Record<ImportType, { headers: string[]; example: string[] }> = {
    products: {
      headers: [
        'Наименование',
        'Артикул',
        'Штрихкод',
        'Единица',
        'Цена',
        'Закупка',
        'Минимальный остаток',
        'Тип',
      ],
      example: ['Кофе зерновой', 'SKU-001', '4600000000017', 'шт', '1200', '700', '2', 'product'],
    },
    customers: {
      headers: ['Имя', 'Телефон', 'Email', 'Адрес', 'Заметка'],
      example: ['Иван Петров', '+7 (999) 123-45-67', 'ivan@example.ru', 'Москва', 'Постоянный клиент'],
    },
    stock: {
      headers: ['Артикул', 'Штрихкод', 'Количество'],
      example: ['SKU-001', '4600000000017', '10'],
    },
  }
  const table = data[type]
  const lines = [table.headers, table.example].map((row) => row.map(csvCell).join(','))
  return {
    filename: `import-${type}-template.csv`,
    csv: `\uFEFF${lines.join('\r\n')}\r\n`,
  }
}
