import { useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { formatDateTime, qty as fmtQty } from '../../shared/format.js'
import { DOCUMENT_TYPE_LABEL } from '../../shared/documents.js'
import type { StockMovement } from '../../shared/types.js'
import { ErrorNote, Loading, Modal } from './ui'
import { Icon } from './Icons'
import { routeHref } from '../router'

// История движения товара по складу точки: каждая строка — проведённый
// документ. Так видно, пришёл товар, ушёл или был пересчитан. Компонент
// общий: его открывают из объединённого каталога и склада.

export interface MovementHistoryRow {
  productId: string
  name: string
  qty: number
  unit: string
}

export function MovementHistory({
  row,
  onClose,
}: {
  row: MovementHistoryRow
  onClose: () => void
}) {
  const [items, setItems] = useState<StockMovement[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    api
      .get<StockMovement[]>('/stock/movements', { query: { productId: row.productId } })
      .then((data) => {
        if (alive) setItems(data)
      })
      .catch((caught) => {
        if (alive) setError(errorText(caught))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [row.productId])

  return (
    <Modal title={`История: ${row.name}`} onClose={onClose}>
      <div className="hint-line" style={{ marginBottom: 10 }}>
        Сейчас на складе {fmtQty(row.qty)} {row.unit}
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {loading ? (
        <Loading />
      ) : items.length === 0 ? (
        <div className="hint-line">Движений по этому товару ещё не было.</div>
      ) : (
        <div className="movements">
          {items.map((item) => (
            <div className="movement" key={item.id}>
              <span className="cell-sub">{formatDateTime(item.date)}</span>
              <span>
                {item.saleId ? (
                  <a
                    className="movement-link"
                    href={routeHref({ name: 'saleCard', id: item.saleId })}
                    title="Открыть заказ"
                  >
                    {DOCUMENT_TYPE_LABEL[item.documentType]} № {item.documentNumber}
                    <Icon name="chevron-right" size={14} />
                  </a>
                ) : (
                  <>
                    {DOCUMENT_TYPE_LABEL[item.documentType]} № {item.documentNumber}
                  </>
                )}
                {item.note && item.note !== item.documentNumber ? (
                  <span className="cell-sub"> · {item.note}</span>
                ) : null}
              </span>
              <span className="movement-qty cell-sub">остаток {fmtQty(item.qtyAfter)}</span>
              <span
                className={`movement-delta ${item.delta >= 0 ? 'movement-in' : 'movement-out'}`}
              >
                {item.delta > 0 ? '+' : ''}
                {fmtQty(item.delta)}
              </span>
            </div>
          ))}
        </div>
      )}
    </Modal>
  )
}
