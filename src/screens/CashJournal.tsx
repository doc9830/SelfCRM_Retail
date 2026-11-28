import { useCallback, useEffect, useRef, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDateTime, money, plural } from '../../shared/format.js'
import type {
  CashJournal as CashJournalData,
  CashJournalEntry,
  CashJournalKind,
  CashJournalSummary,
} from '../../shared/types.js'
import { Badge, Button, Card, EmptyState, ErrorNote, Field, Input, Loading } from '../components/ui'
import { ExportMenu } from '../components/ExportMenu'
import { Pagination } from '../components/Pagination'
import { SectionTabs, type SectionTabItem } from '../components/SectionTabs'
import { navigate } from '../router'
import { useDownload } from '../download'

// Журнал кассы: все движения денег, а не только текущая смена. Доступен
// всегда — после закрытия смены и без неё. Фильтры: период, вид операции,
// точка и поиск по заказу, комментарию или сотруднику.

type FilterId = 'all' | 'in' | 'out' | 'sale' | 'refund' | 'cash_in' | 'cash_out'

const FILTERS: Array<{ id: FilterId; label: string }> = [
  { id: 'all', label: 'Все операции' },
  { id: 'in', label: 'Приход' },
  { id: 'out', label: 'Расход' },
  { id: 'sale', label: 'Оплаты' },
  { id: 'refund', label: 'Возвраты' },
  { id: 'cash_in', label: 'Внесения' },
  { id: 'cash_out', label: 'Изъятия' },
]

const KIND_LABEL: Record<CashJournalKind, string> = {
  sale: 'Оплата',
  prepayment: 'Предоплата',
  refund: 'Возврат',
  cash_in: 'Внесение',
  cash_out: 'Расход',
  opening: 'Корректировка смены',
}

const KIND_TONE: Record<CashJournalKind, 'green' | 'amber' | 'red' | 'blue' | 'neutral'> = {
  sale: 'green',
  prepayment: 'blue',
  refund: 'red',
  cash_in: 'green',
  cash_out: 'amber',
  opening: 'neutral',
}

const METHOD_LABEL: Record<CashJournalEntry['method'], string> = {
  cash: 'Наличные',
  card: 'Карта',
  none: 'Без денег',
}

