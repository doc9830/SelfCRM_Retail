import { useCallback, useEffect, useRef, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDateTime, money, plural, qty as fmtQty } from '../../shared/format.js'
import { DOCUMENT_TYPE_LABEL } from '../../shared/documents.js'
import type { PointStats, StockDocument, StockRow } from '../../shared/types.js'
import { Badge, Button, Card, EmptyState, ErrorNote, Loading } from '../components/ui'
import { ExportMenu } from '../components/ExportMenu'
import { Icon } from '../components/Icons'
import { useDownload } from '../download'

// Главный экран: что происходит в точке сейчас. Цифры приходят с сервера
// (/stats), поэтому одно и то же видят все, у кого есть право на сводку.
// Блоки скрываются по правам: без reportsView нет показателей, без
// stockView — остатков.

export function Dashboard() {
  const { can, currentPoint, user } = useApp()
  const [stats, setStats] = useState<PointStats | null>(null)
  const [rows, setRows] = useState<StockRow[]>([])
  const [documents, setDocuments] = useState<StockDocument[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const loadRequest = useRef(0)
  const downloads = useDownload()

  const load = useCallback(async () => {
    const request = ++loadRequest.current
    setLoading(true)
    setError('')
    try {
      let nextStats: PointStats | null = null
      let nextRows: StockRow[] = []
      let nextDocuments: StockDocument[] = []
      const tasks: Promise<void>[] = []
      if (can('reportsView')) {
        tasks.push(
          api.get<PointStats>('/stats').then((data) => {
            nextStats = data
          }),
        )
      }
      if (can('stockView')) {
        tasks.push(
          api.get<{ rows: StockRow[] }>('/stock').then((data) => {
            nextRows = data.rows
          }),
        )
      }
      if (can('documentsView')) {
        tasks.push(
          api.get<StockDocument[]>('/documents', { query: { limit: 8 } }).then((data) => {
            nextDocuments = data
          }),
        )
      }
      await Promise.all(tasks)
      // Сводка тоже привязана к точке: ответ, начатый до переключения,
      // не должен вернуть цифры предыдущего склада.
      if (request !== loadRequest.current) return
      if (nextStats) setStats(nextStats)
      if (can('stockView')) setRows(nextRows)
      if (can('documentsView')) setDocuments(nextDocuments)
    } catch (caught) {
      if (request === loadRequest.current) setError(errorText(caught))
    } finally {
      if (request === loadRequest.current) setLoading(false)
    }
  }, [can])

  useEffect(() => {
    void load()
  }, [load, currentPoint?.id])

  if (!currentPoint) {
    return (
      <Card>
        <EmptyState
          icon="map-pin"
          title="Нет доступных торговых точек"
          description="Администратор ещё не назначил вам точку. Без точки склад и документы недоступны."
        />
      </Card>
    )
  }

  const low = rows
    .filter((row) => row.kind !== 'service' && row.available <= row.minStock)
    // Сначала то, чего совсем нет, затем самое «голодное» относительно минимума.
    .sort((a, b) => a.available - b.available || b.minStock - a.minStock)
    .slice(0, 6)

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <div className="section-title">
            {greeting()}, {user.name.split(' ')[0]}
          </div>
          <div className="hint-line">
            {currentPoint.name}
            {currentPoint.address ? ` · ${currentPoint.address}` : ''}
            {currentPoint.code ? ` · код ${currentPoint.code}` : ''}
          </div>
        </div>
        <div className="toolbar">
          <Button variant="ghost" icon="refresh" size="sm" onClick={() => void load()}>
            Обновить
          </Button>
          {can('reportsView') && (
            <ExportMenu
              items={[
                {
                  id: 'stats',
                  label: 'Сводка XLS',
                  busy: downloads.busyKey === 'stats',
                  disabled: downloads.busyKey !== null,
                  onClick: () =>
                    void downloads.run(
                      'stats',
                      '/export/stats',
                      undefined,
                      'selfcrm-stats.xls',
                    ),
                },
              ]}
            />
          )}
        </div>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}
      {downloads.error && <ErrorNote>{downloads.error}</ErrorNote>}

      {loading ? (
        <Loading />
      ) : (
        <>
          {can('reportsView') && stats && (
            <div className="stat-grid">
              <div className="stat">
                <span className="stat-label">Продажи сегодня</span>
                <span className="stat-value">{money(stats.salesTodayTotal)}</span>
                <span className="stat-hint">
                  {stats.salesToday}{' '}
                  {plural(stats.salesToday, 'чек', 'чека', 'чеков')} за смену
                </span>
              </div>
              <div className="stat">
                <span className="stat-label">Себестоимость склада</span>
                <span className="stat-value">{money(stats.stockValueCost)}</span>
                <span className="stat-hint">по цене продажи {money(stats.stockValuePrice)}</span>
              </div>
              <div className="stat">
                <span className="stat-label">Товаров в наличии</span>
                <span className="stat-value">{fmtQty(stats.totalQty)}</span>
                <span className="stat-hint">
                  {stats.products}{' '}
                  {plural(stats.products, 'позиция', 'позиции', 'позиций')} в каталоге
                </span>
              </div>
              <div className={stats.lowStock > 0 ? 'stat stat-warn' : 'stat'}>
                <span className="stat-label">Пора заказать</span>
                <span className="stat-value">{stats.lowStock}</span>
                <span className="stat-hint">позиций на минимуме или ниже</span>
              </div>
              <div className="stat">
                <span className="stat-label">Документов за месяц</span>
                <span className="stat-value">{stats.documentsThisMonth}</span>
                <span className="stat-hint">все виды складских документов</span>
              </div>
            </div>
          )}

          {can('stockView') && (
            <Card>
              <div className="section-head">
                <div className="section-title">Заканчивается на складе</div>
                <a className="section-link" href="#/products">
                  Каталог и склад
                  <Icon name="chevron-right" size={16} />
                </a>
              </div>
              {low.length === 0 ? (
                <div className="hint-line" style={{ paddingTop: 8 }}>
                  Все позиции выше минимального свободного остатка — заказывать пока нечего.
                </div>
              ) : (
                low.map((row) => (
                  <div className="wa-row" key={row.productId}>
                    <div>
                      <div className="cell-title">{row.name}</div>
                      <div className="cell-sub">
                        {row.sku ? `Артикул ${row.sku} · ` : ''}минимум {fmtQty(row.minStock)}{' '}
                        {row.unit}
                        {row.reserved > 0
                          ? ` · на складе ${fmtQty(row.qty)}, резерв ${fmtQty(row.reserved)}`
                          : ''}
                      </div>
                    </div>
                    <Badge tone={row.available <= 0 ? 'red' : 'amber'}>
                      {fmtQty(row.available)} {row.unit}
                    </Badge>
                  </div>
                ))
              )}
            </Card>
          )}

          {can('documentsView') && (
            <Card>
              <div className="section-head">
                <div className="section-title">Последние документы</div>
                <a className="section-link" href="#/documents">
                  Все документы
                  <Icon name="chevron-right" size={16} />
                </a>
              </div>
              {documents.length === 0 ? (
                <div className="hint-line" style={{ paddingTop: 8 }}>
                  Документов пока нет. Начните с прихода товара.
                </div>
              ) : (
                documents.map((doc) => (
                  <div className="wa-row" key={doc.id}>
                    <div>
                      <div className="cell-title">
                        {DOCUMENT_TYPE_LABEL[doc.type]} № {doc.number}
                      </div>
                      <div className="cell-sub">
                        {formatDateTime(doc.date)} · {doc.authorName}
                      </div>
                    </div>
                    <div className="toolbar">
                      <span className="cell-sub">{money(doc.total)}</span>
                      <a
                        className="section-link"
                        href={
                          doc.type === 'shift' && doc.shiftId
                            ? `#/cash/report/${doc.shiftId}`
                            : `#/documents/print/${doc.id}`
                        }
                      >
                        Открыть
                        <Icon name="chevron-right" size={16} />
                      </a>
                    </div>
                  </div>
                ))
              )}
            </Card>
          )}
        </>
      )}
    </div>
  )
}

function greeting(): string {
  const hour = new Date().getHours()
  if (hour < 5) return 'Доброй ночи'
  if (hour < 12) return 'Доброе утро'
  if (hour < 18) return 'Добрый день'
  return 'Добрый вечер'
}
