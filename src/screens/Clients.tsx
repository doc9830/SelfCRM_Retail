import { useState } from 'react'
import { useApp } from '../context'
import { formatDate, plural } from '../../shared/format.js'
import type { Customer } from '../../shared/types.js'
import { Icon } from '../components/Icons'
import { ExportMenu } from '../components/ExportMenu'
import { Pagination } from '../components/Pagination'
import { Button, Card, EmptyState, ErrorNote, Input, Loading, cx } from '../components/ui'
import { navigate } from '../router'
import { useDownload } from '../download'
import { useDebouncedValue, usePagedList } from '../usePagedList'

// Справочник клиентов. Карточки создаются здесь или автоматически на кассе:
// если продавец ввёл имя и телефон нового покупателя, тот появится в списке.
// Архив скрывает клиента из выбора на кассе, но сохраняет его заказы.

export function Clients() {
  const { can } = useApp()
  const [archived, setArchived] = useState(false)
  const [query, setQuery] = useState('')
  const debouncedQuery = useDebouncedValue(query, 250)
  const downloads = useDownload()
  const list = usePagedList<Customer>({
    path: '/customers',
    params: { archived: archived ? 1 : undefined, query: debouncedQuery.trim() || undefined },
    pageSize: 24,
  })

  const manage = can('customersManage')

  const emptyTitle = query.trim()
    ? 'Ничего не найдено'
    : archived
      ? 'Архив пуст'
      : 'Клиентов пока нет'
  const emptyDescription = query.trim()
    ? 'Попробуйте изменить имя, телефон или email.'
    : archived
      ? 'Клиенты, отправленные в архив, появятся здесь. Их заказы и суммы сохраняются.'
      : 'Клиент создастся автоматически при оформлении заказа, если указать имя и телефон. Можно добавить карточку вручную.'

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <div className="section-title">{archived ? 'Архив клиентов' : 'Клиенты'}</div>
          <div className="hint-line">
            {list.total} {plural(list.total, 'клиент', 'клиента', 'клиентов')} · поиск по
            имени, телефону, email, адресу или заметке
          </div>
        </div>
        <div className="toolbar">
          <Button
            variant={archived ? 'secondary' : 'outline'}
            icon="archive"
            onClick={() => setArchived((value) => !value)}
            title={archived ? 'Показать активных клиентов' : 'Показать архив клиентов'}
          >
            {archived ? 'Активные' : 'Архив'}
          </Button>
          {manage && (
            <Button icon="plus" onClick={() => navigate({ name: 'client', id: 'new' })}>
              Новый клиент
            </Button>
          )}
          <ExportMenu
            items={[
              {
                id: 'customers',
                label: 'Клиенты XLS',
                busy: downloads.busyKey === 'customers',
                disabled: downloads.busyKey !== null,
                onClick: () =>
                  void downloads.run(
                    'customers',
                    '/export/customers',
                    { query: query.trim() || undefined, archived: archived ? 1 : undefined },
                    'selfcrm-customers.xls',
                  ),
              },
            ]}
          />
        </div>
      </div>

      <div className="toolbar">
        <div className="search">
          <Icon name="search" size={16} />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Имя, телефон, email или адрес"
            aria-label="Поиск клиента"
          />
        </div>
      </div>

      {list.error && <ErrorNote>{list.error}</ErrorNote>}
      {downloads.error && <ErrorNote>{downloads.error}</ErrorNote>}

      {list.loading ? (
        <Loading />
      ) : list.total === 0 ? (
        <Card>
          <EmptyState
            icon={archived ? 'archive' : 'users'}
            title={emptyTitle}
            description={emptyDescription}
            action={
              !query && !archived && manage ? (
                <Button icon="plus" onClick={() => navigate({ name: 'client', id: 'new' })}>
                  Добавить клиента
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div className="client-grid">
          {list.items.map((customer) => (
            <button
              key={customer.id}
              className={cx('client-card', customer.archived && 'client-card-archived')}
              onClick={() => navigate({ name: 'client', id: customer.id })}
            >
              <span className="avatar">{initials(customer.name)}</span>
              <span className="client-card-main">
                <span className="client-card-name">{customer.name || 'Без имени'}</span>
                <span className="client-card-phone">{customer.phone || 'телефон не указан'}</span>
                {customer.email && <span className="client-card-meta">{customer.email}</span>}
                {customer.address && <span className="client-card-meta">{customer.address}</span>}
                <span className="client-card-meta">Клиент с {formatDate(customer.createdAt)}</span>
              </span>
              <Icon name="chevron-right" size={16} />
            </button>
          ))}
        </div>
      )}

      {!list.loading && list.total > 0 && (
        <Pagination
          page={list.page}
          pageCount={list.pageCount}
          from={list.from}
          to={list.to}
          total={list.total}
          onChange={list.setPage}
        />
      )}
    </div>
  )
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}
