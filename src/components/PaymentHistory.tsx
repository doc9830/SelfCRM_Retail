import { useState } from 'react'
import { formatDateTime, money } from '../../shared/format.js'
import type { SaleDetail, SalePayment, SaleStatus } from '../../shared/types.js'
import { api, errorText } from '../api'
import { Icon } from './Icons'
import { Button, ErrorNote, Modal } from './ui'

// История платежей заказа. Используется и в карточке, и на экране оплаты:
// удалять можно только ошибочно принятую оплату непроведённого заказа.
// «Предоплата» показывается только у предзаказа: обычная продажа на кассе —
// это оплата, даже если её приняли до проведения заказа.
export function PaymentHistory({
  payments,
  saleStatus,
  showAuthor = false,
  onDelete,
  deleteDisabledReason,
}: {
  payments: SalePayment[]
  saleStatus?: SaleStatus
  showAuthor?: boolean
  onDelete?: (payment: SalePayment) => void
  deleteDisabledReason?: string
}) {
  if (payments.length === 0) {
    return <div className="field-hint">Платежей пока нет.</div>
  }

  const prepayment = saleStatus === 'preorder'

  return (
    <div className="pay-history">
      {payments.map((payment) => (
        <div className="pay-history-item" key={payment.id}>
          <span className={`pay-history-icon pay-history-${payment.method}`}>
            <Icon name={payment.method === 'cash' ? 'cash' : 'card'} size={16} />
          </span>
          <span className="pay-history-text">
            <b>{payment.method === 'cash' ? 'Наличные' : 'Карта'}</b>
            <span className="cell-sub">
              {prepayment && payment.kind === 'prepayment' ? 'Предоплата' : 'Оплата'} ·{' '}
              {formatDateTime(payment.createdAt)}
              {showAuthor ? ` · ${payment.authorName}` : ''}
            </span>
          </span>
          <b className="pay-history-amount">{money(payment.amount)}</b>
          {onDelete && (
            <button
              type="button"
              className="icon-btn icon-btn-danger pay-history-delete"
              onClick={() => onDelete(payment)}
              disabled={Boolean(deleteDisabledReason)}
              title={deleteDisabledReason || 'Удалить оплату'}
              aria-label={`Удалить оплату ${money(payment.amount)}`}
            >
              <Icon name="trash" size={16} />
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

export function DeletePaymentModal({
  saleId,
  payment,
  onClose,
  onDeleted,
}: {
  saleId: string
  payment: SalePayment
  onClose: () => void
  onDeleted: (sale: SaleDetail) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function remove() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const updated = await api.delete<SaleDetail>(
        `/sales/${saleId}/payments/${payment.id}`,
      )
      onDeleted(updated)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="Удалить оплату" onClose={onClose}>
      <div className="hint-line">
        {payment.method === 'cash' ? 'Наличные' : 'Карта'} на сумму{' '}
        <strong>{money(payment.amount)}</strong> от {formatDateTime(payment.createdAt)} будут
        удалены из заказа без возможности восстановления.
      </div>
      <div className="shortage-note" style={{ marginTop: 12 }}>
        <div className="shortage-title">
          <Icon name="alert" size={17} /> Оплата уже учтена в кассе
        </div>
        <div className="hint-line">
          После удаления сумма вернётся в остаток к оплате, а итоги кассовой смены, в
          которой была принята оплата, пересчитаются.
        </div>
      </div>
      {error && (
        <div style={{ marginTop: 12 }}>
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}
      <div className="form-actions">
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          Отмена
        </Button>
        <Button variant="danger" icon="trash" onClick={() => void remove()} disabled={busy}>
          {busy ? 'Удаляем…' : 'Удалить оплату'}
        </Button>
      </div>
    </Modal>
  )
}
