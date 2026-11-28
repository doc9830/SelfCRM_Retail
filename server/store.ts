import type { DatabaseSync } from 'node:sqlite'
import { defaultAppSettings, emptyCompany } from '../shared/types.js'
import type {
  AppSettings,
  CompanyInfo,
  DocumentType,
  Point,
  Product,
  ProductKind,
  StockDocument,
  StockDocumentDetail,
  StockMovement,
  StockRow,
  TransferStatus,
} from '../shared/types.js'
import { readMeta, writeMeta } from './db.js'
import { nowIso, uid } from './util.js'

// Чтение и запись справочников: точки, склады, товары, остатки, документы.
// Вся работа со складом (движения и остатки) — в server/stock.ts.

type Row = Record<string, unknown>

const str = (value: unknown): string => (value === null || value === undefined ? '' : String(value))
const num = (value: unknown): number => {
  const result = Number(value)
  return Number.isFinite(result) ? result : 0
}

// Реквизиты точки хранятся JSON-строкой. Читаем только известные поля и
// подставляем пустые значения: повреждённый JSON не должен ломать загрузку.
function normalizeCompany(value: unknown): CompanyInfo {
  const base = emptyCompany()
  if (!value || typeof value !== 'object' || Array.isArray(value)) return base
  const source = value as Record<string, unknown>
  return {
    name: str(source.name).trim(),
    inn: str(source.inn).trim(),
    kpp: str(source.kpp).trim(),
    ogrn: str(source.ogrn).trim(),
    address: str(source.address).trim(),
    phone: str(source.phone).trim(),
    email: str(source.email).trim(),
  }
}

function parsePointCompany(raw: unknown): CompanyInfo {
  if (typeof raw !== 'string' || !raw.trim()) return emptyCompany()
  try {
    return normalizeCompany(JSON.parse(raw))
  } catch {
    return emptyCompany()
  }
}

// ----- торговые точки и склады -----

export function mapPointRow(row: Row): Point {
  return {
    id: str(row.id),
    name: str(row.name),
    code: str(row.code),
    address: str(row.address),
    phone: str(row.phone),
    company: parsePointCompany(row.company),
    active: Number(row.active) === 1,
    warehouseId: str(row.warehouse_id),
    createdAt: str(row.created_at),
  }
}

const POINT_SELECT = `
  SELECT p.*, w.id AS warehouse_id
  FROM points p
  LEFT JOIN warehouses w ON w.point_id = p.id
`

export function listPoints(db: DatabaseSync, includeArchived = false): Point[] {
  const sql = `${POINT_SELECT} ${includeArchived ? '' : 'WHERE p.active = 1'} ORDER BY p.created_at ASC`
  const rows = db.prepare(sql).all() as Row[]
  return rows.map(mapPointRow)
}

export function getPoint(db: DatabaseSync, id: string): Point | null {
  const row = db.prepare(`${POINT_SELECT} WHERE p.id = ?`).get(id) as Row | undefined
  return row ? mapPointRow(row) : null
}

export interface PointInput {
  name: string
  code: string
  address: string
  phone: string
  company?: CompanyInfo
}

// Склад создаётся вместе с точкой: одна точка — один склад, поэтому
// остатки нельзя «потерять» между справочниками.
export function createPoint(db: DatabaseSync, input: PointInput): Point {
  const id = uid()
  const warehouseId = uid()
  const createdAt = nowIso()
  const company = normalizeCompany(input.company)
  db.prepare(
    'INSERT INTO points (id, name, code, address, phone, company, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
  ).run(id, input.name, input.code, input.address, input.phone, JSON.stringify(company), createdAt)
  db.prepare('INSERT INTO warehouses (id, point_id, name, created_at) VALUES (?, ?, ?, ?)').run(
    warehouseId,
    id,
    input.name,
    createdAt,
  )
  return {
    id,
    name: input.name,
    code: input.code,
    address: input.address,
    phone: input.phone,
    company,
    active: true,
    warehouseId,
    createdAt,
  }
}

