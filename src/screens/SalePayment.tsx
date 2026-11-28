import { useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDateTime, money, qty as fmtQty, round2, saleDiscountLabel } from '../../shared/format.js'
import type { PaymentMethod, SaleDetail, SalePayment } from '../../shared/types.js'
import { Icon } from '../components/Icons'
import { DeletePaymentModal, PaymentHistory } from '../components/PaymentHistory'
import { FiscalPrintDialog } from '../components/FiscalPrintDialog'
import { SaleStatusBadge } from '../components/SaleStatus'
import { Button, Card, ErrorNote, Field, Input, Loading, Modal, cx } from '../components/ui'
import { navigate } from '../router'

// Страница оплаты. Каждый введённый платёж сохраняется сразу: пока сумма
// не закрыта, он считается предоплатой. Поэтому уход в другой раздел не
// теряет деньги. Когда долг закрыт, заказ проводится отдельной кнопкой,
// а чек открывается только по кнопке «Чек».
//
// Для наличных в поле вводится сумма, которую дал покупатель. Если она
// больше остатка, в заказ попадает только остаток, а разница показывается
// как сдача и не увеличивает выручку.
export function SalePayment({ id }: { id: string }) {
  const { can, openShiftPointId, points } = useApp()
  const [sale, setSale] = useState<SaleDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [methodOpen, setMethodOpen] = useState<PaymentMethod | null>(null)
  const [methodAmount, setMethodAmount] = useState('')
  const [paymentToDelete, setPaymentToDelete] = useState<SalePayment | null>(null)
  // Чек, который печатается из браузера через локальный веб-сервер АТОЛ.
  const [printReceiptId, setPrintReceiptId] = useState<string | null>(null)

  function openPrintIfNeeded(current: SaleDetail) {
    const pending = current.fiscal.find(
      (receipt) => receipt.deviceKind === 'browser' && receipt.status === 'queued',
    )
    if (pending) setPrintReceiptId(pending.id)
  }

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
        if (alive) {
          setSale(data)
          setMethodOpen(null)
          setMethodAmount('')
          setPaymentToDelete(null)
        }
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

  const due = sale?.due ?? 0
  const total = sale?.total ?? 0
  const paidPercent =
    total <= 0 ? 100 : Math.min(100, Math.max(0, Math.round(((sale?.paidTotal ?? 0) / total) * 100)))
  const paidTone = paidPercent >= 100 ? 'full' : paidPercent >= 50 ? 'mid' : 'low'
  const amount = Math.max(0, round2(Number(methodAmount) || 0))
  const isCash = methodOpen === 'cash'
  // Для нала сумма в поле — это деньги от покупателя, а не платёж. В заказ
  // уходит только остаток к оплате, всё сверх него становится сдачей.
  const paymentAmount = isCash ? Math.min(amount, due) : amount
  const cashChange = isCash ? Math.max(0, round2(amount - due)) : 0
  const amountTooMuch = !isCash && amount > due + 0.005

  function openMethod(method: PaymentMethod) {
    setActionError('')
    setNotice('')
    setMethodOpen(method)
    setMethodAmount(due > 0 ? String(due) : '')
  }

  async function confirmMethod() {
    if (!sale || !methodOpen || busy) return
    if (paymentAmount <= 0) {
      setActionError('Введите сумму больше нуля')
      return
    }
    if (amountTooMuch) {
      setActionError(`Переплата невозможна: осталось ${money(due)}`)
      return
    }
    setBusy(true)
    setActionError('')
    setNotice('')
    try {
      const updated = await api.post<SaleDetail>(`/sales/${sale.id}/payments`, {
        payments: [{ method: methodOpen, amount: paymentAmount }],
      })
      setSale(updated)
      setMethodOpen(null)
      setMethodAmount('')
      setNotice(
        updated.due > 0
          ? `Платёж сохранён как предоплата. Осталось оплатить ${money(updated.due)}.`
          : cashChange > 0
            ? `Оплата принята полностью. Сдача ${money(cashChange)}. Теперь заказ можно провести.`
            : 'Оплата принята полностью. Теперь заказ можно провести.',
      )
    } catch (caught) {
      setActionError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  async function fulfill() {
    if (!sale || busy) return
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

  if (!can('salesCreate')) {
    return (
      <Card>
        <div className="empty">
          <div className="empty-icon">
            <Icon name="lock" size={28} />
          </div>
          <div className="empty-title">Оплата недоступна</div>
          <div className="empty-desc">
            Администратор не выдал право «Оформлять продажи». Попросите его изменить права
            пользователя.
          </div>
        </div>
      </Card>
    )
  }

  if (loading) return <Loading text="Открываем заказ…" />
  if (error || !sale) return <ErrorNote>{error || 'Заказ не найден'}</ErrorNote>

  const shiftPoint = points.find((point) => point.id === openShiftPointId)
  const shiftReady = Boolean(sale.pointId && openShiftPointId === sale.pointId)
  const writeBlocked = sale.status !== 'paid' && !shiftReady
  const canDeletePayments =
    (sale.status === 'new' || sale.status === 'preorder') && sale.payments.length > 0

  return (
    <div className="section pay-screen">
      <div className="pay-head">
        <div>
          <div className="section-title">Оплата заказа {sale.number}</div>
          <div className="hint-line pay-head-meta">
            {formatDateTime(sale.date)} · {sale.pointName || '—'} ·{' '}
            {sale.customerName || sale.customerPhone || 'Без клиента'} ·{' '}
            <SaleStatusBadge status={sale.status} />
          </div>
        </div>
        <div className="toolbar">
          <Button
            variant="ghost"
            icon="chevron-left"
            onClick={() => navigate({ name: 'saleCard', id: sale.id })}
          >
            К карточке заказа
          </Button>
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
        </div>
      </div>

      {actionError && <ErrorNote>{actionError}</ErrorNote>}
      {notice && <div className="notice-note">{notice}</div>}

      {writeBlocked && (
        <div className="shift-warning">
          <Icon name="alert" size={18} />
          <span>
            {shiftPoint
              ? `Оплата доступна только на точке открытой смены «${shiftPoint.name}», а заказ оформлен на «${sale.pointName || '—'}». Закройте смену, чтобы сменить точку.`
              : `Чтобы принять оплату по заказу на точке «${sale.pointName || '—'}», откройте кассовую смену.`}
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
            Это не блокирует оплату и проведение: товар спишется, даже если остаток станет
            отрицательным.
          </div>
        </div>
      )}

      <div className="pay-grid">
        <div className="pay-main">
          <Card className="pay-card">
            <div className="pos-card-head">
              <div>
                <div className="pos-card-title">Состав заказа</div>
                <div className="pos-card-sub">
                  {sale.itemsCount} поз. ·{' '}
                  {fmtQty(sale.items.reduce((sum, item) => sum + item.qty, 0))} ед.
                </div>
              </div>
              {sale.discountTotal > 0 && (
                <span className="badge badge-green">{saleDiscountLabel(sale)}</span>
              )}
            </div>
            <div className="table-wrap">
              <table className="table pay-items">
                <thead>
                  <tr>
                    <th>Наименование</th>
                    <th className="num">Кол-во</th>
                    <th className="num">Цена</th>
                    <th className="num">Сумма</th>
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
                      <td className="num pos-line-sum">{money(item.sum)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card className="pay-card pay-card-main">
            <div className="pos-card-head">
              <div>
                <div className="pos-card-title">Оплата</div>
                <div className="pos-card-sub">
                  Нажмите способ оплаты и введите сумму. Каждый платёж сохраняется сразу.
                </div>
              </div>
              <Icon name={sale.status === 'paid' ? 'check' : 'cash'} size={22} />
            </div>

            {sale.status === 'paid' ? (
              <div className="pay-done">
                <div className="pay-done-icon">
                  <Icon name="check" size={26} />
                </div>
                <div>
                  <div className="pay-done-title">Заказ проведён</div>
                  <div className="pay-done-sub">
                    {sale.paidCash === 0 && sale.paidCard === 0 && sale.paidTotal > 0
                      ? `Оплачено ${money(sale.paidTotal)}`
                      : `Наличными ${money(sale.paidCash)} · картой ${money(sale.paidCard)}`}
                    {sale.prepaidTotal > 0 ? ` · предоплата ${money(sale.prepaidTotal)}` : ''}
                  </div>
                </div>
                <Button icon="receipt" onClick={() => navigate({ name: 'saleReceipt', id: sale.id })}>
                  Чек
                </Button>
                <Button
                  variant="outline"
                  icon="doc"
                  onClick={() => navigate({ name: 'saleInvoice', id: sale.id })}
                >
                  Товарный чек
                </Button>
              </div>
            ) : (
              <>
                <div className="pay-progress-wrap">
                  <div
                    className={cx('pay-progress', `pay-progress-${paidTone}`)}
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={paidPercent}
                    aria-label={`Оплачено ${paidPercent}%`}
                  >
                    <span className="pay-progress-fill" style={{ width: `${paidPercent}%` }} />
                    <span className="pay-progress-value">{paidPercent}%</span>
                  </div>
                  <div className="pay-progress-meta">
                    <span>
                      Оплачено <b>{money(sale.paidTotal)}</b> из <b>{money(sale.total)}</b>
                    </span>
                    <span>
                      Остаток <b>{money(due)}</b>
                    </span>
                  </div>
                  <div className="pay-legend">
                    <span>
                      <i className="legend-dot legend-cash" />
                      Наличные <b>{money(sale.paidCash)}</b>
                    </span>
                    <span>
                      <i className="legend-dot legend-card" />
                      Карта <b>{money(sale.paidCard)}</b>
                    </span>
                    <span>
                      <i className="legend-dot legend-rest" />
                      Остаток <b>{money(due)}</b>
                    </span>
                  </div>
                </div>


                {due > 0 ? (
                  <div className="pay-methods">
                    <button
                      type="button"
                      className="pay-method"
                      onClick={() => openMethod('cash')}
                      disabled={writeBlocked}
                    >
                      <span className="pay-method-icon pay-method-icon-cash">
                        <Icon name="cash" size={26} />
                      </span>
                      <span className="pay-method-text">
                        <b>Наличные</b>
                        <span>Сумма и сдача</span>
                      </span>
                      <Icon name="chevron-right" size={18} />
                    </button>
                    <button
                      type="button"
                      className="pay-method"
                      onClick={() => openMethod('card')}
                      disabled={writeBlocked}
                    >
                      <span className="pay-method-icon pay-method-icon-card">
                        <Icon name="card" size={26} />
                      </span>
                      <span className="pay-method-text">
                        <b>Карта</b>
                        <span>Ввести сумму</span>
                      </span>
                      <Icon name="chevron-right" size={18} />
                    </button>
                  </div>
                ) : (
                  <div className="pay-actions">
                    <Button
                      icon="check"
                      onClick={() => void fulfill()}
                      disabled={busy || writeBlocked}
                    >
                      {busy ? 'Проводим…' : 'Провести заказ'}
                    </Button>
                    {sale.shortages.length > 0 && (
                      <span className="field-hint">
                        Остаток станет отрицательным — проведение всё равно доступно.
                      </span>
                    )}
                  </div>
                )}

                {due > 0 && sale.paidTotal > 0 && (
                  <div className="field-hint">
                    Внесённые суммы сохранены как предоплата. Осталось {money(due)}.
                  </div>
                )}
              </>
            )}
          </Card>
        </div>


        <aside className="pay-side">
          <Card className="pay-card">
            <div className="pos-card-title">Итого</div>
            <div className="pay-side-row">
              <span>Позиции</span>
              <b>{sale.itemsCount}</b>
            </div>
            <div className="pay-side-row">
              <span>Сумма</span>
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
                <span>Из них предоплаты</span>
                <b>{money(sale.prepaidTotal)}</b>
              </div>
            )}
            <div className="pay-side-row pay-side-due">
              <span>Остаток</span>
              <b>{money(due)}</b>
            </div>
          </Card>

          <Card className="pay-card">
            <div className="pos-card-title">Платежи</div>
            <PaymentHistory
              payments={sale.payments}
              saleStatus={sale.status}
              showAuthor
              onDelete={canDeletePayments ? setPaymentToDelete : undefined}
              deleteDisabledReason={
                canDeletePayments && !shiftReady
                  ? 'Удаление оплаты доступно только в смене точки заказа'
                  : undefined
              }
            />
          </Card>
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
                : 'Оплата удалена.',
            )
          }}
        />
      )}

      {methodOpen && (
        <Modal
          title={methodOpen === 'cash' ? 'Наличные' : 'Карта'}
          onClose={() => {
            setMethodOpen(null)
            setMethodAmount('')
            setActionError('')
          }}
        >
          <div className="pay-modal">
            <div className="pay-modal-summary">
              <span>К оплате</span>
              <b>{money(due)}</b>
            </div>
            <Field
              label={isCash ? 'Получено от покупателя' : 'Сумма списания'}
              hint={
                isCash
                  ? 'Введите наличные, которые дал покупатель. Если сумма больше остатка, сдача посчитается автоматически.'
                  : 'Сумма не может быть больше остатка — переплата не принимается.'
              }
              error={amountTooMuch ? `Максимум ${money(due)}` : undefined}
            >
              <Input
                type="number"
                min={0}
                max={isCash ? undefined : due}
                step="0.01"
                value={methodAmount}
                onChange={(event) => setMethodAmount(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void confirmMethod()
                  }
                }}
                autoFocus
                aria-label={isCash ? 'Получено наличными' : 'Сумма картой'}
              />
            </Field>
            {isCash && cashChange > 0 && (
              <div className="pay-modal-change" role="status" aria-live="polite">
                <span>
                  Сдача
                  <small>В платёж попадёт {money(paymentAmount)}</small>
                </span>
                <b>{money(cashChange)}</b>
              </div>
            )}
            <div className="pay-modal-quick">
              <button type="button" className="link-btn" onClick={() => setMethodAmount(String(due))}>
                Вся сумма
              </button>
              <button type="button" className="link-btn" onClick={() => setMethodAmount('')}>
                Очистить
              </button>
            </div>
            <div className="form-actions">
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setMethodOpen(null)
                  setMethodAmount('')
                  setActionError('')
                }}
              >
                Отмена
              </Button>
              <Button
                type="button"
                icon="check"
                onClick={() => void confirmMethod()}
                disabled={busy || paymentAmount <= 0 || amountTooMuch}
              >
                {busy ? 'Сохраняем…' : 'Принять платёж'}
              </Button>
            </div>
          </div>
        </Modal>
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

