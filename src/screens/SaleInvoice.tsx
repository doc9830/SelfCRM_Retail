import { useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { companyForPoint } from '../company'
import { useApp } from '../context'
import {
  formatDate,
  formatDateTime,
  money,
  qty as fmtQty,
  saleDiscountLabel,
} from '../../shared/format.js'
import type { SaleDetail } from '../../shared/types.js'
import { Button, ErrorNote, Loading } from '../components/ui'
import { navigate } from '../router'

// Полноразмерный товарный чек на A4. Это отдельная печатная форма продажи:
// узкий чек печатается на кассовой ленте, а здесь продавец получает лист
// с реквизитами организации, покупателем, таблицей товаров и подписями.
// Документ не хранится отдельно — он всегда собирается из оплаченного заказа.
export function SaleInvoice({ id }: { id: string }) {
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

  const canPrint = can('documentsPrint') && sale?.status === 'paid'

  return (
    <div className="print-screen">
      <div className="print-toolbar">
        <Button
          variant="outline"
          icon="chevron-left"
          onClick={() => navigate({ name: 'saleReceipt', id })}
        >
          К чеку
        </Button>
        <Button variant="ghost" icon="cart" onClick={() => navigate({ name: 'saleCard', id })}>
          К заказу
        </Button>
        <Button variant="ghost" icon="refresh" onClick={() => window.location.reload()}>
          Обновить
        </Button>
        <span className="print-toolbar-spacer" />
        {canPrint && (
          <Button icon="print" onClick={() => window.print()}>
            Печать
          </Button>
        )}
      </div>

      {loading ? (
        <Loading />
      ) : error || !sale ? (
        <ErrorNote>{error || 'Заказ не найден'}</ErrorNote>
      ) : sale.status !== 'paid' ? (
        <ErrorNote>Товарный чек доступен после оплаты и проведения заказа.</ErrorNote>
      ) : (
        <Invoice sale={sale} />
      )}
    </div>
  )
}

function Invoice({ sale }: { sale: SaleDetail }) {
  const { company, points } = useApp()
  const invoiceCompany = companyForPoint(company, points, sale.pointId)
  const companyMeta = [
    invoiceCompany.inn && `ИНН ${invoiceCompany.inn}`,
    invoiceCompany.kpp && `КПП ${invoiceCompany.kpp}`,
    invoiceCompany.ogrn && `ОГРН ${invoiceCompany.ogrn}`,
    invoiceCompany.address,
    invoiceCompany.phone && `тел. ${invoiceCompany.phone}`,
    invoiceCompany.email,
  ]
    .filter(Boolean)
    .join(' · ')
  const totalQty = sale.items.reduce((sum, item) => sum + item.qty, 0)
  const paymentParts = [
    sale.paidCash > 0 ? `наличными ${money(sale.paidCash)}` : '',
    sale.paidCard > 0 ? `картой ${money(sale.paidCard)}` : '',
  ].filter(Boolean)
  const paymentText =
    paymentParts.length > 0
      ? paymentParts.join(' · ')
      : sale.paidTotal > 0
        ? `принято ${money(sale.paidTotal)}`
        : '—'
  const hasDiscount = sale.discountTotal > 0

  return (
    <div className="print-page invoice-page">
      <div className="invoice-header">
        <div className="print-company">{invoiceCompany.name || 'Организация'}</div>
        {companyMeta && <div className="print-company-meta">{companyMeta}</div>}
        <div className="invoice-title">Товарный чек</div>
        <div className="invoice-number">
          № {sale.number} от {formatDate(sale.date)}
        </div>
      </div>

      <div className="invoice-info">
        <div className="invoice-info-item">
          <span>Покупатель</span>
          <b>{sale.customerName || '—'}</b>
        </div>
        <div className="invoice-info-item">
          <span>Телефон покупателя</span>
          <b>{sale.customerPhone || '—'}</b>
        </div>
        <div className="invoice-info-item">
          <span>Торговая точка</span>
          <b>{sale.pointName || '—'}</b>
        </div>
        <div className="invoice-info-item">
          <span>Оформил</span>
          <b>{sale.authorName}</b>
        </div>
      </div>

      <table className="print-table invoice-table">
        <thead>
          <tr>
            <th style={{ width: 34 }}>№</th>
            <th>Наименование товара</th>
            <th style={{ width: 64 }}>Ед.</th>
            <th className="num" style={{ width: 82 }}>Кол-во</th>
            <th className="num" style={{ width: 112 }}>Цена</th>
            <th className="num" style={{ width: 124 }}>Сумма</th>
          </tr>
        </thead>
        <tbody>
          {sale.items.map((item, index) => (
            <tr key={`${item.productId}-${index}`}>
              <td>{index + 1}</td>
              <td>{item.name}</td>
              <td>{item.unit || 'шт'}</td>
              <td className="num">{fmtQty(item.qty)}</td>
              <td className="num">{money(item.price)}</td>
              <td className="num">{money(item.sum)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={5}>Итого</td>
            <td className="num">{money(sale.subtotal)}</td>
          </tr>
          {hasDiscount && (
            <tr className="invoice-discount-row">
              <td colSpan={5}>{saleDiscountLabel(sale)}</td>
              <td className="num">−{money(sale.discountTotal)}</td>
            </tr>
          )}
          <tr className="invoice-total-row">
            <td colSpan={5}>Всего к оплате</td>
            <td className="num">{money(sale.total)}</td>
          </tr>
        </tfoot>
      </table>

      <div className="invoice-payment">
        <span>Оплата</span>
        <b>{paymentText}</b>
      </div>

      {sale.prepaidTotal > 0 && (
        <div className="invoice-payment">
          <span>В том числе предоплата</span>
          <b>{money(sale.prepaidTotal)}</b>
        </div>
      )}

      {sale.returns.length > 0 && (
        <div className="invoice-returns">
          <div>
            <span>Возвращено по заказу</span>
            <span>−{money(sale.returnedTotal)}</span>
          </div>
          {sale.refundedTotal > 0 && (
            <div>
              <span>Возвращено покупателю</span>
              <span>{money(sale.refundedTotal)}</span>
            </div>
          )}
          <div>
            <span>Осталось в продаже</span>
            <span>{money(sale.netTotal)}</span>
          </div>
        </div>
      )}

      {sale.comment && <div className="print-comment">Примечание: {sale.comment}</div>}

      <div className="invoice-position-count">
        Позиций: {sale.itemsCount} · {fmtQty(totalQty)} ед.
      </div>

      <div className="print-signs invoice-signs">
        <div>
          <div className="invoice-sign-role">Продавец</div>
          <div className="invoice-sign-name">{sale.authorName}</div>
          <div className="print-sign-line">подпись</div>
        </div>
        <div>
          <div className="invoice-sign-role">Покупатель</div>
          <div className="invoice-sign-name">{sale.customerName || '—'}</div>
          <div className="print-sign-line">подпись</div>
        </div>
      </div>

      <div className="invoice-thanks">Спасибо за покупку!</div>
      <div className="print-note">
        Документ сформирован {formatDateTime(new Date().toISOString())}. Заказ {sale.number}.
      </div>
    </div>
  )
}