export function updatePoint(
  db: DatabaseSync,
  id: string,
  input: PointInput & { active?: boolean },
): Point | null {
  const current = getPoint(db, id)
  if (!current) return null
  const active = input.active ?? current.active
  const company = input.company === undefined ? current.company : normalizeCompany(input.company)
  db.prepare(
    'UPDATE points SET name = ?, code = ?, address = ?, phone = ?, company = ?, active = ? WHERE id = ?',
  ).run(input.name, input.code, input.address, input.phone, JSON.stringify(company), active ? 1 : 0, id)
  // Название склада повторяет название точки: в документах и печати
  // склад и точка называются одинаково.
  db.prepare('UPDATE warehouses SET name = ? WHERE point_id = ?').run(input.name, id)
  return getPoint(db, id)
}

export function warehouseIdsForPoints(db: DatabaseSync, pointIds: string[]): string[] {
  if (pointIds.length === 0) return []
  const placeholders = pointIds.map(() => '?').join(', ')
  const rows = db
    .prepare(`SELECT id FROM warehouses WHERE point_id IN (${placeholders})`)
    .all(...pointIds) as Row[]
  return rows.map((row) => str(row.id))
}

// ----- товары -----

export function mapProductRow(row: Row): Product {
  const kind: ProductKind = row.kind === 'service' ? 'service' : 'product'
  return {
    id: str(row.id),
    name: str(row.name),
    sku: str(row.sku),
    barcode: str(row.barcode),
    unit: str(row.unit) || 'шт',
    price: num(row.price),
    cost: num(row.cost),
    minStock: num(row.min_stock),
    kind,
    archived: Number(row.archived) === 1,
    createdAt: str(row.created_at),
    ...(row.stock === undefined || row.stock === null ? {} : { stock: num(row.stock) }),
  }
}

export function listProducts(db: DatabaseSync, includeArchived = false): Product[] {
  const sql = `SELECT * FROM products ${includeArchived ? '' : 'WHERE archived = 0'} ORDER BY name ASC`
  const rows = db.prepare(sql).all() as Row[]
  return rows.map(mapProductRow)
}

export function getProduct(db: DatabaseSync, id: string): Product | null {
  const row = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as Row | undefined
  return row ? mapProductRow(row) : null
}

export interface ProductInput {
  name: string
  sku: string
  // Необязателен для совместимости с вызовами, где штрихкод не нужен.
  barcode?: string
  unit: string
  price: number
  cost: number
  minStock: number
  kind: ProductKind
}

export function createProduct(db: DatabaseSync, input: ProductInput): Product {
  const id = uid()
  const createdAt = nowIso()
  const barcode = input.barcode ?? ''
  db.prepare(
    `INSERT INTO products
       (id, name, sku, barcode, unit, price, cost, min_stock, kind, archived, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
  ).run(
    id,
    input.name,
    input.sku,
    barcode,
    input.unit,
    input.price,
    input.cost,
    input.minStock,
    input.kind,
    createdAt,
  )
  return { id, ...input, barcode, archived: false, createdAt }
}

export function updateProduct(
  db: DatabaseSync,
  id: string,
  input: ProductInput & { archived?: boolean },
): Product | null {
  const current = getProduct(db, id)
  if (!current) return null
  db.prepare(
    `UPDATE products
     SET name = ?, sku = ?, barcode = ?, unit = ?, price = ?, cost = ?, min_stock = ?, kind = ?, archived = ?
     WHERE id = ?`,
  ).run(
    input.name,
    input.sku,
    input.barcode === undefined ? current.barcode : input.barcode,
    input.unit,
    input.price,
    input.cost,
    input.minStock,
    input.kind,
    (input.archived ?? current.archived) ? 1 : 0,
    id,
  )
  return getProduct(db, id)
}

// ----- остатки -----

// Резерв — это позиции заказов, которые ещё не проведены: new/preorder.
// Физический остаток по ним не двигается, поэтому резерв считается на лету.
// Общий фрагмент используют и список склада, и проверка нехватки по заказу;
// условия по конкретному товару и исключению заказа добавляются снаружи.
const RESERVED_FROM = `
  FROM document_items di
  JOIN documents d ON d.id = di.document_id
  JOIN sales rs ON rs.document_id = d.id
  JOIN products rp ON rp.id = di.product_id
  WHERE d.from_warehouse_id = ?
    AND rs.status IN ('new', 'preorder')
    AND rp.kind <> 'service'
`

export function stockQty(db: DatabaseSync, warehouseId: string, productId: string): number {
  const row = db
    .prepare('SELECT qty FROM stock WHERE warehouse_id = ? AND product_id = ?')
    .get(warehouseId, productId) as Row | undefined
  return row ? num(row.qty) : 0
}

// Сколько товара держат неоплаченные заказы и предзаказы на складе точки.
// excludeSaleId нужен при правке заказа: собственный резерв не должен
// уменьшать доступный остаток у самого редактируемого заказа.
export function reservedQty(
  db: DatabaseSync,
  warehouseId: string,
  productId: string,
  excludeSaleId = '',
): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(di.qty), 0) AS reserved
       ${RESERVED_FROM}
         AND di.product_id = ?
         ${excludeSaleId ? 'AND rs.id <> ?' : ''}`,
    )
    .get(warehouseId, productId, ...(excludeSaleId ? [excludeSaleId] : [])) as Row | undefined
  return row ? num(row.reserved) : 0
}

