import type { DatabaseSync } from 'node:sqlite'
import { DOCUMENT_TYPE_LABEL, formatDocumentNumber, isDocumentType } from '../shared/documents.js'
import type { DocumentType, StockDocumentDetail } from '../shared/types.js'
import { getOpenShiftForUser } from './cash.js'
import { transaction } from './db.js'
import { getDocument, getPoint, getProduct, stockQty } from './store.js'
import {
  badRequest,
  nowIso,
  notFound,
  requireNonNegativeInt,
  requirePositiveInt,
  uid,
} from './util.js'

// Проведение складских документов. Одна операция — одна транзакция:
// документ, позиции, остатки и история движения записываются вместе.
// Остаток меняется только здесь, поэтому две одновременные операции не
// потеряют движение. Продажа тоже использует applyStock и может уйти в минус:
// на кассе нехватка товара не блокирует выдачу.

export interface DocumentItemInput {
  productId: unknown
  qty: unknown
}

export interface CreateDocumentInput {
  type: DocumentType
  fromPointId: string
  toPointId?: string | null
  comment?: string
  authorId: string
  items: DocumentItemInput[]
}

export interface PreparedItem {
  productId: string
  name: string
  unit: string
  price: number
  cost: number
  qty: number
}

// Подготовка строк документа: проверка товара, количества и дублей.
// Экспортируется для модуля перемещений — там тот же набор проверок, но
// документ проводится в два шага.
export function prepareItems(
  db: DatabaseSync,
  items: DocumentItemInput[],
  type: DocumentType,
): PreparedItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw badRequest('Добавьте хотя бы один товар')
  }
  const merged = new Map<string, PreparedItem>()
  for (const item of items) {
    if (!item || typeof item.productId !== 'string' || !item.productId) {
      throw badRequest('В документе есть строка без товара')
    }
    const product = getProduct(db, item.productId)
    if (!product) throw badRequest('Товар не найден — обновите список и попробуйте снова')
    if (product.archived) throw badRequest(`Товар «${product.name}» в архиве`)
    if (product.kind === 'service') {
      throw badRequest(`«${product.name}» — услуга, её нельзя провести по складу`)
    }
    // У корректировки количество — это фактический остаток, он может быть нулевым:
    // так списывают всё, что испорчено или потеряно.
    const qty =
      type === 'adjustment'
        ? requireNonNegativeInt(item.qty, `Остаток «${product.name}»`)
        : requirePositiveInt(item.qty, `Количество «${product.name}»`)
    if (merged.has(product.id)) {
      throw badRequest(`Товар «${product.name}» указан дважды`)
    }
    merged.set(product.id, {
      productId: product.id,
      name: product.name,
      unit: product.unit,
      price: product.price,
      cost: product.cost,
      qty,
    })
  }
  return Array.from(merged.values())
}

// Остаток меняют только проведённые документы. Функция экспортирована,
// чтобы продажа (server/sales.ts) списывала товар через тот же механизм.
// Для продаж отрицательный остаток допустим: нехватка не блокирует выдачу.
export function applyStock(
  db: DatabaseSync,
  warehouseId: string,
  productId: string,
  delta: number,
): number {
  const next = stockQty(db, warehouseId, productId) + delta
  db.prepare(
    `INSERT INTO stock (warehouse_id, product_id, qty) VALUES (?, ?, ?)
     ON CONFLICT(warehouse_id, product_id) DO UPDATE SET qty = excluded.qty`,
  ).run(warehouseId, productId, next)
  return next
}

