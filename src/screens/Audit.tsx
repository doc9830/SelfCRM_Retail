import { useEffect, useMemo, useState } from 'react'
import { api, errorText } from '../api'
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
  'auth.login': 'Вход',
  'auth.logout': 'Выход',
  'auth.password': 'Смена пароля',
  setup: 'Первичная настройка',
  'update.check': 'Проверка обновлений',
  'update.start': 'Запуск обновления',
  'product.create': 'Создание товара',
  'product.update': 'Изменение товара',
  'product.revaluation': 'Переоценка',
  'stock.product.create': 'Приход нового товара',
  'backup.restore': 'Восстановление из бэкапа',
  'document.create': 'Создание документа',
  'sale.create': 'Создание продажи',
  'sale.update': 'Изменение продажи',
  'sale.delete': 'Удаление продажи',
  'sale.payment': 'Оплата',
  'sale.payment.delete': 'Удаление оплаты',
  'sale.preorder': 'Предзаказ',
  'sale.return': 'Возврат',
  'sale.fulfill': 'Выдача заказа',
  'transfer.create': 'Создание перемещения',
  'transfer.ship': 'Отправка перемещения',
  'transfer.confirm': 'Подтверждение перемещения',
  'transfer.cancel': 'Отмена перемещения',
  'shift.open': 'Открытие смены',
  'shift.close': 'Закрытие смены',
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
  'settings.company': 'Реквизиты компании',
  'settings.update': 'Настройки CRM',
  'fiscal.device.create': 'Добавление ККТ',
  'fiscal.device.update': 'Изменение ККТ',
  'fiscal.device.delete': 'Удаление ККТ',
  'fiscal.test': 'Тест ККТ',
  'fiscal.receipt': 'Действие с чеком',
  'fiscal.queue': 'Обработка очереди ККТ',
  'api.mutation': 'Изменение данных',
}

function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action
}

function formatDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export function Audit() {
  const [search, setSearch] = useState('')
  const [action, setAction] = useState('')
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
      userId: userId || undefined,
      pointId: pointId || undefined,
      result: result || undefined,
      from: from ? `${from}T00:00:00.000Z` : undefined,
      to: to ? `${to}T23:59:59.999Z` : undefined,
    }),
    [debouncedSearch, action, userId, pointId, result, from, to],
  )
  const list = usePagedList<AuditRecord>({ path: '/audit', params, pageSize: 50 })

  const hasFilters = Boolean(search || action || userId || pointId || result || from || to)
  const clear = (): void => {
    setSearch('')
    setAction('')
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
        <div className="audit-filters-grid">
          <Field label="Поиск">
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Пользователь, действие, объект, детали"
            />
          </Field>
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
                { value: '', label: 'Все' },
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
          <div className="audit-filters-actions">
            <Button variant="secondary" onClick={clear} disabled={!hasFilters}>
              Сбросить
            </Button>
          </div>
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
        <Card className="table-card">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Дата и время</th>
                  <th>Пользователь</th>
                  <th>Действие</th>
                  <th>Объект</th>
                  <th>Точка</th>
                  <th>Результат</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.items.map((item) => (
                  <tr key={item.id}>
                    <td className="nowrap">{formatDate(item.createdAt)}</td>
                    <td>{item.userLogin || '—'}</td>
                    <td>
                      <div>{actionLabel(item.action)}</div>
                      <div className="muted small">{item.action}</div>
                    </td>
                    <td>
                      {item.entity || '—'}
                      {item.entityId ? <div className="muted small">{item.entityId}</div> : null}
                    </td>
                    <td>{item.pointName || '—'}</td>
                    <td>
                      <Badge tone={item.result === 'success' ? 'green' : 'red'}>
                        {item.result === 'success' ? 'Успешно' : 'Ошибка'}
                      </Badge>
                    </td>
                    <td className="nowrap">
                      <Button variant="ghost" size="sm" onClick={() => setSelected(item)}>
                        Детали
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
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
        <Modal title="Детали события" onClose={() => setSelected(null)} wide>
          <AuditDetails item={selected} />
        </Modal>
      )}
    </section>
  )
}

function AuditDetails({ item }: { item: AuditRecord }) {
  let details = item.details
  try {
    details = JSON.stringify(JSON.parse(item.details), null, 2)
  } catch {
    // Показываем исходную строку, если JSON повреждён.
  }
  return (
    <div className="audit-details">
      <dl className="details-list">
        <dt>Дата</dt>
        <dd>{formatDate(item.createdAt)}</dd>
        <dt>Пользователь</dt>
        <dd>{item.userLogin || '—'}</dd>
        <dt>Действие</dt>
        <dd>
          {actionLabel(item.action)} <span className="muted">({item.action})</span>
        </dd>
        <dt>Объект</dt>
        <dd>
          {item.entity || '—'}
          {item.entityId ? ` · ${item.entityId}` : ''}
        </dd>
        <dt>Точка</dt>
        <dd>{item.pointName || '—'}</dd>
        <dt>Результат</dt>
        <dd>
          <Badge tone={item.result === 'success' ? 'green' : 'red'}>
            {item.result === 'success' ? 'Успешно' : 'Ошибка'}
          </Badge>
        </dd>
        <dt>IP</dt>
        <dd>{item.ip || '—'}</dd>
        <dt>Браузер</dt>
        <dd className="audit-user-agent">{item.userAgent || '—'}</dd>
      </dl>
      <pre>{details}</pre>
    </div>
  )
}
