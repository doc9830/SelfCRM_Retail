import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { usePagedList, useDebouncedValue } from '../usePagedList'
import { useDownload } from '../download'
import { ExportMenu } from '../components/ExportMenu'
import { Pagination } from '../components/Pagination'
import { Badge, Button, Card, EmptyState, ErrorNote, Field, Input, Loading, Modal, Select } from '../components/ui'

interface AuditRecord {
  id: string
  userId: string | null
  userLogin: string
  pointId: string | null
  pointName: string
  action: string
  entity: string
  entityId: string
  result: string
  ip: string
  userAgent: string
  details: string
  createdAt: string
}

interface AuditOptions {
  actions: string[]
  users: Array<{ id: string; login: string; name: string }>
  points: Array<{ id: string; name: string }>
}

const ACTION_LABELS: Record<string, string> = {
  'auth.login': 'Вход в систему',
  'auth.logout': 'Выход из системы',
  'auth.password': 'Смена пароля',
  setup: 'Первичная настройка',
  'update.check': 'Проверка обновлений',
  'update.start': 'Запуск обновления',
  'product.create': 'Создание товара',
  'product.update': 'Изменение товара',
  'product.revaluation': 'Переоценка товаров',
  'stock.product.create': 'Приход нового товара',
  'backup.restore': 'Восстановление из резервной копии',
  'document.create': 'Создание документа',
  'sale.create': 'Создание продажи',
  'sale.update': 'Изменение продажи',
  'sale.delete': 'Удаление продажи',
  'sale.payment': 'Оплата продажи',
  'sale.payment.delete': 'Удаление оплаты',
  'sale.preorder': 'Оформление предзаказа',
  'sale.return': 'Возврат продажи',
  'sale.fulfill': 'Выдача заказа',
  'transfer.create': 'Создание перемещения',
  'transfer.ship': 'Отправка перемещения',
  'transfer.confirm': 'Подтверждение перемещения',
  'transfer.cancel': 'Отмена перемещения',
  'shift.open': 'Открытие кассовой смены',
  'shift.close': 'Закрытие кассовой смены',
  'cash.operation': 'Кассовая операция',
  'promo.create': 'Создание промокода',
  'promo.update': 'Изменение промокода',
  'promo.delete': 'Удаление промокода',
  'customer.create': 'Создание клиента',
  'customer.update': 'Изменение клиента',
  'user.create': 'Создание пользователя',
  'user.update': 'Изменение пользователя',
  'user.delete': 'Удаление пользователя',
  'point.create': 'Создание точки',
  'point.update': 'Изменение точки',
  'settings.company': 'Изменение реквизитов компании',
  'settings.update': 'Изменение настроек CRM',
  'fiscal.device.create': 'Добавление ККТ',
  'fiscal.device.update': 'Изменение ККТ',
  'fiscal.device.delete': 'Удаление ККТ',
  'fiscal.test': 'Проверка ККТ',
  'fiscal.receipt': 'Действие с чеком',
  'fiscal.queue': 'Обработка очереди ККТ',
  'api.mutation': 'Изменение данных',
}

const ENTITY_LABELS: Record<string, string> = {
  session: 'Сессия',
  product: 'Товар',
  sale: 'Продажа',
  document: 'Документ',
  customer: 'Клиент',
  user: 'Пользователь',
  point: 'Точка',
  transfer: 'Перемещение',
  promo: 'Промокод',
  settings: 'Настройки',
  backup: 'Резервная копия',
  fiscal: 'ККТ',
  shift: 'Кассовая смена',
  cash: 'Касса',
  update: 'Обновление',
  api: 'Система',
}

const ENTITY_OPTIONS = Object.entries(ENTITY_LABELS).map(([value, label]) => ({ value, label }))

function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? 'Системное действие'
}

function entityLabel(entity: string): string {
  return ENTITY_LABELS[entity] ?? 'Запись'
}

