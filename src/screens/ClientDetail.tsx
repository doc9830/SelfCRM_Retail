import { useCallback, useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDate, formatDateTime, money, plural, qty as fmtQty } from '../../shared/format.js'
import type { Customer, CustomerDetail, CustomerPurchase } from '../../shared/types.js'
import { SaleStatusBadge } from '../components/SaleStatus'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorNote,
  Field,
  Input,
  Loading,
  Modal,
  Textarea,
} from '../components/ui'
import { Icon } from '../components/Icons'
import { navigate, routeHref } from '../router'

// Карточка клиента: контакты, заметки и история заказов. История приходит
// с сервера только по доступным пользователю точкам, поэтому кассир не
// увидит чужие чеки. Клиента можно отправить в архив — заказы сохранятся.

export function ClientDetail({ id }: { id: string }) {
  const { can } = useApp()
  const isNew = id === 'new'
  const manage = can('customersManage')
  const canSell = can('salesCreate')

  const [customer, setCustomer] = useState<CustomerDetail | null>(null)
  const [loading, setLoading] = useState(!isNew)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(isNew)
  const [purchasesOpen, setPurchasesOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    if (isNew) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    try {
      setCustomer(await api.get<CustomerDetail>(`/customers/${id}`))
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [id, isNew])

  useEffect(() => {
    void load()
  }, [load])

  async function toggleArchived() {
    if (!customer || busy) return
    setBusy(true)
    setError('')
    try {
      await api.patch<Customer>(`/customers/${customer.id}`, {
        archived: !customer.archived,
      })
      await load()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  if (isNew) {
    if (!manage) {
      return (
        <Card>
          <EmptyState
            icon="lock"
            title="Нет права создавать клиентов"
            description="Обратитесь к администратору: он выдаст право «Изменять клиентов»."
            action={<Button onClick={() => navigate({ name: 'clients', id: null })}>К списку</Button>}
          />
        </Card>
      )
    }
    return (
      <CustomerForm
        onCancel={() => navigate({ name: 'clients', id: null })}
        onSaved={(saved) => navigate({ name: 'client', id: saved.id })}
      />
    )
  }

  if (loading) return <Loading />

  if (error || !customer) {
    return (
      <Card>
        <EmptyState
          icon="users"
          title="Клиент не найден"
          description={error || 'Возможно, карточку удалили или у вас нет доступа к ней.'}
          action={<Button onClick={() => navigate({ name: 'clients', id: null })}>К списку</Button>}
        />
      </Card>
    )
  }

  if (editing) {
    return (
      <CustomerForm
        initial={customer}
        onCancel={() => setEditing(false)}
        onSaved={async () => {
          setEditing(false)
          await load()
        }}
      />
    )
  }

  return (
    <div className="section">
      <div className="section-head">
        <Button
          variant="ghost"
          icon="chevron-left"
          onClick={() => navigate({ name: 'clients', id: null })}
        >
          К списку
        </Button>
        <div className="toolbar">
          {canSell && (
            <Button icon="cart" onClick={() => navigate({ name: 'saleNew', id: null })}>
              Новый заказ
            </Button>
          )}
          {manage && (
            <Button variant="outline" icon="edit" onClick={() => setEditing(true)}>
              Изменить
            </Button>
          )}
          {manage && (
            <Button
              variant={customer.archived ? 'secondary' : 'outline'}
              icon="archive"
              onClick={() => void toggleArchived()}
              disabled={busy}
            >
              {customer.archived ? 'Вернуть из архива' : 'В архив'}
            </Button>
          )}
        </div>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}

      <Card>
        <div className="client-head">
          <span className="avatar">{initials(customer.name)}</span>
          <div className="client-head-main">
            <div className="client-head-title">
              <h2>{customer.name || 'Без имени'}</h2>
              {customer.archived && <Badge tone="neutral">В архиве</Badge>}
            </div>
            <div className="client-head-sub">
              Клиент с {formatDate(customer.createdAt)}
              {customer.archived && customer.archivedAt
                ? ` · в архиве с ${formatDate(customer.archivedAt)}`
                : ''}
            </div>
          </div>
        </div>

        {customer.archived && (
          <div className="field-hint" style={{ marginTop: 8 }}>
            Заказы, суммы и история сохранены. Верните клиента из архива, чтобы снова выбирать его
            на кассе.
          </div>
        )}

        <div className="client-contacts">
          <div className="client-contact">
            <span className="detail-label">Телефон</span>
            {customer.phone ? (
              <a
                className="client-contact-value"
                href={`tel:${customer.phone.replace(/[^\d+]/g, '')}`}
              >
                {customer.phone}
              </a>
            ) : (
              <span className="client-contact-empty">не указан</span>
            )}
          </div>
          <div className="client-contact">
            <span className="detail-label">Email</span>
            {customer.email ? (
              <a className="client-contact-value" href={`mailto:${customer.email}`}>
                {customer.email}
              </a>
            ) : (
              <span className="client-contact-empty">не указан</span>
            )}
          </div>
          <div className="client-contact">
            <span className="detail-label">Адрес</span>
            <span className={customer.address ? 'client-contact-value' : 'client-contact-empty'}>
              {customer.address || 'не указан'}
            </span>
          </div>
          <div className="client-contact">
            <span className="detail-label">Заметка</span>
            <span className={customer.note ? 'client-contact-value' : 'client-contact-empty'}>
              {customer.note || 'нет'}
            </span>
          </div>
        </div>
      </Card>

      <div className="stat-grid">
        <div className="stat">
          <span className="stat-label">Заказов</span>
          <span className="stat-value">{customer.ordersCount}</span>
          <span className="stat-hint">
            {plural(customer.ordersCount, 'заказ', 'заказа', 'заказов')} по доступным точкам
          </span>
        </div>
        <div className="stat">
          <span className="stat-label">Оплачено</span>
          <span className="stat-value">{money(customer.paidTotal)}</span>
          <span className="stat-hint">включая предоплаты</span>
        </div>
        <div className="stat">
          <span className="stat-label">Последний заказ</span>
          <span className="stat-value" style={{ fontSize: 18 }}>
            {customer.lastOrderAt ? formatDate(customer.lastOrderAt) : '—'}
          </span>
          <span className="stat-hint">
            {customer.lastOrderAt ? 'По доступным точкам' : 'Заказов ещё не было'}
          </span>
        </div>
      </div>


      <Card>
        <div className="section-head">
          <div>
            <div className="section-title">История заказов</div>
            <div className="hint-line">
              {customer.sales.length}{' '}
              {plural(customer.sales.length, 'заказ', 'заказа', 'заказов')} по доступным точкам
            </div>
          </div>
          <div className="toolbar">
            <Button
              variant="outline"
              size="sm"
              icon="box"
              onClick={() => setPurchasesOpen(true)}
            >
              Купленные товары
            </Button>
          </div>
        </div>

        {customer.sales.length === 0 ? (
          <EmptyState
            icon="receipt"
            title="Заказов пока нет"
            description="Как только клиент сделает заказ на кассе, он появится в этой карточке."
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Дата и время</th>
                  <th>Заказ</th>
                  <th>Статус</th>
                  <th className="num">Позиций</th>
                  <th className="num">Сумма</th>
                  <th className="num">Оплачено</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {customer.sales.map((sale) => (
                  <tr
                    key={sale.id}
                    className="row-clickable"
                    onClick={() => navigate({ name: 'saleCard', id: sale.id })}
                  >
                    <td className="muted">{formatDateTime(sale.date)}</td>
                    <td>
                      <a
                        className="cell-link"
                        href={routeHref({ name: 'saleCard', id: sale.id })}
                        onClick={(event) => event.stopPropagation()}
                      >
                        {sale.number}
                      </a>
                      {sale.comment && <div className="cell-sub">{sale.comment}</div>}
                    </td>
                    <td>
                      <SaleStatusBadge status={sale.status} />
                    </td>
                    <td className="num">{sale.itemsCount}</td>
                    <td className="num">{money(sale.netTotal)}</td>
                    <td className="num">
                      {money(sale.paidTotal)}
                      {sale.returnedTotal > 0 && (
                        <div className="cell-sub">возврат {money(sale.returnedTotal)}</div>
                      )}
                      {sale.due > 0 && <div className="cell-sub">осталось {money(sale.due)}</div>}
                    </td>
                    <td className="actions" onClick={(event) => event.stopPropagation()}>
                      <a
                        className="btn btn-outline btn-sm"
                        href={routeHref({ name: 'saleCard', id: sale.id })}
                      >
                        <Icon name="doc" size={16} />
                        Открыть
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {purchasesOpen && (
        <PurchasedGoods customerId={customer.id} onClose={() => setPurchasesOpen(false)} />
      )}
    </div>
  )
}


// Модальное окно «Купленные товары»: товар, суммарное количество и даты
// покупок. Дата ведёт в заказ. Если в один день товар покупали в разных
// заказах, рядом с датой показываем номер заказа — иначе непонятно, какой
// именно открывать.
function PurchasedGoods({ customerId, onClose }: { customerId: string; onClose: () => void }) {
  const [items, setItems] = useState<CustomerPurchase[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    api
      .get<CustomerPurchase[]>(`/customers/${customerId}/purchases`)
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
  }, [customerId])

  return (
    <Modal title="Купленные товары" onClose={onClose} wide>
      <div className="hint-line" style={{ marginBottom: 12 }}>
        По оплаченным заказам. Нажмите на дату, чтобы открыть заказ.
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {loading ? (
        <Loading />
      ) : items.length === 0 ? (
        <div className="hint-line">Оплаченных покупок у клиента ещё нет.</div>
      ) : (
        <div className="purchases">
          {items.map((product) => {
            const perDay = new Map<string, number>()
            for (const order of product.orders) {
              const day = formatDate(order.date)
              perDay.set(day, (perDay.get(day) ?? 0) + 1)
            }
            return (
              <div className="purchase-row" key={product.productId}>
                <div className="purchase-main">
                  <div className="cell-title">{product.name}</div>
                  <div className="cell-sub">
                    {plural(product.orders.length, 'покупка', 'покупки', 'покупок')}
                  </div>
                </div>
                <div className="purchase-qty">
                  {fmtQty(product.qty)} {product.unit}
                </div>
                <div className="purchase-dates">
                  {product.orders.map((order) => {
                    const day = formatDate(order.date)
                    return (
                      <a
                        className="purchase-date"
                        key={`${order.saleId}-${order.date}`}
                        href={routeHref({ name: 'saleCard', id: order.saleId })}
                        title={`Открыть заказ ${order.saleNumber}`}
                      >
                        {day}
                        {(perDay.get(day) ?? 0) > 1 && (
                          <span className="purchase-order">{order.saleNumber}</span>
                        )}
                      </a>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </Modal>
  )
}


function CustomerForm({
  initial,
  onCancel,
  onSaved,
}: {
  initial?: Customer
  onCancel: () => void
  onSaved: (customer: Customer) => void | Promise<void>
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [phone, setPhone] = useState(initial?.phone ?? '')
  const [email, setEmail] = useState(initial?.email ?? '')
  const [address, setAddress] = useState(initial?.address ?? '')
  const [note, setNote] = useState(initial?.note ?? '')
  const [error, setError] = useState('')
  const [phoneError, setPhoneError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    if (!name.trim()) {
      setError('Укажите имя клиента')
      return
    }
    const digits = phone.replace(/\D/g, '')
    if (digits && (digits.length < 10 || digits.length > 11)) {
      setPhoneError('В номере должно быть 10 или 11 цифр')
      return
    }
    setPhoneError('')
    setError('')
    setBusy(true)
    try {
      const payload = {
        name: name.trim(),
        phone: phone.trim(),
        email: email.trim(),
        address: address.trim(),
        note: note.trim(),
      }
      const saved = initial
        ? await api.patch<Customer>(`/customers/${initial.id}`, payload)
        : await api.post<Customer>('/customers', payload)
      await onSaved(saved)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <div className="section-head">
        <div>
          <div className="section-title">{initial ? 'Изменить клиента' : 'Новый клиент'}</div>
          <div className="hint-line">
            Имя и телефон попадут в карточку заказа и в историю покупок. Остальные поля можно
            заполнить позже.
          </div>
        </div>
      </div>

      <form onSubmit={submit}>
        <div className="form-grid">
          <Field label="Имя *">
            <Input
              value={name}
              onChange={(event) => {
                setName(event.target.value)
                setError('')
              }}
              placeholder="Анна Петрова"
              autoFocus
            />
          </Field>
          <Field label="Телефон" error={phoneError} hint="10–11 цифр, формат любой">
            <Input
              type="tel"
              value={phone}
              onChange={(event) => {
                setPhone(event.target.value)
                setPhoneError('')
              }}
              placeholder="+7 999 123-45-67"
            />
          </Field>

          <Field label="Email">
            <Input
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="anna@example.com"
            />
          </Field>
          <Field label="Адрес">
            <Input
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              placeholder="Город, улица, дом"
            />
          </Field>
          <div className="form-grid-full">
            <Field label="Заметка">
              <Textarea
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="Например: постоянный покупатель, звонить после 18:00"
              />
            </Field>
          </div>
        </div>

        {error && (
          <div style={{ marginTop: 12 }}>
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}

        <div className="form-actions">
          <Button type="button" variant="ghost" onClick={onCancel}>
            Отмена
          </Button>
          <Button type="submit" icon="save" disabled={busy}>
            {busy ? 'Сохраняем…' : 'Сохранить'}
          </Button>
        </div>
      </form>
    </Card>
  )
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

