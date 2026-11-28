import { useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDateTime, money, qty as fmtQty, round2, saleDiscountLabel } from '../../shared/format.js'
import type {
  FiscalReceipt,
  FiscalReceiptType,
  ReturnRefundMethod,
  SaleDetail,
  SalePayment,
} from '../../shared/types.js'
import { Icon } from '../components/Icons'
import { DeletePaymentModal, PaymentHistory } from '../components/PaymentHistory'
import { ExportMenu } from '../components/ExportMenu'
import { FiscalPrintDialog } from '../components/FiscalPrintDialog'
import { SaleStatusBadge } from '../components/SaleStatus'
import { Badge, Button, Card, ErrorNote, Field, Input, Loading, Modal } from '../components/ui'
import { navigate } from '../router'
import { useDownload } from '../download'

// Названия документов в карточке заказа: копия и возврат — тоже фискальные
// чеки, привязанные к продаже, поэтому подписи должны различаться.
const RECEIPT_TITLE: Record<FiscalReceiptType, string> = {
  sale: 'Чек продажи',
  refund: 'Чек возврата',
  copy: 'Копия чека',
  z_report: 'Отчёт смены',
  test: 'Тестовый чек',
}

// Карточка заказа — центральный экран продажи. Здесь видно состав, оплаты,
// возвраты и текущий статус. Чек открывается отдельной кнопкой: проведение
// заказа больше не выбрасывает продавца на печать.
export function SaleCard({ id }: { id: string }) {
  const { can, openShiftPointId, points, settings } = useApp()
  const [sale, setSale] = useState<SaleDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [preorderBusy, setPreorderBusy] = useState(false)
  const [returnOpen, setReturnOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [paymentToDelete, setPaymentToDelete] = useState<SalePayment | null>(null)
  // Повтор фискального чека: чек мог не напечататься из-за связи с ККТ.
  const [fiscalBusy, setFiscalBusy] = useState<string | null>(null)
  // Чек, который печатается из браузера через веб-сервер АТОЛ.
  const [printReceiptId, setPrintReceiptId] = useState<string | null>(null)
  const downloads = useDownload()

  // В браузерном режиме сервер оставляет чек в очереди: печатает вкладка
  // кассира. Диалог открывается сразу после проведения — как «Напечатать
  // чек?» в старой CRM.
  function openPrintIfNeeded(current: SaleDetail) {
    const pending = current.fiscal.find(
      (receipt) => receipt.deviceKind === 'browser' && receipt.status === 'queued',
    )
    if (pending) setPrintReceiptId(pending.id)
  }

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    setPaymentToDelete(null)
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

  async function fulfill() {
    if (!sale || busy || preorderBusy) return
    setBusy(true)
    setActionError('')
    setNotice('')
    try {
      const updated = await api.post<SaleDetail>(`/sales/${sale.id}/fulfill`)
      setSale(updated)
      setNotice('Заказ проведён. Чек доступен кнопкой «Чек».')
      openPrintIfNeeded(updated)
    } catch (caught) {
      setActionError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  // Перевод в предзаказ не трогает оплаты и склад: заказ просто попадает в
  // раздел «Предзаказы» и будет списан при выдаче.
  async function toPreorder() {
    if (!sale || busy || preorderBusy) return
    setPreorderBusy(true)
    setActionError('')
    setNotice('')
    try {
      const updated = await api.post<SaleDetail>(`/sales/${sale.id}/preorder`)
      setSale(updated)
      setNotice('Заказ переведён в предзаказ. Оплаты и склад не изменились.')
    } catch (caught) {
      setActionError(errorText(caught))
    } finally {
      setPreorderBusy(false)
    }
  }

  // Повтор несостоявшегося чека. Уже напечатанный чек сервер повторять
  // откажется — второй фискальный документ на тот же расчёт недопустим.
  async function retryFiscal(receiptId: string) {
    if (!sale || fiscalBusy) return
    setFiscalBusy(receiptId)
    setActionError('')
    setNotice('')
    try {
      const updated = await api.post<FiscalReceipt>(`/fiscal/receipts/${receiptId}/retry`)
      const fresh = await api.get<SaleDetail>(`/sales/${sale.id}`)
      setSale(fresh)
      if (updated.status === 'queued' && updated.deviceKind === 'browser') {
        setPrintReceiptId(updated.id)
        setNotice('')
      } else {
        setNotice(
          updated.status === 'printed'
            ? `Фискальный чек напечатан: ФД № ${updated.fdNumber}`
            : 'Чек снова не напечатался — проверьте ККТ в разделе «Оборудование».',
        )
      }
    } catch (caught) {
      setActionError(errorText(caught))
    } finally {
      setFiscalBusy(null)
    }
  }

  // Копия зарегистрированного чека нужна, если бумага потерялась или
  // покупатель просит дубликат. Копия не исправляет расчёт, а печатает новый
  // фискальный документ по тому же чеку, поэтому кнопка есть только у
  // напечатанных чеков.
  async function copyFiscal(receiptId: string) {
    if (!sale || fiscalBusy) return
    setFiscalBusy(receiptId)
    setActionError('')
    setNotice('')
    try {
      const copyReceipt = await api.post<FiscalReceipt>(`/fiscal/receipts/${receiptId}/copy`)
      const fresh = await api.get<SaleDetail>(`/sales/${sale.id}`)
      setSale(fresh)
      if (copyReceipt.status === 'queued' && copyReceipt.deviceKind === 'browser') {
        setPrintReceiptId(copyReceipt.id)
      } else {
        setNotice(
          copyReceipt.status === 'printed'
            ? `Копия чека напечатана: ФД № ${copyReceipt.fdNumber}`
            : 'Копия отправлена в очередь — проверьте статус в разделе «Оборудование».',
        )
      }
    } catch (caught) {
      setActionError(errorText(caught))
    } finally {
      setFiscalBusy(null)
    }
  }

  if (loading) return <Loading text="Открываем заказ…" />
  if (error || !sale) return <ErrorNote>{error || 'Заказ не найден'}</ErrorNote>

  const totalQty = sale.items.reduce((sum, item) => sum + item.qty, 0)
  const shiftPoint = points.find((point) => point.id === openShiftPointId)
  const shiftReady = Boolean(sale.pointId && openShiftPointId === sale.pointId)
  const canFulfill =
    sale.status !== 'paid' &&
    sale.status !== 'cancelled' &&
    sale.due <= 0 &&
    shiftReady
  const canReturn =
    sale.status === 'paid' && !sale.fullyReturned && can('salesCreate') && shiftReady
  const canEdit =
    can('salesCreate') && (sale.status === 'new' || sale.status === 'preorder')
  // Кнопка удаления видна всегда у непроведённого заказа. Если оплаты уже
  // приняты, модалка предупредит, что сначала нужно удалить их.
  const canDeleteOrder = canEdit
  const canDeletePayments = canEdit && sale.payments.length > 0

  return (
    <div className="section sale-card">
      <div className="section-head">
        <div>
          <div className="section-title">Заказ {sale.number}</div>
          <div className="hint-line">
            {formatDateTime(sale.date)} · {sale.pointName || '—'} ·{' '}
            {sale.customerName || sale.customerPhone || 'Без клиента'}{' '}
            <SaleStatusBadge status={sale.status} />
          </div>
        </div>
        <div className="toolbar sale-card-actions">
          <Button
            variant="ghost"
            icon="chevron-left"
            onClick={() =>
              navigate(can('salesView') ? { name: 'sales', id: null } : { name: 'preorders', id: null })
            }
          >
            {can('salesView') ? 'К продажам' : 'К предзаказам'}
          </Button>
          {canEdit && (
            <Button
              variant="outline"
              icon="edit"
              onClick={() => navigate({ name: 'saleEdit', id: sale.id })}
              disabled={!shiftReady}
              title={
                !shiftReady
                  ? 'Редактирование доступно только в смене точки заказа'
                  : 'Изменить состав, клиента, скидку и комментарий'
              }
            >
              Редактировать
            </Button>
          )}
          {canDeleteOrder && (
            <Button
              variant="danger"
              icon="trash"
              onClick={() => setDeleteOpen(true)}
              disabled={!shiftReady}
              title={
                !shiftReady
                  ? 'Удаление доступно только в смене точки заказа'
                  : 'Удалить непроведённый заказ'
              }
            >
              Удалить заказ
            </Button>
          )}
          {sale.status !== 'paid' && sale.status !== 'cancelled' && sale.due > 0 && (
            <Button
              icon="cash"
              onClick={() => navigate({ name: 'salePay', id: sale.id })}
              disabled={!shiftReady}
              title={!shiftReady ? 'Оплата доступна только в смене точки заказа' : undefined}
            >
              Оплата
            </Button>
          )}
          {canFulfill && (
            <Button icon="check" onClick={() => void fulfill()} disabled={busy || preorderBusy}>
              {busy ? 'Проводим…' : 'Провести заказ'}
            </Button>
          )}
          {sale.status === 'paid' && (
            <Button icon="receipt" onClick={() => navigate({ name: 'saleReceipt', id: sale.id })}>
              Чек
            </Button>
          )}
          {sale.status === 'paid' && (
            <Button
              variant="outline"
              icon="doc"
              onClick={() => navigate({ name: 'saleInvoice', id: sale.id })}
            >
              Товарный чек
            </Button>
          )}
          {canReturn && (
            <Button variant="danger" icon="arrow-up" onClick={() => setReturnOpen(true)}>
              Возврат
            </Button>
          )}
          <ExportMenu
            items={[
              {
                id: 'order',
                label: 'Заказ XLS',
                busy: downloads.busyKey === 'order',
                disabled: downloads.busyKey !== null,
                onClick: () =>
                  void downloads.run(
                    'order',
                    '/export/orders',
                    { id: sale.id },
                    `selfcrm-order-${sale.number}.xls`,
                  ),
              },
            ]}
          />
        </div>
      </div>

      {notice && <div className="notice-note">{notice}</div>}
      {actionError && <ErrorNote>{actionError}</ErrorNote>}
      {downloads.error && <ErrorNote>{downloads.error}</ErrorNote>}
      {!shiftReady && can('salesCreate') && (
        <div className="shift-warning">
          <Icon name="alert" size={18} />
          <span>
            {shiftPoint
              ? `Изменения по заказу доступны только на точке открытой смены «${shiftPoint.name}», а заказ оформлен на «${sale.pointName || '—'}».`
              : `Оплата, редактирование, проведение и возврат доступны после открытия кассовой смены на точке «${sale.pointName || '—'}».`}
          </span>
          <Button variant="outline" size="sm" icon="cash" onClick={() => navigate({ name: 'cash', id: null })}>
            Касса
          </Button>
        </div>
      )}
      {sale.shortages.length > 0 && sale.status !== 'paid' && (
        <div className="shortage-note">
          <div className="shortage-title">
            <Icon name="alert" size={17} /> Остаток уйдёт в минус
          </div>
          <div className="hint-line">
            {sale.shortages
              .map(
                (item) =>
                  `${item.name}: свободно ${fmtQty(item.available)}${
                    item.reserved > 0 ? `, в резерве ${fmtQty(item.reserved)}` : ''
                  }, нужно ${fmtQty(item.need)} — после продажи ${fmtQty(
                    item.available - item.need,
                  )}`,
              )
              .join(' · ')}
          </div>
          <div className="shortage-hint">
            Проведение разрешено: товар спишется, даже если остаток станет отрицательным.
          </div>
        </div>
      )}

      <div className="sale-card-grid">
        <div className="sale-card-main">
          <Card>
            <div className="pos-card-head">
              <div>
                <div className="pos-card-title">Состав заказа</div>
                <div className="pos-card-sub">
                  {sale.itemsCount} поз. · {fmtQty(totalQty)} ед.
                  {sale.discountTotal > 0 ? ` · ${saleDiscountLabel(sale)}` : ''}
                </div>
              </div>
              {sale.fullyReturned && <Badge tone="red">возвращён полностью</Badge>}
              {!sale.fullyReturned && sale.returnedTotal > 0 && (
                <Badge tone="amber">частичный возврат</Badge>
              )}
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Наименование</th>
                    <th className="num">Кол-во</th>
                    <th className="num">Цена</th>
                    <th className="num">Сумма</th>
                    <th className="num">Возвращено</th>
                  </tr>
                </thead>
                <tbody>
                  {sale.items.map((item, index) => (
                    <tr key={`${item.productId}-${index}`}>
                      <td>
                        <div className="cell-title">{item.name}</div>
                        {item.unit && item.unit !== 'шт' && <div className="cell-sub">{item.unit}</div>}
                      </td>
                      <td className="num">{fmtQty(item.qty)}</td>
                      <td className="num">{money(item.price)}</td>
                      <td className="num">{money(item.sum)}</td>
                      <td className="num muted">
                        {item.returnedQty > 0
                          ? `${fmtQty(item.returnedQty)} / ${fmtQty(item.qty)}`
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {sale.comment && <div className="sale-card-comment">Комментарий: {sale.comment}</div>}
          </Card>

          <Card>
            <div className="pos-card-title">Возвраты</div>
            {sale.returns.length === 0 ? (
              <div className="field-hint">Возвратов по заказу нет.</div>
            ) : (
              <div className="sale-return-list">
                {sale.returns.map((item) => (
                  <div className="sale-return-item" key={item.id}>
                    <div>
                      <b>{item.number}</b>
                      <span className="cell-sub">
                        {formatDateTime(item.date)} · {item.authorName}
                      </span>
                      <div className="cell-sub">
                        {item.items.map((line) => `${line.name} × ${line.qty}`).join(', ')}
                      </div>
                    </div>
                    <div className="sale-return-money">
                      <b>{money(item.returnedTotal)}</b>
                      <span className="cell-sub">
                        {item.refundMethod === 'none'
                          ? 'без возврата средств'
                          : `${item.refundMethod === 'cash' ? 'наличными' : 'на карту'} ${money(
                              item.refundTotal,
                            )}`}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>


        <aside className="sale-card-side">
          <Card>
            <div className="pos-card-title">Итого</div>
            <div className="pay-side-row">
              <span>Сумма позиций</span>
              <b>{money(sale.subtotal)}</b>
            </div>
            {sale.discountTotal > 0 && (
              <div className="pay-side-row pay-side-discount">
                <span>{saleDiscountLabel(sale)}</span>
                <b>−{money(sale.discountTotal)}</b>
              </div>
            )}
            <div className="pay-side-row pay-side-total">
              <span>К оплате</span>
              <b>{money(sale.total)}</b>
            </div>
            {sale.paidTotal > 0 && (
              <div className="pay-side-row">
                <span>Принято</span>
                <b>{money(sale.paidTotal)}</b>
              </div>
            )}
            {sale.prepaidTotal > 0 && (
              <div className="pay-side-row">
                <span>В том числе предоплата</span>
                <b>{money(sale.prepaidTotal)}</b>
              </div>
            )}
            <div className="pay-side-row pay-side-due">
              <span>Остаток</span>
              <b>{money(sale.due)}</b>
            </div>
            {sale.status === 'new' && can('salesCreate') && (
              <>
                <Button
                  className="sale-card-preorder"
                  variant="outline"
                  icon="clock"
                  onClick={() => void toPreorder()}
                  disabled={busy || preorderBusy || !shiftReady}
                  title={
                    !shiftReady
                      ? 'Перевод доступен только в смене точки заказа'
                      : 'Отложить заказ: склад не спишется, принятые оплаты сохранятся'
                  }
                >
                  {preorderBusy ? 'Переводим…' : 'Перевести в предзаказ'}
                </Button>
                <div className="field-hint sale-card-preorder-hint">
                  Заказ появится в «Предзаказах». Склад не спишется, принятые оплаты
                  сохранятся.
                </div>
              </>
            )}
            {sale.status === 'preorder' && (
              <div className="field-hint sale-card-preorder-hint">
                Заказ находится в предзаказах. Товар спишется при выдаче.
              </div>
            )}
            {sale.returnedTotal > 0 && (
              <>
                <div className="pay-side-row sale-card-return">
                  <span>Возвращено</span>
                  <b>−{money(sale.returnedTotal)}</b>
                </div>
                <div className="pay-side-row">
                  <span>Осталось в продаже</span>
                  <b>{money(sale.netTotal)}</b>
                </div>
                {sale.refundedTotal > 0 && (
                  <div className="pay-side-row">
                    <span>Возвращено средств</span>
                    <b>{money(sale.refundedTotal)}</b>
                  </div>
                )}
              </>
            )}
          </Card>

          <Card>
            <div className="pos-card-title">Платежи</div>
            <PaymentHistory
              payments={sale.payments}
              saleStatus={sale.status}
              onDelete={canDeletePayments ? setPaymentToDelete : undefined}
              deleteDisabledReason={
                canDeletePayments && !shiftReady
                  ? 'Удаление оплаты доступно только в смене точки заказа'
                  : undefined
              }
            />
          </Card>

          {/* Фискальные чеки видит тот, кто отвечает за оборудование. Продавцу
              блок показывается, если чек печатается из его браузера: иначе
              после «Позже» он не найдёт, как напечатать чек. */}
          {(can('fiscalManage') || sale.fiscal.some((receipt) => receipt.deviceKind === 'browser')) &&
            sale.fiscal.length > 0 && (
            <Card>
              <div className="pos-card-title">Фискальные чеки</div>
              {sale.fiscal.map((receipt) => (
                <div className="fiscal-line" key={receipt.id}>
                  <div className="fiscal-line-body">
                    <div className="cell-title">
                      {RECEIPT_TITLE[receipt.type]}{' '}
                      {receipt.status === 'printed' ? (
                        <Badge tone="green">напечатан</Badge>
                      ) : receipt.status === 'failed' ? (
                        <Badge tone="red">ошибка</Badge>
                      ) : receipt.status === 'skipped' ? (
                        <Badge tone="amber">без чека</Badge>
                      ) : (
                        <Badge tone="amber">в очереди</Badge>
                      )}
                    </div>
                    <div className="cell-sub">
                      {receipt.deviceName} · {money(receipt.total)}
                    </div>
                    {receipt.status === 'printed' ? (
                      <div className="cell-sub">
                        ФД № {receipt.fdNumber} · ФПД {receipt.fiscalSign}
                        {receipt.shiftNumber && receipt.shiftNumber !== '0'
                          ? ` · смена ${receipt.shiftNumber}`
                          : ''}
                      </div>
                    ) : receipt.error ? (
                      <div className="field-error">{receipt.error}</div>
                    ) : null}
                  </div>
                  {settings.fiscalEnabled &&
                    receipt.deviceKind === 'browser' &&
                    (receipt.status === 'queued' || receipt.status === 'failed') && (
                      <Button
                        size="sm"
                        variant="outline"
                        icon="print"
                        disabled={fiscalBusy !== null}
                        onClick={() => setPrintReceiptId(receipt.id)}
                      >
                        Напечатать
                      </Button>
                    )}
                  {settings.fiscalEnabled &&
                    receipt.deviceKind !== 'browser' &&
                    receipt.status !== 'printed' && (
                      <Button
                        size="sm"
                        variant="outline"
                        icon="repeat"
                        disabled={fiscalBusy !== null}
                        onClick={() => void retryFiscal(receipt.id)}
                      >
                        Повторить
                      </Button>
                    )}
                  {settings.fiscalEnabled &&
                    receipt.status === 'printed' &&
                    receipt.type !== 'copy' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="print"
                        disabled={fiscalBusy !== null}
                        onClick={() => void copyFiscal(receipt.id)}
                        title="Напечатать копию чека"
                      >
                        Копия
                      </Button>
                    )}
                </div>
              ))}
              {!settings.fiscalEnabled && (
                <div className="hint-line">
                  Фискализация выключена в настройках CRM: это история прошлых чеков, новые чеки не
                  печатаются. Включить режим может администратор.
                </div>
              )}
            </Card>
          )}
        </aside>
      </div>

      {paymentToDelete && (
        <DeletePaymentModal
          saleId={sale.id}
          payment={paymentToDelete}
          onClose={() => setPaymentToDelete(null)}
          onDeleted={(updated) => {
            setSale(updated)
            setPaymentToDelete(null)
            setActionError('')
            setNotice(
              updated.due > 0
                ? `Оплата удалена. Осталось оплатить ${money(updated.due)}.`
                : 'Оплата удалена. Заказ снова полностью оплачен.',
            )
          }}
        />
      )}

      {returnOpen && (
        <ReturnModal
          sale={sale}
          onClose={() => setReturnOpen(false)}
          onDone={(updated) => {
            setSale(updated)
            setReturnOpen(false)
            setNotice('Возврат оформлен. Позиции вернулись на склад.')
            openPrintIfNeeded(updated)
          }}
        />
      )}

      {deleteOpen && (
        <DeleteOrderModal
          sale={sale}
          onClose={() => setDeleteOpen(false)}
          onDeleted={() => {
            setDeleteOpen(false)
            // После удаления карточка больше не существует. Возвращаемся в
            // тот раздел, откуда заказ логичнее искать: предзаказы или продажи.
            navigate(
              sale.status === 'preorder' && can('salesCreate')
                ? { name: 'preorders', id: null }
                : can('salesView')
                  ? { name: 'sales', id: null }
                  : { name: 'preorders', id: null },
            )
          }}
        />
      )}

      {printReceiptId && (
        <FiscalPrintDialog
          receiptId={printReceiptId}
          onClose={() => setPrintReceiptId(null)}
          onUpdated={() => {
            void api
              .get<SaleDetail>(`/sales/${sale.id}`)
              .then(setSale)
              .catch(() => undefined)
          }}
        />
      )}
    </div>
  )
}


function DeleteOrderModal({
  sale,
  onClose,
  onDeleted,
}: {
  sale: SaleDetail
  onClose: () => void
  onDeleted: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const hasPayments = sale.payments.length > 0
  const paymentsTotal = round2(
    sale.payments.reduce((sum, payment) => sum + payment.amount, 0),
  )

  async function remove() {
    if (busy || hasPayments) return
    setBusy(true)
    setError('')
    try {
      await api.delete<{ ok: boolean }>(`/sales/${sale.id}`)
      onDeleted()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="Удалить заказ" onClose={onClose}>
      {hasPayments ? (
        <>
          <div className="hint-line">
            Заказ <strong>{sale.number}</strong> на сумму <strong>{money(sale.total)}</strong>{' '}
            пока нельзя удалить: по нему принято оплат на <strong>{money(paymentsTotal)}</strong>{' '}
            ({sale.payments.length}).
          </div>
          <div className="shortage-note" style={{ marginTop: 12 }}>
            <div className="shortage-title">
              <Icon name="alert" size={17} /> Сначала удалите оплаты
            </div>
            <div className="hint-line">
              Удалите все платежи в блоке «Платежи» карточки заказа. После этого кнопка
              удаления заказа станет доступна, а склад и резерв не изменятся.
            </div>
          </div>
        </>
      ) : (
        <div className="hint-line">
          Заказ <strong>{sale.number}</strong> на сумму <strong>{money(sale.total)}</strong>{' '}
          будет удалён без возможности восстановления. Склад по этому заказу не списывался,
          оплат по нему нет.
        </div>
      )}
      {error && (
        <div style={{ marginTop: 12 }}>
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}
      <div className="form-actions">
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          Отмена
        </Button>
        <Button
          variant="danger"
          icon="trash"
          onClick={() => void remove()}
          disabled={busy || hasPayments}
          title={hasPayments ? 'Сначала удалите оплаты по заказу' : undefined}
        >
          {busy ? 'Удаляем…' : 'Удалить заказ'}
        </Button>
      </div>
    </Modal>
  )
}


function ReturnModal({
  sale,
  onClose,
  onDone,
}: {
  sale: SaleDetail
  onClose: () => void
  onDone: (sale: SaleDetail) => void
}) {
  const [qty, setQty] = useState<Record<string, string>>({})
  const [method, setMethod] = useState<ReturnRefundMethod>('none')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const ratio = sale.subtotal > 0 ? sale.total / sale.subtotal : 1

  const selected = sale.items
    .map((item) => {
      const value = Math.max(0, Math.trunc(Number(qty[item.productId] ?? 0) || 0))
      return { item, qty: Math.min(value, item.returnableQty) }
    })
    .filter((line) => line.qty > 0)
  const returnedTotal = round2(
    selected.reduce((sum, line) => sum + round2(line.item.price * ratio) * line.qty, 0),
  )

  function setAll() {
    const next: Record<string, string> = {}
    for (const item of sale.items) {
      if (item.returnableQty > 0) next[item.productId] = String(item.returnableQty)
    }
    setQty(next)
  }

  async function submit() {
    if (busy) return
    if (selected.length === 0) {
      setError('Укажите количество возвращаемых позиций')
      return
    }
    if (method !== 'none' && returnedTotal <= 0) {
      setError('Сумма возврата нулевая — выберите «Без возврата средств»')
      return
    }
    setBusy(true)
    setError('')
    try {
      const updated = await api.post<SaleDetail>(`/sales/${sale.id}/returns`, {
        items: selected.map((line) => ({ productId: line.item.productId, qty: line.qty })),
        refundMethod: method,
      })
      onDone(updated)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={`Возврат по заказу ${sale.number}`} onClose={onClose} wide>
      <div className="return-modal">
        <div className="hint-line">
          Выберите позиции и количество. Товар вернётся на склад, а в истории движения появится
          запись «Возврат по заказу № {sale.number}».
        </div>
        <div className="table-wrap">
          <table className="table return-table">
            <thead>
              <tr>
                <th>Наименование</th>
                <th className="num">Продано</th>
                <th className="num">Уже возвращено</th>
                <th className="num">Можно вернуть</th>
                <th className="num">Возврат</th>
              </tr>
            </thead>
            <tbody>
              {sale.items.map((item, index) => (
                <tr key={`${item.productId}-${index}`}>
                  <td>{item.name}</td>
                  <td className="num">{fmtQty(item.qty)}</td>
                  <td className="num muted">{fmtQty(item.returnedQty)}</td>
                  <td className="num">{fmtQty(item.returnableQty)}</td>
                  <td className="num">
                    <Input
                      type="number"
                      min={0}
                      max={item.returnableQty}
                      step={1}
                      value={qty[item.productId] ?? '0'}
                      disabled={item.returnableQty <= 0}
                      onChange={(event) =>
                        setQty((prev) => ({ ...prev, [item.productId]: event.target.value }))
                      }
                      aria-label={`Возврат ${item.name}`}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="return-method">
          <Field label="Возврат средств">
            <div className="return-methods">
              {(
                [
                  ['none', 'Без возврата средств'],
                  ['cash', 'Наличными'],
                  ['card', 'На карту'],
                ] as Array<[ReturnRefundMethod, string]>
              ).map(([value, label]) => (
                <label className="return-method-option" key={value}>
                  <input
                    type="radio"
                    name="return-method"
                    value={value}
                    checked={method === value}
                    onChange={() => setMethod(value)}
                  />
                  {label}
                </label>
              ))}
            </div>
          </Field>
          <div className="return-total">
            <span>Стоимость возврата</span>
            <b>{money(returnedTotal)}</b>
          </div>
          {method !== 'none' && (
            <div className="return-total">
              <span>К возврату клиенту</span>
              <b>{money(returnedTotal)}</b>
            </div>
          )}
        </div>

        <div className="return-actions">
          <Button variant="outline" type="button" onClick={setAll} disabled={busy}>
            Вернуть всё
          </Button>
          <span className="print-toolbar-spacer" />
          <Button variant="ghost" type="button" onClick={onClose} disabled={busy}>
            Отмена
          </Button>
          <Button icon="check" type="button" onClick={() => void submit()} disabled={busy}>
            {busy ? 'Оформляем…' : 'Оформить возврат'}
          </Button>
        </div>
        {error && <ErrorNote>{error}</ErrorNote>}
      </div>
    </Modal>
  )
}

