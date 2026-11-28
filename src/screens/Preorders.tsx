import { useState } from 'react'
import { useApp } from '../context'
import { formatDateTime, money, plural } from '../../shared/format.js'
import type { Sale, SaleListSummary } from '../../shared/types.js'
import { Icon } from '../components/Icons'
import { ExportMenu } from '../components/ExportMenu'
import { Pagination } from '../components/Pagination'
import { SaleStatusBadge } from '../components/SaleStatus'
import { Button, Card, EmptyState, ErrorNote, Loading } from '../components/ui'
import { navigate } from '../router'
import { useDownload } from '../download'
import { useDebouncedValue, usePagedList } from '../usePagedList'

// Предзаказы: отложенные заказы, созданные кнопкой «Создать предзаказ» на
// кассе, когда клиент забирает товар позже. Предоплата принимается на
// странице заказа — там же видно, сколько осталось доплатить перед выдачей.

export function Preorders() {
  const { can, currentPoint, openShiftPointId } = useApp()
  const [allPoints, setAllPoints] = useState(false)
  const [query, setQuery] = useState('')
  const debouncedQuery = useDebouncedValue(query, 250)
  const downloads = useDownload()
  const list = usePagedList<Sale, { summary: SaleListSummary }>({
    path: '/preorders',
    params: { all: allPoints ? 1 : undefined, query: debouncedQuery.trim() || undefined },
    pageSize: 25,
    reloadKey: currentPoint?.id,
  })

  const dueTotal = list.summary?.dueTotal ?? 0
  const prepaidTotal = list.summary?.prepaidTotal ?? 0

  function openOrder(order: Sale) {
    navigate({ name: 'saleCard', id: order.id })
  }

  function onRowClick(event: React.MouseEvent<HTMLTableRowElement>, order: Sale) {
    // Кнопки внутри строки ведут себя как раньше — клик по ним не дублируется.
    if ((event.target as HTMLElement).closest('a, button, input, label')) return
    openOrder(order)
  }

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <div className="section-title">Предзаказы</div>
          <div className="hint-line">
            {currentPoint ? currentPoint.name : 'Точка не выбрана'} · {list.total}{' '}
            {plural(list.total, 'заказ', 'заказа', 'заказов')} · осталось получить{' '}
            <b>{money(dueTotal)}</b>
            {prepaidTotal > 0 && <> · предоплаты {money(prepaidTotal)}</>}
          </div>
        </div>
        <div className="toolbar">
          <Button icon="refresh" variant="ghost" size="sm" onClick={list.reload}>
            Обновить
          </Button>
          {can('canSwitchPoints') && (
            <Button
              variant={allPoints ? 'secondary' : 'outline'}
              size="sm"
              icon="map-pin"
              onClick={() => setAllPoints((value) => !value)}
              title="Показать предзаказы всех доступных точек"
            >
              Все точки
            </Button>
          )}
          {can('salesCreate') && (
            <Button icon="plus" onClick={() => navigate({ name: 'saleNew', id: null })}>
              Новый заказ
            </Button>
          )}
          <ExportMenu
            items={[
              {
                id: 'preorders',
                label: 'Предзаказы XLS',
                busy: downloads.busyKey === 'preorders',
                disabled: downloads.busyKey !== null,
                onClick: () =>
                  void downloads.run(
                    'preorders',
                    '/export/orders',
                    {
                      status: 'preorder',
                      all: allPoints ? 1 : undefined,
                      query: query.trim() || undefined,
                    },
                    'selfcrm-preorders.xls',
                  ),
              },
            ]}
          />
        </div>
      </div>

      <div className="toolbar">
        <div className="search">
          <Icon name="search" size={18} />
          <input
            className="input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Номер заказа, покупатель или телефон"
            aria-label="Поиск предзаказа"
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
            icon="clock"
            title={query.trim() ? 'Ничего не найдено' : 'Предзаказов нет'}
            description={
              !query.trim()
                ? 'Предзаказ создаётся кнопкой «Создать предзаказ» на кассе или переводом уже созданного заказа из его карточки. Нехватка товара продажу не блокирует: обычный заказ можно провести в минус.'
                : 'Измените запрос: номер, имя покупателя или телефон.'
            }
            action={
              can('salesCreate') ? (
                <Button icon="cart" onClick={() => navigate({ name: 'saleNew', id: null })}>
                  Создать заказ
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div className="table-wrap">
          <table className="table preorders-table">
            <thead>
              <tr>
                <th>Заказ</th>
                <th>Покупатель</th>
                <th className="num">Сумма</th>
                <th className="num">Предоплата</th>
                <th className="num">Осталось</th>
                <th>Статус</th>
                <th className="actions" />
              </tr>
            </thead>
            <tbody>
              {list.items.map((order) => (
                <tr
                  key={order.id}
                  className="table-row-click"
                  role="link"
                  tabIndex={0}
                  onClick={(event) => onRowClick(event, order)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      openOrder(order)
                    }
                  }}
                >
                  <td>
                    <div className="cell-title">{order.number}</div>
                    <div className="cell-sub">
                      {formatDateTime(order.date)} · {order.pointName || '—'}
                    </div>
                  </td>
                  <td>
                    <div className="cell-title">
                      {order.customerName || order.customerPhone || 'Без клиента'}
                    </div>
                    <div className="cell-sub">
                      {order.customerName && order.customerPhone
                        ? order.customerPhone
                        : `${order.itemsCount} поз.`}
                    </div>
                  </td>
                  <td className="num">{money(order.total)}</td>
                  <td className="num">{money(order.prepaidTotal)}</td>
                  <td className="num pos-line-sum">{money(order.due)}</td>
                  <td>
                    <SaleStatusBadge status={order.status} />
                  </td>
                  <td className="actions">
                    {can('salesCreate') &&
                    openShiftPointId &&
                    order.pointId === openShiftPointId ? (
                      <Button
                        size="sm"
                        icon="cash"
                        onClick={() => navigate({ name: 'salePay', id: order.id })}
                      >
                        {order.due > 0 ? 'Предоплата / выдача' : 'Выдать'}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        icon="doc"
                        onClick={() => navigate({ name: 'saleCard', id: order.id })}
                        title={
                          can('salesCreate')
                            ? 'Запись доступна только в смене точки заказа'
                            : undefined
                        }
                      >
                        Открыть
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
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