export function listStockRows(
  db: DatabaseSync,
  warehouseId: string,
  excludeSaleId = '',
): StockRow[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.sku, p.barcode, p.unit, p.price, p.cost, p.min_stock, p.kind,
              COALESCE(s.qty, 0) AS qty,
              COALESCE((
                SELECT SUM(di.qty)
                ${RESERVED_FROM}
                  AND di.product_id = p.id
                  ${excludeSaleId ? 'AND rs.id <> ?' : ''}
              ), 0) AS reserved,
              COALESCE((
                SELECT SUM(ti.qty)
                FROM document_items ti
                JOIN documents td ON td.id = ti.document_id
                WHERE td.type = 'transfer'
                  AND td.from_warehouse_id = ?
                  AND td.transfer_status IN ('draft', 'in_transit')
                  AND ti.product_id = p.id
              ), 0) AS in_transit
       FROM products p
       LEFT JOIN stock s ON s.product_id = p.id AND s.warehouse_id = ?
       WHERE p.archived = 0
       ORDER BY p.name ASC`,
    )
    .all(
      ...(excludeSaleId
        ? [warehouseId, excludeSaleId, warehouseId, warehouseId]
        : [warehouseId, warehouseId, warehouseId]),
    ) as Row[]
  return rows.map((row) => {
    const kind = row.kind === 'service' ? 'service' : 'product'
    const qty = num(row.qty)
    const reserved = kind === 'service' ? 0 : num(row.reserved)
    const inTransit = kind === 'service' ? 0 : num(row.in_transit)
    return {
      productId: str(row.id),
      name: str(row.name),
      sku: str(row.sku),
      barcode: str(row.barcode),
      unit: str(row.unit) || 'шт',
      price: num(row.price),
      cost: num(row.cost),
      minStock: num(row.min_stock),
      kind,
      qty,
      reserved,
      available: qty - reserved - inTransit,
      inTransit,
    }
  })
}

// ----- документы -----

// В списках и карточке документа нужны имена обеих точек и автора, а для
// фильтра по точке — её идентификатор (он берётся из склада документа).
const DOCUMENT_SELECT = `
  SELECT d.*,
         fp.name AS from_point_name,
         tp.name AS to_point_name,
         u.name AS author_name,
         COALESCE(cu.name, '') AS confirmed_by_name,
         COALESCE(s.id, sr.sale_id) AS sale_id,
         cs.id AS shift_id,
         (SELECT w.point_id FROM warehouses w WHERE w.id = d.from_warehouse_id) AS from_point_id,
         (SELECT w.point_id FROM warehouses w WHERE w.id = d.to_warehouse_id) AS to_point_id
  FROM documents d
  LEFT JOIN warehouses fw ON fw.id = d.from_warehouse_id
  LEFT JOIN points fp ON fp.id = fw.point_id
  LEFT JOIN warehouses tw ON tw.id = d.to_warehouse_id
  LEFT JOIN points tp ON tp.id = tw.point_id
  LEFT JOIN users u ON u.id = d.author_id
  LEFT JOIN users cu ON cu.id = d.confirmed_by
  LEFT JOIN sales s ON s.document_id = d.id
  LEFT JOIN sale_returns sr ON sr.document_id = d.id
  LEFT JOIN cash_shifts cs ON cs.report_document_id = d.id
`

export function mapDocumentRow(row: Row): StockDocument {
  return {
    id: str(row.id),
    number: str(row.number),
    seq: num(row.seq),
    type: str(row.type) as DocumentType,
    saleId: row.sale_id ? String(row.sale_id) : null,
    shiftId: row.shift_id ? String(row.shift_id) : null,
    date: str(row.date),
    comment: str(row.comment),
    fromPointId: row.from_point_id ? String(row.from_point_id) : null,
    fromPointName: str(row.from_point_name),
    toPointId: row.to_point_id ? String(row.to_point_id) : null,
    toPointName: str(row.to_point_name),
    authorName: str(row.author_name) || '—',
    authorId: str(row.author_id),
    total: num(row.total),
    itemsCount: num(row.items_count),
    createdAt: str(row.created_at),
    // Колонка появилась в версии 10: у документов прежних версий значение
    // пустое, и они считаются уже проведёнными.
    transferStatus: (str(row.transfer_status) || 'done') as TransferStatus,
    shippedAt: row.shipped_at ? str(row.shipped_at) : null,
    confirmedAt: row.confirmed_at ? str(row.confirmed_at) : null,
    confirmedByName: str(row.confirmed_by_name),
    cancelledAt: row.cancelled_at ? str(row.cancelled_at) : null,
  }
}

export interface DocumentFilter {
  warehouseIds: string[]
  type?: DocumentType
  // Продажи живут в своём журнале («Продажи»), поэтому в «Документы»
  // по умолчанию не попадают — иначе список накладных тонет в чеках.
  includeSales?: boolean
  // Поиск по номеру, комментарию, точкам и автору. Выполняется в SQL, чтобы
  // фильтр не зависел от того, сколько строк успел загрузить браузер.
  query?: string
  // Начало периода (ISO). Используется сводкой для счётчика за месяц.
  dateFrom?: string
  // Конец периода (ISO, не включая). Журналы передают его из выбранной даты
  // «по», чтобы последний день попал в выборку целиком.
  dateTo?: string
  // Статус перемещения. 'pending' — созданные и отправленные, но ещё не
  // принятые: именно они ждут действия получателя.
  transferStatus?: TransferStatus | 'pending'
  limit?: number
  offset?: number
}

function documentConditions(filter: DocumentFilter): {
  where: string
  params: Array<string | number>
} {
  const conditions: string[] = []
  const params: Array<string | number> = []
  if (filter.type) {
    conditions.push('d.type = ?')
    params.push(filter.type)
  }
  if (!filter.includeSales) {
    conditions.push("d.type <> 'sale'")
  }
  if (filter.dateFrom) {
    conditions.push('d.date >= ?')
    params.push(filter.dateFrom)
  }
  if (filter.dateTo) {
    conditions.push('d.date < ?')
    params.push(filter.dateTo)
  }
  if (filter.transferStatus === 'pending') {
    conditions.push("d.transfer_status IN ('draft', 'in_transit')")
  } else if (filter.transferStatus) {
    conditions.push('d.transfer_status = ?')
    params.push(filter.transferStatus)
  }
  // Документ относится к точке, если она стоит с любой стороны
  // (у перемещения — и отправитель, и получатель).
  const placeholders = filter.warehouseIds.map(() => '?').join(', ')
  conditions.push(`(d.from_warehouse_id IN (${placeholders}) OR d.to_warehouse_id IN (${placeholders}))`)
  params.push(...filter.warehouseIds, ...filter.warehouseIds)

  const query = filter.query?.trim() ?? ''
  if (query) {
    conditions.push(
      `(text_matches(d.number, ?) OR text_matches(d.comment, ?) OR
        text_matches(fp.name, ?) OR text_matches(tp.name, ?) OR text_matches(u.name, ?))`,
    )
    params.push(query, query, query, query, query)
  }
  return { where: `WHERE ${conditions.join(' AND ')}`, params }
}

export function listDocuments(db: DatabaseSync, filter: DocumentFilter): StockDocument[] {
  // Нет доступных складов — нет и документов: пустой список опаснее полного,
  // поэтому пустой фильтр здесь не означает «покажи всё».
  if (filter.warehouseIds.length === 0) return []
  const { where, params } = documentConditions(filter)
  // Журнал запрашивает страницу, выгрузка — до 5000 строк.
  const limit = Math.min(Math.max(filter.limit ?? 200, 1), 5000)
  const offset = Math.max(0, Math.trunc(filter.offset ?? 0))
  const rows = db
    .prepare(
      `${DOCUMENT_SELECT} ${where}
       ORDER BY d.date DESC, d.created_at DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Row[]
  return rows.map(mapDocumentRow)
}