export function writeMove(
  db: DatabaseSync,
  documentId: string,
  warehouseId: string,
  productId: string,
  delta: number,
  qtyAfter: number,
  createdAt: string,
): void {
  db.prepare(
    'INSERT INTO stock_moves (id, document_id, warehouse_id, product_id, delta, qty_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(uid(), documentId, warehouseId, productId, delta, qtyAfter, createdAt)
}


export function createDocument(db: DatabaseSync, input: CreateDocumentInput): StockDocumentDetail {
  if (!isDocumentType(input.type)) throw badRequest('Неизвестный вид документа')
  const type = input.type
  // Перемещение с версии 10 оформляется отдельным модулем: сначала черновик,
  // затем отправка и подтверждение приёмки. Через общую проводку его нельзя
  // провести — иначе остатки изменятся до подтверждения.
  if (type === 'transfer') {
    throw badRequest('Перемещение оформляется в разделе «Перемещения»: отправьте и подтвердите приём')
  }

  const fromPoint = getPoint(db, input.fromPointId)
  if (!fromPoint) throw notFound('Торговая точка не найдена')
  if (!fromPoint.active) throw badRequest('Точка в архиве: операции по ней недоступны')

  let toPointId: string | null = null
  const items = prepareItems(db, input.items, type)
  const comment = typeof input.comment === 'string' ? input.comment.trim().slice(0, 500) : ''

  // Если у автора открыта смена, складские документы можно проводить только
  // на её точке. Без смены приход/списание остаются доступны (например, до
  // начала кассового дня).
  const shift = getOpenShiftForUser(db, input.authorId)
  if (shift && fromPoint.id !== shift.pointId) {
    throw badRequest(
      `Складские документы доступны только на точке открытой смены «${shift.pointName}». ` +
        'Закройте смену, чтобы работать с другой точкой.',
    )
  }

  const createdAt = nowIso()
  const toWarehouse = toPointId ? getPoint(db, toPointId)?.warehouseId ?? null : null
  const fromWarehouse = fromPoint.warehouseId

  return transaction(db, () => {
    // Отказ по остатку — до записи документа: пользователь видит причину,
    // а база остаётся нетронутой.
    for (const item of items) {
      if (type === 'writeoff') {
        const available = stockQty(db, fromWarehouse, item.productId)
        if (available < item.qty) {
          throw badRequest(
            `Недостаточно товара «${item.name}»: на складе ${available}, нужно ${item.qty}`,
          )
        }
      }
    }

    const seqRow = db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM documents WHERE type = ?')
      .get(type) as { next: number }
    const seq = Number(seqRow.next)
    const number = formatDocumentNumber(type, seq)
    const documentId = uid()

    let total = 0
    let changed = 0
    const prepared = items.map((item) => {
      const before = stockQty(db, fromWarehouse, item.productId)
      let delta: number
      if (type === 'receipt') delta = item.qty
      else if (type === 'adjustment') delta = item.qty - before
      else delta = -item.qty
      if (delta !== 0) changed += 1
      total += item.price * item.qty
      return { item, before, delta, after: before + delta }
    })

    if (type === 'adjustment' && changed === 0) {
      throw badRequest('Остатки не изменились: укажите фактическое количество')
    }

    db.prepare(
      `INSERT INTO documents
         (id, type, seq, number, date, comment, from_warehouse_id, to_warehouse_id, total, items_count, author_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      documentId,
      type,
      seq,
      number,
      createdAt,
      comment,
      fromWarehouse,
      toWarehouse,
      Math.round((total + Number.EPSILON) * 100) / 100,
      items.length,
      input.authorId,
      createdAt,
    )

    for (const entry of prepared) {
      db.prepare(
        `INSERT INTO document_items
           (id, document_id, product_id, name, unit, qty, price, cost, delta, stock_before, stock_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        uid(),
        documentId,
        entry.item.productId,
        entry.item.name,
        entry.item.unit,
        entry.item.qty,
        entry.item.price,
        entry.item.cost,
        entry.delta,
        entry.before,
        entry.after,
      )

      if (entry.delta !== 0) {
        const after = applyStock(db, fromWarehouse, entry.item.productId, entry.delta)
        writeMove(db, documentId, fromWarehouse, entry.item.productId, entry.delta, after, createdAt)
      }
    }

    const created = getDocument(db, documentId)
    if (!created) throw notFound('Документ создан, но не найден — обновите страницу')
    return created
  })
}

// Подпись документа для сообщений и списков: «Приход ПР-000007».
export function documentCaption(type: DocumentType, number: string): string {
  return `${DOCUMENT_TYPE_LABEL[type]} ${number}`
}