function parseDetails(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function subjectFor(item: AuditRecord): string {
  if (item.action.startsWith('auth.')) return ''
  const details = parseDetails(item.details)
  const body = details?.body
  const record = body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null
  const name = firstText(record?.name, record?.title, record?.login, record?.number, record?.customerName)
  if (!name) return item.entity ? entityLabel(item.entity) : ''
  return `${entityLabel(item.entity)} «${name}»`
}

function failureMessage(item: AuditRecord): string {
  if (item.result === 'success') return ''
  const details = parseDetails(item.details)
  return firstText(details?.message)
}

function formatParts(value: string): { date: string; time: string } {
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return { date: value, time: '' }
  return {
    date: parsed.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' }),
    time: parsed.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  }
}

function formatDate(value: string): string {
  const parts = formatParts(value)
  return [parts.date, parts.time].filter(Boolean).join(', ')
}

export function Audit() {
  const [search, setSearch] = useState('')
  const [action, setAction] = useState('')
  const [entity, setEntity] = useState('')
  const [userId, setUserId] = useState('')
  const [pointId, setPointId] = useState('')
  const [result, setResult] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [options, setOptions] = useState<AuditOptions>({ actions: [], users: [], points: [] })
  const [selected, setSelected] = useState<AuditRecord | null>(null)
  const debouncedSearch = useDebouncedValue(search)
  const download = useDownload()

  useEffect(() => {
    let alive = true
    api
      .get<AuditOptions>('/audit/options')
      .then((data) => {
        if (alive) setOptions(data)
      })
      .catch(() => {
        // Фильтры можно заполнять вручную, если список подсказок не загрузился.
      })
    return () => {
      alive = false
    }
  }, [])

  const params = useMemo(
    () => ({
      search: debouncedSearch || undefined,
      action: action || undefined,
      entity: entity || undefined,
      userId: userId || undefined,
      pointId: pointId || undefined,
      result: result || undefined,
      from: from ? `${from}T00:00:00.000Z` : undefined,
      to: to ? `${to}T23:59:59.999Z` : undefined,
    }),
    [debouncedSearch, action, entity, userId, pointId, result, from, to],
  )
  const list = usePagedList<AuditRecord>({ path: '/audit', params, pageSize: 50 })

  const hasFilters = Boolean(search || action || entity || userId || pointId || result || from || to)
  const clear = (): void => {
    setSearch('')
    setAction('')
    setEntity('')
    setUserId('')
    setPointId('')
    setResult('')
    setFrom('')
    setTo('')
  }

  return (
    <section className="section">
      <div className="section-head">
        <div>
          <h2>Журнал действий</h2>
          <p className="muted">
            Кто и что изменил в системе. Записи хранятся 365 дней и не редактируются.
          </p>
        </div>
        <div className="toolbar">
          <ExportMenu
            items={[
              {
                id: 'audit',
                label: 'Журнал действий',
                busy: download.busyKey === 'audit',
                onClick: () =>
                  void download.run('audit', '/audit/export', params, 'zhurnal-deystviy.xls'),
              },
            ]}
          />
        </div>
      </div>

      <Card className="audit-filters">
        <div className="audit-filters-head">
          <div>
            <strong>Фильтры</strong>
            <span className="muted small">Сузьте список по сотруднику, действию или периоду</span>
          </div>
          <Button variant="secondary" size="sm" onClick={clear} disabled={!hasFilters}>
            Сбросить
          </Button>
        </div>
        <div className="audit-filters-grid">
          <div className="audit-filter-search">
            <Field label="Поиск">
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Имя, действие, объект или детали"
              />
            </Field>
          </div>
          <Field label="Действие">
            <Select
              value={action}
              onChange={setAction}
              options={[
                { value: '', label: 'Все действия' },
                ...(options.actions.length ? options.actions : Object.keys(ACTION_LABELS)).map((item) => ({
                  value: item,
                  label: actionLabel(item),
                })),
              ]}
            />
          </Field>
          <Field label="Объект">
            <Select
              value={entity}
              onChange={setEntity}
              options={[{ value: '', label: 'Все объекты' }, ...ENTITY_OPTIONS]}
            />
          </Field>
          <Field label="Пользователь">
            <Select
              value={userId}
              onChange={setUserId}
              options={[
                { value: '', label: 'Все пользователи' },
                ...options.users.map((item) => ({ value: item.id, label: item.name || item.login })),
              ]}
            />
          </Field>
          <Field label="Точка">
            <Select
              value={pointId}
              onChange={setPointId}
              options={[
                { value: '', label: 'Все точки' },
                ...options.points.map((item) => ({ value: item.id, label: item.name })),
              ]}
            />
          </Field>
          <Field label="Результат">
            <Select
              value={result}
              onChange={setResult}
              options={[
                { value: '', label: 'Все результаты' },
                { value: 'success', label: 'Успешно' },
                { value: 'failure', label: 'Ошибка' },
              ]}
            />
          </Field>
          <Field label="С даты">
            <Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
          </Field>
          <Field label="По дату">
            <Input type="date" value={to} onChange={(event) => setTo(event.target.value)} />
          </Field>
        </div>
      </Card>

      {download.error && <ErrorNote>{download.error}</ErrorNote>}

      {list.loading ? (
        <Loading />
      ) : list.error ? (
        <ErrorNote>{list.error}</ErrorNote>
      ) : list.items.length === 0 ? (
        <EmptyState
          title="Записей пока нет"
          description={
            hasFilters
              ? 'Попробуйте изменить фильтры.'
              : 'Действия появятся здесь после первых операций.'
          }
        />
      ) : (
        <Card className="audit-list-card">
          <div className="audit-list">
            {list.items.map((item) => {
              const when = formatParts(item.createdAt)
              const subject = subjectFor(item)
              const message = failureMessage(item)
              return (
                <article className="audit-row" key={item.id}>
                  <div className="audit-when">
                    <div className="audit-date">{when.date}</div>
                    <div className="audit-time">{when.time}</div>
                  </div>
                  <div className="audit-event">
                    <div className="audit-event-top">
                      <span className="audit-action">{actionLabel(item.action)}</span>
                    </div>
                    {subject && <div className="audit-subject">{subject}</div>}
                    <div className="audit-meta">
                      <span>Пользователь: {item.userLogin || 'Система'}</span>
                      {item.pointName && <span>Точка: {item.pointName}</span>}
                    </div>
                    {message && <div className="audit-message">{message}</div>}
                  </div>
                  <div className="audit-row-actions">
                    <Badge tone={item.result === 'success' ? 'green' : 'red'}>
                      {item.result === 'success' ? 'Успешно' : 'Ошибка'}
                    </Badge>
                    <Button variant="secondary" size="sm" onClick={() => setSelected(item)}>
                      Подробнее
                    </Button>
                  </div>
                </article>
              )
            })}
          </div>
          <Pagination
            page={list.page}
            pageCount={list.pageCount}
            from={list.from}
            to={list.to}
            total={list.total}
            onChange={list.setPage}
          />
        </Card>
      )}

      {selected && (
        <Modal title="Событие журнала" onClose={() => setSelected(null)} wide>
          <AuditDetails item={selected} />
        </Modal>
      )}
    </section>
  )
}

function AuditDetails({ item }: { item: AuditRecord }) {
  const details = parseDetails(item.details)
  let formatted = item.details
  if (details) {
    try {
      formatted = JSON.stringify(details, null, 2)
    } catch {
      // Оставляем исходную строку, если JSON не удалось отформатировать.
    }
  }
  const subject = subjectFor(item)
  return (
    <div className="audit-details">
      <div className="audit-details-head">
        <div>
          <h3>{actionLabel(item.action)}</h3>
          {subject && <div className="audit-subject">{subject}</div>}
        </div>
        <Badge tone={item.result === 'success' ? 'green' : 'red'}>
          {item.result === 'success' ? 'Успешно' : 'Ошибка'}
        </Badge>
      </div>
      <dl className="details-list">
        <dt>Дата и время</dt>
        <dd>{formatDate(item.createdAt)}</dd>
        <dt>Пользователь</dt>
        <dd>{item.userLogin || 'Система'}</dd>
        <dt>Точка</dt>
        <dd>{item.pointName || 'Не указана'}</dd>
        <dt>IP-адрес</dt>
        <dd>{item.ip || 'Не указан'}</dd>
        <dt>Браузер</dt>
        <dd className="audit-user-agent">{item.userAgent || 'Не указан'}</dd>
      </dl>
      {failureMessage(item) && <div className="audit-message">{failureMessage(item)}</div>}
      <details className="audit-technical">
        <summary>Технические данные</summary>
        <div className="audit-technical-meta">
          <span>Код действия: {item.action}</span>
          <span>Тип объекта: {item.entity || '—'}</span>
          <span>ID объекта: {item.entityId || '—'}</span>
        </div>
        <pre>{formatted}</pre>
      </details>
    </div>
  )
}
