import { useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { companyForPoint } from '../company'
import { useApp } from '../context'
import { formatDateTime, money, qty as fmtQty, saleDiscountLabel } from '../../shared/format.js'
import type { SaleDetail } from '../../shared/types.js'
import { SaleStatusBadge } from '../components/SaleStatus'
import { Button, ErrorNote, Loading } from '../components/ui'
import { navigate } from '../router'

// Чек продажи. Открывается только по кнопке «Чек» из карточки заказа,
// журнала продаж или документов. Неоплаченный заказ тоже можно открыть —
// но вместо печати показывается ссылка на оплату: чек печатается после выдачи.

export function SaleReceipt({ id }: { id: string }) {
  const { can } = useApp()
  const [sale, setSale] = useState<SaleDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!id) {
      setError('Заказ не выбран')
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    api
      .get<SaleDetail>(`/sales/${id}`)
      .then((data) => {
        if (alive) setSale(data)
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
  }, [id])

  function toCard() {
    navigate({ name: 'saleCard', id: id })
  }

  function toSales() {
    navigate(can('salesView') ? { name: 'sales', id: null } : { name: 'preorders', id: null })
  }

  return (
    <div className="print-screen">
      <div className="print-toolbar">
        <Button variant="outline" icon="chevron-left" onClick={toCard}>
          К заказу
        </Button>
        <Button variant="ghost" icon="doc" onClick={toSales}>
          {can('salesView') ? 'К продажам' : 'К предзаказам'}
        </Button>
        {can('salesCreate') && (
          <Button
            variant="outline"
            icon="cart"
            onClick={() => navigate({ name: 'saleNew', id: null })}
          >
            Новый заказ
          </Button>
        )}
        {can('salesCreate') && sale && sale.status !== 'paid' && (
          <Button icon="cash" onClick={() => navigate({ name: 'salePay', id: sale.id })}>
            Оплатить заказ
          </Button>
        )}
        <Button variant="ghost" icon="refresh" onClick={() => window.location.reload()}>
          Обновить
        </Button>
        <span className="print-toolbar-spacer" />
        {sale?.status === 'paid' && (
          <Button
            variant="outline"
            icon="doc"
            onClick={() => navigate({ name: 'saleInvoice', id: sale.id })}
          >
            Товарный чек
          </Button>
        )}
        {can('documentsPrint') && sale?.status === 'paid' && (
          <Button icon="print" onClick={() => window.print()}>
            Печать чека
          </Button>
        )}
      </div>

      {loading ? (
        <Loading />
      ) : error || !sale ? (
        <ErrorNote>{error || 'Заказ не найден'}</ErrorNote>
      ) : (
        <Receipt sale={sale} />
      )}
    </div>
  )
}

function Receipt({ sale }: { sale: SaleDetail }) {
  const { company, points } = useApp()
  const receiptCompany = companyForPoint(company, points, sale.pointId)
  const meta = [
    receiptCompany.address,
    receiptCompany.phone && `тел. ${receiptCompany.phone}`,
    receiptCompany.inn && `ИНН ${receiptCompany.inn}`,
  ]
    .filter(Boolean)
    .join(' · ')
  const totalQty = sale.items.reduce((sum, item) => sum + item.qty, 0)

  return (
    <div className="receipt-sheet">
      <div className="receipt-company">{receiptCompany.name || 'Организация'}</div>
      {meta && <div className="receipt-meta">{meta}</div>}

      <div className="receipt-title">
        {sale.status === 'paid' ? 'Чек продажи' : 'Заказ'}
      </div>
      <div className="receipt-meta">
        № {sale.number} от {formatDateTime(sale.date)}
        {sale.paidAt ? ` · оплачен ${formatDateTime(sale.paidAt)}` : ''}
      </div>
      <div className="receipt-meta">Точка: {sale.pointName || '—'}</div>
      <div className="receipt-meta">Продавец: {sale.authorName}</div>
      <div className="receipt-meta">
        Покупатель: {sale.customerName || sale.customerPhone || 'Без клиента'}
        {sale.customerName && sale.customerPhone ? `, ${sale.customerPhone}` : ''}
      </div>
      {sale.status !== 'paid' && (
        <div className="receipt-status">
          <SaleStatusBadge status={sale.status} />
        </div>
      )}

      <table className="receipt-table">
        <thead>
          <tr>
            <th>№</th>
            <th>Наименование</th>
            <th className="num">Кол-во</th>
            <th className="num">Цена</th>
            <th className="num">Сумма</th>
          </tr>
        </thead>
        <tbody>
          {sale.items.map((item, index) => (
            <tr key={`${item.productId}-${index}`}>
              <td>{index + 1}</td>
              <td>
                {item.name}
                {item.unit && item.unit !== 'шт' ? ` (${item.unit})` : ''}
              </td>
              <td className="num">{fmtQty(item.qty)}</td>
              <td className="num">{money(item.price)}</td>
              <td className="num">{money(item.sum)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {sale.discountTotal > 0 && (
        <div className="receipt-lines">
          <div>
            <span>{saleDiscountLabel(sale)}</span>
            <span>−{money(sale.discountTotal)}</span>
          </div>
        </div>
      )}

      <div className="receipt-sum">
        <span>
          Позиций: {sale.itemsCount} · {fmtQty(totalQty)} ед.
        </span>
        <span className="receipt-total">{money(sale.total)}</span>
      </div>

      {sale.status === 'paid' && (
        <div className="receipt-payments">
          {sale.paidCash > 0 && (
            <div>
              <span>Наличными</span>
              <span>{money(sale.paidCash)}</span>
            </div>
          )}
          {sale.paidCard > 0 && (
            <div>
              <span>Картой</span>
              <span>{money(sale.paidCard)}</span>
            </div>
          )}
          {sale.paidCash === 0 && sale.paidCard === 0 && sale.paidTotal > 0 && (
            <div>
              <span>Оплачено</span>
              <span>{money(sale.paidTotal)}</span>
            </div>
          )}
          {sale.prepaidTotal > 0 && (
            <div>
              <span>В том числе предоплата</span>
              <span>{money(sale.prepaidTotal)}</span>
            </div>
          )}
        </div>
      )}

      {sale.status !== 'paid' && sale.paidTotal > 0 && (
        <div className="receipt-payments">
          <div>
            <span>Принято предоплат</span>
            <span>{money(sale.paidTotal)}</span>
          </div>
          {sale.payments.map((payment) => (
            <div key={payment.id}>
              <span>{payment.method === 'cash' ? 'Наличными' : 'Картой'}</span>
              <span>{money(payment.amount)}</span>
            </div>
          ))}
          <div>
            <span>Осталось оплатить</span>
            <span>{money(sale.due)}</span>
          </div>
        </div>
      )}

      {sale.returns.length > 0 && (
        <div className="receipt-payments">
          {sale.returns.map((item) => (
            <div key={item.id}>
              <span>
                Возврат {item.number}
                {item.refundMethod === 'none'
                  ? ' (без возврата средств)'
                  : ` (${item.refundMethod === 'cash' ? 'наличными' : 'картой'} ${money(
                      item.refundTotal,
                    )})`}
              </span>
              <span>−{money(item.returnedTotal)}</span>
            </div>
          ))}
          <div>
            <span>Осталось в продаже</span>
            <span>{money(sale.netTotal)}</span>
          </div>
        </div>
      )}

      {sale.fiscal.length > 0 && (
        <div className="receipt-fiscal">
          {sale.fiscal.map((receipt) =>
            receipt.status === 'printed' ? (
              <div key={receipt.id}>
                {receipt.type === 'refund'
                  ? 'Чек возврата'
                  : receipt.type === 'copy'
                    ? 'Копия чека'
                    : 'Фискальный чек'}
                : ФД № {receipt.fdNumber} · ФПД {receipt.fiscalSign}
                {receipt.shiftNumber && receipt.shiftNumber !== '0'
                  ? ` · смена ${receipt.shiftNumber}`
                  : ''}
                {receipt.deviceName ? ` · ${receipt.deviceName}` : ''}
              </div>
            ) : receipt.status === 'queued' ? (
              <div key={receipt.id}>Фискальный чек в очереди на печать</div>
            ) : (
              <div key={receipt.id} className="receipt-fiscal-warning">
                Фискальный чек не зарегистрирован
                {receipt.error ? `: ${receipt.error}` : ''}
              </div>
            ),
          )}
        </div>
      )}

      {sale.comment && <div className="receipt-comment">Примечание: {sale.comment}</div>}

      {sale.status === 'paid' ? (
        <div className="receipt-thanks">Спасибо за покупку!</div>
      ) : (
        <div className="receipt-unpaid">
          Заказ ещё не оплачен. Чек печатается после оплаты и выдачи.
        </div>
      )}
    </div>
  )
}
