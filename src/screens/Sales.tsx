import { useState } from 'react'
import { useApp } from '../context'
import { formatDateTime, money, plural } from '../../shared/format.js'
import type { Sale, SaleListSummary } from '../../shared/types.js'
import { Icon } from '../components/Icons'
import { ExportMenu } from '../components/ExportMenu'
import { Pagination } from '../components/Pagination'
import { SalePaymentMethods } from '../components/SalePaymentMethods'
import { SaleStatusBadge } from '../components/SaleStatus'
import { Button, Card, EmptyState, ErrorNote, Loading, cx } from '../components/ui'
import { navigate, routeHref } from '../router'
import { useDownload } from '../download'
import { useDebouncedValue, usePagedList } from '../usePagedList'

// Журнал продаж точки: чеки за смену, поиск по номеру, покупателю или
// телефону. Неоплаченные заказы тоже видны — из журнала можно вернуться
// к оплате, не разыскивая заказ в другом разделе.

const SALES_PAGE_SIZE = 20

export function Sales() {
  const { can, currentPoint, openShiftPointId } = useApp()
  const [allPoints, setAllPoints] = useState(false)
  const [query, setQuery] = useState('')
  const debouncedQuery = useDebouncedValue(query, 250)
  const downloads = useDownload()
  const list = usePagedList<Sale, { summary: SaleListSummary }>({
    path: '/sales',
    params: { all: allPoints ? 1 : undefined, query: debouncedQuery.trim() || undefined },
    pageSize: SALES_PAGE_SIZE,
    reloadKey: currentPoint?.id,
  })

  const summary = list.summary
  const paidTotal = summary?.paidTotal ?? 0
  const returnedTotal = summary?.returnedTotal ?? 0
  const unpaidCount = summary?.unpaidCount ?? 0
  const average = summary && summary.paidCount > 0 ? paidTotal / summary.paidCount : 0

  function openSale(sale: Sale) {
    navigate({ name: 'saleCard', id: sale.id })
  }

  function onRowClick(event: React.MouseEvent<HTMLTableRowElement>, sale: Sale) {
    // Внутри строки есть ссылка на клиента и кнопки действий — им не мешаем.
    if ((event.target as HTMLElement).closest('a, button, input, label')) return
    openSale(sale)
  }

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <div className="section-title">Продажи</div>
          <div className="hint-line">
            {currentPoint ? currentPoint.name : 'Точка не выбрана'} · {list.total}{' '}
            {plural(list.total, 'заказ', 'заказа', 'заказов')} · оплачено{' '}
            <b>{money(paidTotal)}</b>
            {summary && summary.paidCount > 0 && <> · средний чек {money(average)}</>}
            {returnedTotal > 0 && <> · возвраты {money(returnedTotal)}</>}
            {unpaidCount > 0 && <> · не проведено {unpaidCount}</>}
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
              title="Показать продажи всех доступных точек"
            >
              Все точки
            </Button>
          )}
          {can('salesCreate') && (
            <Button icon="cart" onClick={() => navigate({ name: 'saleNew', id: null })}>
              Новый заказ
            </Button>
          )}
          <ExportMenu
            items={[
              {
                id: 'sales',
                label: 'Продажи XLS',
                busy: downloads.busyKey === 'sales',
                disabled: downloads.busyKey !== null,
                onClick: () =>
                  void downloads.run(
                    'sales',
                    '/export/sales',
                    { all: allPoints ? 1 : undefined, query: query.trim() || undefined },
                    'selfcrm-sales.xls',
                  ),
              },
              {
                id: 'orders',
                label: 'Заказы XLS',
                busy: downloads.busyKey === 'orders',
                disabled: downloads.busyKey !== null,
                onClick: () =>
                  void downloads.run(
                    'orders',
                    '/export/orders',
                    { all: allPoints ? 1 : undefined, query: query.trim() || undefined },
                    'selfcrm-orders.xls',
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
            aria-label="Поиск продажи"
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
            icon="receipt"
            title={query.trim() ? 'Ничего не найдено' : 'Продаж пока нет'}
            description={
              query.trim()
                ? 'Попробуйте другой номер чека, имя покупателя или телефон.'
                : 'Первая продажа оформляется на кассе: товар добавляется по названию, артикулу или штрихкоду.'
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
          <table className="table">
            <thead>
              <tr>
                <th>Дата и время</th>
                <th>Заказ</th>
                <th>Покупатель</th>
                <th>Статус</th>
                <th className="num">Позиций</th>
                <th>Продавец и точка</th>
                <th className="num">Сумма</th>
                <th className="num">Оплачено</th>
                <th>Статус оплаты</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.items.map((sale) => (
                <tr
                  key={sale.id}
                  className={cx('table-row-click', isToday(sale.date) && 'sale-row-today')}
                  title={isToday(sale.date) ? 'Заказ за сегодня' : undefined}
                  role="link"
                  tabIndex={0}
                  onClick={(event) => onRowClick(event, sale)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      openSale(sale)
                    }
                  }}
                >
                  <td className="muted nowrap">{formatDateTime(sale.date)}</td>
                  <td>
                    <div className="cell-title">{sale.number}</div>
                    <div className="cell-sub">{sale.comment || 'Заказ на кассе'}</div>
                  </td>
                  <td>
                    {sale.customerId ? (
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => navigate({ name: 'client', id: sale.customerId })}
                      >
                        {sale.customerName || sale.customerPhone || 'Клиент'}
                      </button>
                    ) : (
                      <div className="cell-title">
                        {sale.customerName || sale.customerPhone || 'Без клиента'}
                      </div>
                    )}
                    {sale.customerName && sale.customerPhone && (
                      <div className="cell-sub">{sale.customerPhone}</div>
                    )}
                  </td>
                  <td>
                    <SaleStatusBadge status={sale.status} />
                  </td>
                  <td className="num">{sale.itemsCount}</td>
                  <td className="muted nowrap">
                    <div>{sale.authorName}</div>
                    <div className="cell-sub">{sale.pointName || 'Точка не указана'}</div>
                  </td>
                  <td className="num">{money(sale.netTotal)}</td>
                  <td className="num">
                    {money(sale.paidTotal)}
                    {sale.returnedTotal > 0 && (
                      <div className="cell-sub">возврат {money(sale.returnedTotal)}</div>
                    )}
                    {sale.discountTotal > 0 && !sale.returnedTotal && (
                      <div className="cell-sub">
                        скидка {money(sale.discountTotal)}
                        {sale.promoCode ? ` · ${sale.promoCode}` : ''}
                      </div>
                    )}
                  </td>
                  <td>
                    <SalePaymentMethods sale={sale} />
                  </td>
                  <td className="actions">
                    {sale.status === 'paid' ? (
                      <a
                        className="btn btn-outline btn-sm"
                        href={routeHref({ name: 'saleReceipt', id: sale.id })}
                      >
                        <Icon name="receipt" size={16} />
                        Чек
                      </a>
                    ) : !can('salesCreate') ||
                      !openShiftPointId ||
                      sale.pointId !== openShiftPointId ? (
                      <a
                        className="btn btn-outline btn-sm"
                        href={routeHref({ name: 'saleCard', id: sale.id })}
                        title="Запись доступна только в смене точки заказа"
                      >
                        <Icon name="doc" size={16} />
                        Открыть
                      </a>
                    ) : (
                      <a
                        className="btn btn-primary btn-sm"
                        href={routeHref({ name: 'salePay', id: sale.id })}
                      >
                        <Icon name="cash" size={16} />
                        Оплатить
                      </a>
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

// Сравниваем локальную дату браузера, а не UTC-строку: продавец считает
// «сегодня» по своим часам, даже если сервер хранит время в ISO.
function isToday(iso: string): boolean {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return false
  const now = new Date()
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  )
}
