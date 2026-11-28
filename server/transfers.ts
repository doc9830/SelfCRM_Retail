import type { DatabaseSync } from 'node:sqlite'
import { formatDocumentNumber } from '../shared/documents.js'
import type { StockDocumentDetail, TransferStatus } from '../shared/types.js'
import { transaction } from './db.js'
import {
  applyStock,
  prepareItems,
  writeMove,
  type DocumentItemInput,
} from './stock.js'
import { getDocument, getPoint, reservedQty, stockQty } from './store.js'
import { badRequest, nowIso, notFound, optionalString, uid } from './util.js'

// Перемещение между складами — единственный складской документ, который
// проводится в два шага:
//   1. черновик (draft) — товар ещё лежит у отправителя;
//   2. отправка (in_transit) — товар уехал, остатки пока не изменены;
//   3. подтверждение (done) — получатель принял товар, остатки уменьшились
//      у отправителя и увеличились у получателя одной транзакцией.
// Пока документ не подтверждён, его количество считается занятым: продать
// или отправить этот же товар повторно нельзя.
//
// Перемещения разрешены и при открытой кассовой смене: чаще всего товар
// возят именно во время работы точек.

type Row = Record<string, unknown>

const str = (value: unknown): string => (value === null || value === undefined ? '' : String(value))
const num = (value: unknown): number => {
  const result = Number(value)
  return Number.isFinite(result) ? result : 0
}

const STATUS_LABEL: Record<TransferStatus, string> = {
  draft: 'Черновик',
  in_transit: 'В пути',
  done: 'Принято',
  cancelled: 'Отменено',
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function getTransferRow(db: DatabaseSync, id: string): Row | undefined {
  return db
    .prepare("SELECT id, transfer_status FROM documents WHERE id = ? AND type = 'transfer'")
    .get(id) as Row | undefined
}

function requireTransfer(db: DatabaseSync, id: string): { id: string; status: TransferStatus } {
  const row = getTransferRow(db, id)
  if (!row) throw notFound('Перемещение не найдено')
  const raw = str(row.transfer_status)
  const status: TransferStatus =
    raw === 'draft' || raw === 'in_transit' || raw === 'cancelled' ? raw : 'done'
  return { id: str(row.id), status }
}

// Сколько товара ещё можно отправить: физический остаток минус резерв
// неоплаченных заказов и минус перемещения, которые уже созданы или едут.
// excludeDocumentId — само перемещение при повторной проверке на отправке.
function availableForTransfer(
  db: DatabaseSync,
  warehouseId: string,
  productId: string,
  excludeDocumentId = '',
): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(ti.qty), 0) AS qty
       FROM document_items ti
       JOIN documents td ON td.id = ti.document_id
       WHERE td.type = 'transfer'
         AND td.transfer_status IN ('draft', 'in_transit')
         AND td.from_warehouse_id = ?
         AND ti.product_id = ?
         ${excludeDocumentId ? 'AND td.id <> ?' : ''}`,
    )
    .get(warehouseId, productId, ...(excludeDocumentId ? [excludeDocumentId] : [])) as
    | Row
    | undefined
  const inTransit = row ? num(row.qty) : 0
  return stockQty(db, warehouseId, productId) - reservedQty(db, warehouseId, productId) - inTransit
}

function assertCanShip(
  db: DatabaseSync,
  fromWarehouse: string,
  items: Array<{ productId: string; name: string; qty: number }>,
  documentId?: string,
): void {
  for (const item of items) {
    const available = availableForTransfer(db, fromWarehouse, item.productId, documentId)
    if (available < item.qty) {
      throw badRequest(
        `Недостаточно товара «${item.name}»: доступно ${available}, нужно ${item.qty}. ` +
          'Возможно, часть количества уже в другом перемещении или в неоплаченном заказе.',
      )
    }
  }
}

function nextDocumentNumber(db: DatabaseSync, type: 'transfer'): {
  seq: number
  number: string
} {
  const seqRow = db
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM documents WHERE type = ?')
    .get(type) as { next: number }
  const seq = Number(seqRow.next)
  return { seq, number: formatDocumentNumber(type, seq) }
}

export interface CreateTransferInput {
  fromPointId: string
  toPointId?: string | null
  comment?: unknown
  authorId: string
  items: DocumentItemInput[]
}

// Создание перемещения: документ появляется в списке и ждёт отправки.
// Остатки не меняются — до подтверждения товар числится за отправителем.
export function createTransfer(db: DatabaseSync, input: CreateTransferInput): StockDocumentDetail {
  const fromPoint = getPoint(db, input.fromPointId)
  if (!fromPoint) throw notFound('Торговая точка не найдена')
  if (!fromPoint.active) throw badRequest('Точка в архиве: перемещения по ней недоступны')

  if (typeof input.toPointId !== 'string' || !input.toPointId) {
    throw badRequest('Выберите точку, куда перемещается товар')
  }
  if (input.toPointId === fromPoint.id) {
    throw badRequest('Точка-получатель совпадает с точкой-отправителем')
  }
  const toPoint = getPoint(db, input.toPointId)
  if (!toPoint) throw notFound('Точка-получатель не найдена')
  if (!toPoint.active) throw badRequest('Точка-получатель в архиве')

  const items = prepareItems(db, input.items, 'transfer')
  const comment = optionalString(input.comment, 500)
  const createdAt = nowIso()

  return transaction(db, () => {
    assertCanShip(db, fromPoint.warehouseId, items)
    const { seq, number } = nextDocumentNumber(db, 'transfer')
    const documentId = uid()
    const total = roundMoney(items.reduce((sum, item) => sum + item.price * item.qty, 0))

    db.prepare(
      `INSERT INTO documents
         (id, type, seq, number, date, comment, from_warehouse_id, to_warehouse_id,
          total, items_count, author_id, created_at, transfer_status)
       VALUES (?, 'transfer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')`,
    ).run(
      documentId,
      seq,
      number,
      createdAt,
      comment,
      fromPoint.warehouseId,
      toPoint.warehouseId,
      total,
      items.length,
      input.authorId,
      createdAt,
    )

    for (const item of items) {
      // Остаток снимается только при подтверждении: до этого фиксируем
      // текущее количество, чтобы в карточке было видно, от чего считали.
      const before = stockQty(db, fromPoint.warehouseId, item.productId)
      db.prepare(
        `INSERT INTO document_items
           (id, document_id, product_id, name, unit, qty, price, cost, delta, stock_before, stock_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(
        uid(),
        documentId,
        item.productId,
        item.name,
        item.unit,
        item.qty,
        item.price,
        item.cost,
        before,
        before,
      )
    }

    const created = getDocument(db, documentId)
    if (!created) throw notFound('Перемещение создано, но не найдено — обновите страницу')
    return created
  })
}