export function countDocuments(db: DatabaseSync, filter: DocumentFilter): number {
  if (filter.warehouseIds.length === 0) return 0
  const { where, params } = documentConditions(filter)
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM documents d
       LEFT JOIN warehouses fw ON fw.id = d.from_warehouse_id
       LEFT JOIN points fp ON fp.id = fw.point_id
       LEFT JOIN warehouses tw ON tw.id = d.to_warehouse_id
       LEFT JOIN points tp ON tp.id = tw.point_id
       LEFT JOIN users u ON u.id = d.author_id
       ${where}`,
    )
    .get(...params) as Row | undefined
  return num(row?.count)
}

export function getDocument(db: DatabaseSync, id: string): StockDocumentDetail | null {
  const row = db.prepare(`${DOCUMENT_SELECT} WHERE d.id = ?`).get(id) as Row | undefined
  if (!row) return null
  const items = db
    .prepare('SELECT * FROM document_items WHERE document_id = ? ORDER BY rowid ASC')
    .all(id) as Row[]
  return {
    ...mapDocumentRow(row),
    items: items.map((item) => ({
      productId: str(item.product_id),
      name: str(item.name),
      unit: str(item.unit) || 'шт',
      qty: num(item.qty),
      price: num(item.price),
      cost: num(item.cost),
      delta: num(item.delta),
      stockBefore: num(item.stock_before),
      stockAfter: num(item.stock_after),
    })),
  }
}

export function listMovements(
  db: DatabaseSync,
  warehouseId: string,
  productId?: string,
): StockMovement[] {
  const params: string[] = [warehouseId]
  let productFilter = ''
  if (productId) {
    productFilter = 'AND m.product_id = ?'
    params.push(productId)
  }
  const rows = db
    .prepare(
      `SELECT m.*, d.number AS document_number, d.type AS document_type, d.date AS document_date,
              d.comment AS document_comment, u.name AS author_name,
              COALESCE(s.id, sr.sale_id) AS sale_id
       FROM stock_moves m
       JOIN documents d ON d.id = m.document_id
       LEFT JOIN users u ON u.id = d.author_id
       LEFT JOIN sales s ON s.document_id = d.id
       LEFT JOIN sale_returns sr ON sr.document_id = d.id
       WHERE m.warehouse_id = ? ${productFilter}
       ORDER BY m.created_at DESC, m.rowid DESC
       LIMIT 200`,
    )
    .all(...params) as Row[]
  return rows.map((row) => ({
    id: str(row.id),
    documentId: str(row.document_id),
    documentNumber: str(row.document_number),
    documentType: str(row.document_type) as DocumentType,
    saleId: row.sale_id ? str(row.sale_id) : null,
    date: str(row.document_date),
    delta: num(row.delta),
    qtyAfter: num(row.qty_after),
    note: str(row.document_comment) || str(row.document_number),
    authorName: str(row.author_name) || '—',
  }))
}

// ----- реквизиты организации -----

export function getCompany(db: DatabaseSync): CompanyInfo {
  const raw = readMeta(db, 'company')
  if (!raw) return emptyCompany()
  try {
    const parsed = JSON.parse(raw) as Partial<CompanyInfo>
    return { ...emptyCompany(), ...parsed }
  } catch {
    return emptyCompany()
  }
}

export function setCompany(db: DatabaseSync, company: CompanyInfo): CompanyInfo {
  writeMeta(db, 'company', JSON.stringify(company))
  return company
}

// ----- режим работы CRM -----

// Настройки лежат в meta JSON-строкой: так их можно расширять без миграций
// схемы. Неизвестные и повреждённые значения сводятся к безопасным умолчаниям,
// чтобы кривая запись не включала фискализацию неожиданно.
export function getAppSettings(db: DatabaseSync): AppSettings {
  const raw = readMeta(db, 'appSettings')
  if (!raw) return defaultAppSettings()
  try {
    const parsed = JSON.parse(raw) as Partial<AppSettings>
    return { ...defaultAppSettings(), fiscalEnabled: parsed.fiscalEnabled === true }
  } catch {
    return defaultAppSettings()
  }
}

export function setAppSettings(db: DatabaseSync, patch: Partial<AppSettings>): AppSettings {
  const current = getAppSettings(db)
  const next: AppSettings = {
    ...current,
    ...(typeof patch.fiscalEnabled === 'boolean'
      ? { fiscalEnabled: patch.fiscalEnabled }
      : {}),
  }
  writeMeta(db, 'appSettings', JSON.stringify(next))
  return next
}