interface JournalResponse extends CashJournalData {
  page: number
  pageSize: number
  pageCount: number
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function dateKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function firstDayOfMonthKey(): string {
  const now = new Date()
  return dateKey(new Date(now.getFullYear(), now.getMonth(), 1))
}

function todayKey(): string {
  return dateKey(new Date())
}

const PAGE_SIZE = 50

export function CashJournal() {
  const { can, currentPoint } = useApp()
  const [from, setFrom] = useState(firstDayOfMonthKey)
  const [to, setTo] = useState(todayKey)
  const [filter, setFilter] = useState<FilterId>('all')
  const [query, setQuery] = useState('')
  const [allPoints, setAllPoints] = useState(false)
  const [page, setPage] = useState(1)
  const [data, setData] = useState<JournalResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const loadRequest = useRef(0)
  const downloads = useDownload()

  const load = useCallback(async () => {
    if (from > to) {
      setError('Начало периода не может быть позже конца')
      setData(null)
      setLoading(false)
      return
    }
    const request = ++loadRequest.current
    setLoading(true)
    setError('')
    try {
      const kind =
        filter === 'sale' || filter === 'refund' || filter === 'cash_in' ? filter : undefined
      const direction = filter === 'in' || filter === 'out' ? filter : undefined
      const response = await api.get<JournalResponse>('/cash/journal', {
        query: {
          from,
          to,
          kind,
          direction,
          query: query.trim() || undefined,
          all: allPoints ? 1 : undefined,
          page,
          pageSize: PAGE_SIZE,
        },
      })
      if (request !== loadRequest.current) return
      setData(response)
    } catch (caught) {
      if (request === loadRequest.current) setError(errorText(caught))
    } finally {
      if (request === loadRequest.current) setLoading(false)
    }
  }, [from, to, filter, query, allPoints, page])

  useEffect(() => {
    void load()
  }, [load, currentPoint?.id])

  // Новый фильтр или период начинают список с первой страницы.
  useEffect(() => {
    setPage(1)
  }, [from, to, filter, query, allPoints])

  const summary: CashJournalSummary = data?.summary ?? {
    count: 0,
    cashIn: 0,
    cardIn: 0,
    cashOut: 0,
    cardOut: 0,
    net: 0,
  }

  function openSale(entry: CashJournalEntry) {
    if (entry.saleId) navigate({ name: 'saleCard', id: entry.saleId })
  }

  // Журнал — вторая вкладка «Кассы»: смена остаётся на первом месте,
  // история денег доступна и без открытой смены.
  const tabs: SectionTabItem[] = [
    ...(can('salesCreate') ? [{ name: 'cash' as const, label: 'Смена' }] : []),
    { name: 'cashJournal', label: 'Журнал кассы' },
  ]

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <SectionTabs items={tabs} active="cashJournal" label="Касса" />
          <div className="hint-line">
            {currentPoint ? currentPoint.name : 'Точка не выбрана'}
            {allPoints ? ' и все доступные точки' : ''} · {from} — {to} · {data?.total ?? 0}{' '}
            {plural(data?.total ?? 0, 'операция', 'операции', 'операций')}
          </div>
        </div>
        <div className="toolbar">
          <Button icon="refresh" variant="ghost" size="sm" onClick={() => void load()}>
            Обновить
          </Button>
          {can('canSwitchPoints') && (
            <Button
              variant={allPoints ? 'secondary' : 'outline'}
              size="sm"
              icon="map-pin"
              onClick={() => setAllPoints((value) => !value)}
              title="Показать операции всех доступных точек"
            >
              Все точки
            </Button>
          )}
          <ExportMenu
            items={[
              {
                id: 'cash-journal',
                label: 'Журнал XLS',
                busy: downloads.busyKey === 'cash-journal',
                disabled: downloads.busyKey !== null,
                onClick: () =>
                  void downloads.run(
                    'cash-journal',
                    '/export/cash-journal',
                    {
                      from,
                      to,
                      kind:
                        filter === 'sale' || filter === 'refund' || filter === 'cash_in'
                          ? filter
                          : undefined,
                      direction: filter === 'in' || filter === 'out' ? filter : undefined,
                      query: query.trim() || undefined,
                      all: allPoints ? 1 : undefined,
                    },
                    'selfcrm-cash-journal.xls',
                  ),
              },
            ]}
          />
        </div>
      </div>

      <div className="toolbar journal-filters">
        {FILTERS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={item.id === filter ? 'chip chip-active' : 'chip'}
            onClick={() => setFilter(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="toolbar" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 150 }}>
          <Field label="С">
            <Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
          </Field>
        </div>
        <div style={{ minWidth: 150 }}>
          <Field label="По">
            <Input type="date" value={to} onChange={(event) => setTo(event.target.value)} />
          </Field>
        </div>
        <div style={{ flex: 1, minWidth: 220 }}>
          <Field label="Поиск">
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Номер заказа, комментарий, сотрудник"
            />
          </Field>
        </div>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}
      {downloads.error && <ErrorNote>{downloads.error}</ErrorNote>}

      <div className="stat-grid">
        <div className="stat">
          <span className="stat-label">Приход наличными</span>
          <span className="stat-value">{money(summary.cashIn)}</span>
          <span className="stat-hint">продажи, предоплаты, внесения</span>
        </div>
        <div className="stat">
          <span className="stat-label">Приход по карте</span>
          <span className="stat-value">{money(summary.cardIn)}</span>
          <span className="stat-hint">безналичные оплаты</span>
        </div>
        <div className="stat">
          <span className="stat-label">Расход наличными</span>
          <span className="stat-value">{money(summary.cashOut)}</span>
          <span className="stat-hint">возвраты, изъятия, корректировки</span>
        </div>
        <div className="stat">
          <span className="stat-label">Расход по карте</span>
          <span className="stat-value">{money(summary.cardOut)}</span>
          <span className="stat-hint">возвраты на карту</span>
        </div>
        <div className={summary.net < 0 ? 'stat stat-warn' : 'stat'}>
          <span className="stat-label">Итог по журналу</span>
          <span className="stat-value">{money(summary.net)}</span>
          <span className="stat-hint">{summary.count} операций в выборке</span>
        </div>
      </div>

      {loading ? (
        <Loading />
      ) : !data || data.entries.length === 0 ? (
        <Card>
          <EmptyState
            icon="history"
            title="Операций за период нет"
            description="Измените период или фильтр. Журнал хранит все движения денег — и при открытой смене, и после её закрытия."
          />
        </Card>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Дата и время</th>
                  <th>Операция</th>
                  <th>Заказ</th>
                  <th>Способ</th>
                  <th className="num">Сумма</th>
                  <th>Точка</th>
                  <th>Сотрудник</th>
                  <th>Комментарий</th>
                </tr>
              </thead>
              <tbody>
                {data.entries.map((entry) => (
                  <tr
                    key={`${entry.kind}-${entry.id}`}
                    className={entry.saleId ? 'row-clickable' : undefined}
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest('a, button')) return
                      openSale(entry)
                    }}
                  >
                    <td className="muted nowrap">{formatDateTime(entry.createdAt)}</td>
                    <td>
                      <Badge tone={KIND_TONE[entry.kind]}>{KIND_LABEL[entry.kind]}</Badge>
                    </td>
                    <td>
                      {entry.saleId ? (
                        <a
                          className="section-link"
                          href={`#/sales/${entry.saleId}`}
                          title="Открыть заказ"
                        >
                          {entry.saleNumber || 'Заказ'}
                        </a>
                      ) : (
                        <span className="muted">{entry.documentNumber || '—'}</span>
                      )}
                    </td>
                    <td>{METHOD_LABEL[entry.method]}</td>
                    <td className="num">
                      <b>
                        {entry.direction === 'out' ? '−' : '+'}
                        {money(entry.amount)}
                      </b>
                    </td>
                    <td className="muted">{entry.pointName}</td>
                    <td className="muted">{entry.authorName}</td>
                    <td className="muted">{entry.comment || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination
            page={data.page}
            pageCount={data.pageCount}
            from={(data.page - 1) * data.pageSize + 1}
            to={Math.min(data.page * data.pageSize, data.total)}
            total={data.total}
            onChange={setPage}
          />
        </>
      )}
    </div>
  )
}