// Отправка: «товар поехал». Остатки по-прежнему не меняются, но количество
// переходит в «в пути» и больше не доступно к продаже на складе-источнике.
export function shipTransfer(
  db: DatabaseSync,
  id: string,
  _authorId: string,
): StockDocumentDetail {
  return transaction(db, () => {
    const transfer = requireTransfer(db, id)
    if (transfer.status === 'in_transit') throw badRequest('Перемещение уже отправлено')
    if (transfer.status === 'done') throw badRequest('Перемещение уже подтверждено')
    if (transfer.status === 'cancelled') throw badRequest('Перемещение отменено')

    const document = getDocument(db, id)
    if (!document) throw notFound('Перемещение не найдено')
    if (!document.fromPointId) throw badRequest('У перемещения нет склада-отправителя')

    const fromPoint = getPoint(db, document.fromPointId)
    if (!fromPoint) throw notFound('Склад-отправитель не найден')
    assertCanShip(db, fromPoint.warehouseId, document.items, id)

    db.prepare(
      "UPDATE documents SET transfer_status = 'in_transit', shipped_at = ? WHERE id = ?",
    ).run(nowIso(), id)

    const updated = getDocument(db, id)
    if (!updated) throw notFound('Перемещение не найдено')
    return updated
  })
}

// Подтверждение приёмки: остатки меняются на обоих складах одной транзакцией.
// Если товара у отправителя уже не хватает (продали, списали), подтверждение
// отменяется целиком — склад не уйдёт в минус.
export function confirmTransfer(
  db: DatabaseSync,
  id: string,
  authorId: string,
): StockDocumentDetail {
  return transaction(db, () => {
    const transfer = requireTransfer(db, id)
    if (transfer.status === 'done') throw badRequest('Перемещение уже подтверждено')
    if (transfer.status === 'cancelled') throw badRequest('Перемещение отменено')
    if (transfer.status === 'draft') {
      throw badRequest('Сначала отметьте отправку товара, затем подтвердите приём')
    }

    const document = getDocument(db, id)
    if (!document) throw notFound('Перемещение не найдено')
    if (!document.fromPointId || !document.toPointId) {
      throw badRequest('У перемещения не указаны обе точки')
    }
    const fromPoint = getPoint(db, document.fromPointId)
    const toPoint = getPoint(db, document.toPointId)
    if (!fromPoint) throw notFound('Склад-отправитель не найден')
    if (!toPoint) throw notFound('Склад-получатель не найден')

    const createdAt = nowIso()
    for (const item of document.items) {
      const before = stockQty(db, fromPoint.warehouseId, item.productId)
      if (before < item.qty) {
        throw badRequest(
          `Недостаточно товара «${item.name}» на складе «${fromPoint.name}»: ` +
            `остаток ${before}, нужно ${item.qty}. Пополните склад или отмените перемещение.`,
        )
      }
      const afterSource = applyStock(db, fromPoint.warehouseId, item.productId, -item.qty)
      writeMove(db, id, fromPoint.warehouseId, item.productId, -item.qty, afterSource, createdAt)
      const afterDestination = applyStock(db, toPoint.warehouseId, item.productId, item.qty)
      writeMove(db, id, toPoint.warehouseId, item.productId, item.qty, afterDestination, createdAt)
      db.prepare(
        `UPDATE document_items
         SET delta = ?, stock_before = ?, stock_after = ?
         WHERE document_id = ? AND product_id = ?`,
      ).run(-item.qty, before, afterSource, id, item.productId)
    }

    db.prepare(
      `UPDATE documents
       SET transfer_status = 'done', confirmed_at = ?, confirmed_by = ?
       WHERE id = ?`,
    ).run(createdAt, authorId, id)

    const updated = getDocument(db, id)
    if (!updated) throw notFound('Перемещение не найдено')
    return updated
  })
}

// Отмена возможна до подтверждения: пока остатки не менялись, достаточно
// снять «в пути» и оставить товар на складе отправителя.
export function cancelTransfer(
  db: DatabaseSync,
  id: string,
  _authorId: string,
): StockDocumentDetail {
  return transaction(db, () => {
    const transfer = requireTransfer(db, id)
    if (transfer.status === 'done') throw badRequest('Принятое перемещение нельзя отменить')
    if (transfer.status === 'cancelled') throw badRequest('Перемещение уже отменено')

    db.prepare(
      "UPDATE documents SET transfer_status = 'cancelled', cancelled_at = ? WHERE id = ?",
    ).run(nowIso(), id)

    const updated = getDocument(db, id)
    if (!updated) throw notFound('Перемещение не найдено')
    return updated
  })
}


