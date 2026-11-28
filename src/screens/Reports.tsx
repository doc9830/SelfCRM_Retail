import { useCallback, useEffect, useRef, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { money, plural, qty as fmtQty } from '../../shared/format.js'
import type { PeriodReport } from '../../shared/types.js'
import { Button, Card, ErrorNote, Field, Input, Loading } from '../components/ui'
import { ExportMenu } from '../components/ExportMenu'
import { Icon } from '../components/Icons'
import { SectionTabs, type SectionTabItem } from '../components/SectionTabs'
import { useDownload } from '../download'

// Отчёт за период: деньги, продажи, возвраты, прибыль по дням и точкам.
// Цифры считаются на сервере из первичных платежей и операций, поэтому
// отчёт можно открыть за любой день — даже если смена давно закрыта.

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function dateKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function todayKey(): string {
  return dateKey(new Date())
}

function firstDayOfMonthKey(): string {
  const now = new Date()
  return dateKey(new Date(now.getFullYear(), now.getMonth(), 1))
}

function shiftDays(days: number): string {
  const date = new Date()
  date.setDate(date.getDate() + days)
  return dateKey(date)
}

interface Preset {
  id: string
  label: string
  from: string
  to: string
}

function presets(): Preset[] {
  const now = new Date()
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
  const prevMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1)
  const prevMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0)
  return [
    { id: 'today', label: 'Сегодня', from: todayKey(), to: todayKey() },
    { id: 'week', label: '7 дней', from: shiftDays(-6), to: todayKey() },
    { id: 'month', label: 'Этот месяц', from: dateKey(monthStart), to: todayKey() },
    {
      id: 'prev-month',
      label: 'Прошлый месяц',
      from: dateKey(prevMonthStart),
      to: dateKey(prevMonthEnd),
    },
  ]
}

export function Reports() {
  const { can, currentPoint } = useApp()
  const [from, setFrom] = useState(firstDayOfMonthKey)
  const [to, setTo] = useState(todayKey)
  const [allPoints, setAllPoints] = useState(false)
  const [report, setReport] = useState<PeriodReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const loadRequest = useRef(0)
  const downloads = useDownload()

  const load = useCallback(async () => {
    if (from > to) {
      setError('Начало периода не может быть позже конца')
      setReport(null)
      setLoading(false)
      return
    }
    const request = ++loadRequest.current
    setLoading(true)
    setError('')
    try {
      const data = await api.get<PeriodReport>('/reports/period', {
        query: { from, to, all: allPoints ? 1 : undefined },
      })
      if (request !== loadRequest.current) return
      setReport(data)
    } catch (caught) {
      if (request === loadRequest.current) setError(errorText(caught))
    } finally {
      if (request === loadRequest.current) setLoading(false)
    }
  }, [from, to, allPoints])

  useEffect(() => {
    void load()
  }, [load, currentPoint?.id])

  function applyPreset(preset: Preset) {
    setFrom(preset.from)
    setTo(preset.to)
  }

  const totals = report?.totals
  const activePreset = presets().find((preset) => preset.from === from && preset.to === to)?.id

  // Отчёты — вкладка «Документов»: руководитель открывает сводку за период
  // там же, где смотрит чеки, смены и накладные.
  const tabs: SectionTabItem[] = [
    ...(can('documentsView') ? [{ name: 'documents' as const, label: 'Документы' }] : []),
    { name: 'reports', label: 'Отчёты' },
  ]

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <SectionTabs items={tabs} active="reports" label="Документы" />
          <div className="hint-line">
            {currentPoint ? currentPoint.name : 'Точка не выбрана'}
            {allPoints ? ' и все доступные точки' : ''} · {from} — {to}
            {totals ? ` · чеков ${totals.salesCount}` : ''}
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
              title="Показать отчёт по всем доступным точкам"
            >
              Все точки
            </Button>
          )}
          <ExportMenu
            items={[
              {
                id: 'period',
                label: 'Отчёт XLS',
                busy: downloads.busyKey === 'period',
                disabled: downloads.busyKey !== null,
                onClick: () =>
                  void downloads.run(
                    'period',
                    '/export/period',
                    { from, to, all: allPoints ? 1 : undefined },
                    'selfcrm-period.xls',
                  ),
              },
            ]}
          />
        </div>
      </div>

      <div className="toolbar" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
        {presets().map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={preset.id === activePreset ? 'chip chip-active' : 'chip'}
            onClick={() => applyPreset(preset)}
          >
            {preset.label}
          </button>
        ))}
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
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}
      {downloads.error && <ErrorNote>{downloads.error}</ErrorNote>}

      {loading ? (
        <Loading />
      ) : !report || !totals ? null : (
        <>
          <div className="stat-grid">
            <div className="stat">
              <span className="stat-label">Выручка</span>
              <span className="stat-value">{money(totals.revenue)}</span>
              <span className="stat-hint">
                наличные {money(totals.cashRevenue)} · карта {money(totals.cardRevenue)}
              </span>
            </div>
            <div className={totals.returnsTotal > 0 ? 'stat stat-warn' : 'stat'}>
              <span className="stat-label">Возвраты</span>
              <span className="stat-value">{money(totals.returnsTotal)}</span>
              <span className="stat-hint">
                {totals.returnsCount}{' '}
                {plural(totals.returnsCount, 'возврат', 'возврата', 'возвратов')}
              </span>
            </div>
            <div className="stat">
              <span className="stat-label">Прибыль</span>
              <span className="stat-value">{money(totals.profit)}</span>
              <span className="stat-hint">себестоимость продаж {money(totals.costTotal)}</span>
            </div>
            <div className="stat">
              <span className="stat-label">Средний чек</span>
              <span className="stat-value">{money(totals.averageCheck)}</span>
              <span className="stat-hint">
                {totals.salesCount} {plural(totals.salesCount, 'продажа', 'продажи', 'продаж')}
              </span>
            </div>
            <div className="stat">
              <span className="stat-label">Внесения и расходы</span>
              <span className="stat-value">{money(totals.cashIn - totals.cashOut)}</span>
              <span className="stat-hint">
                внесено {money(totals.cashIn)} · изъято {money(totals.cashOut)}
              </span>
            </div>
            <div
              className={
                Math.abs(totals.discrepancyCash) >= 0.005 ||
                Math.abs(totals.discrepancyCard) >= 0.005
                  ? 'stat stat-warn'
                  : 'stat'
              }
            >
              <span className="stat-label">Расхождения смен</span>
              <span className="stat-value">
                {money(totals.discrepancyCash + totals.discrepancyCard)}
              </span>
              <span className="stat-hint">
                {totals.shiftsCount} {plural(totals.shiftsCount, 'смена', 'смены', 'смен')} ·
                касса {money(totals.discrepancyCash)} · терминал {money(totals.discrepancyCard)}
              </span>
            </div>
          </div>

          <Card>
            <div className="section-head">
              <div className="section-title">По дням</div>
              <div className="hint-line">скидки за период {money(totals.discountTotal)}</div>
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Дата</th>
                    <th className="num">Чеков</th>
                    <th className="num">Выручка</th>
                    <th className="num">Наличные</th>
                    <th className="num">Карта</th>
                    <th className="num">Возвраты</th>
                    <th className="num">Прибыль</th>
                    <th className="num">Внесения</th>
                    <th className="num">Расходы</th>
                  </tr>
                </thead>
                <tbody>
                  {report.days.map((day) => (
                    <tr key={day.date}>
                      <td>{formatDay(day.date)}</td>
                      <td className="num">{day.salesCount}</td>
                      <td className="num">{money(day.revenue)}</td>
                      <td className="num">{money(day.cashRevenue)}</td>
                      <td className="num">{money(day.cardRevenue)}</td>
                      <td className="num">{day.returnsTotal ? money(day.returnsTotal) : '—'}</td>
                      <td className="num">{money(day.profit)}</td>
                      <td className="num">{day.cashIn ? money(day.cashIn) : '—'}</td>
                      <td className="num">{day.cashOut ? money(day.cashOut) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td>
                      <b>Итого</b>
                    </td>
                    <td className="num">{totals.salesCount}</td>
                    <td className="num">
                      <b>{money(totals.revenue)}</b>
                    </td>
                    <td className="num">{money(totals.cashRevenue)}</td>
                    <td className="num">{money(totals.cardRevenue)}</td>
                    <td className="num">{money(totals.returnsTotal)}</td>
                    <td className="num">
                      <b>{money(totals.profit)}</b>
                    </td>
                    <td className="num">{money(totals.cashIn)}</td>
                    <td className="num">{money(totals.cashOut)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </Card>

          {report.points.length > 1 && (
            <Card>
              <div className="section-head">
                <div className="section-title">По точкам</div>
              </div>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Точка</th>
                      <th className="num">Чеков</th>
                      <th className="num">Выручка</th>
                      <th className="num">Возвраты</th>
                      <th className="num">Прибыль</th>
                      <th className="num">Внесения</th>
                      <th className="num">Расходы</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.points.map((point) => (
                      <tr key={point.pointId}>
                        <td>{point.pointName}</td>
                        <td className="num">{point.salesCount}</td>
                        <td className="num">{money(point.revenue)}</td>
                        <td className="num">
                          {point.returnsTotal ? money(point.returnsTotal) : '—'}
                        </td>
                        <td className="num">{money(point.profit)}</td>
                        <td className="num">{point.cashIn ? money(point.cashIn) : '—'}</td>
                        <td className="num">{point.cashOut ? money(point.cashOut) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          <Card>
            <div className="section-head">
              <div className="section-title">Товары</div>
              <div className="hint-line">топ-20 по выручке за период</div>
            </div>
            {report.products.length === 0 ? (
              <div className="hint-line" style={{ paddingTop: 8 }}>
                За выбранный период продаж не было.
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Товар</th>
                      <th className="num">Кол-во</th>
                      <th className="num">Выручка</th>
                      <th className="num">Себестоимость</th>
                      <th className="num">Прибыль</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.products.map((product) => (
                      <tr key={product.productId}>
                        <td>
                          <div className="cell-title">{product.name}</div>
                          <div className="cell-sub">{product.unit}</div>
                        </td>
                        <td className="num">{fmtQty(product.qty)}</td>
                        <td className="num">{money(product.revenue)}</td>
                        <td className="num">{money(product.cost)}</td>
                        <td className="num">{money(product.profit)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <div className="hint-line" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Icon name="history" size={14} />
            Все операции по кассе с фильтрами — в разделе{' '}
            <a className="section-link" href="#/cash/journal">
              Журнал кассы
            </a>
          </div>
        </>
      )}
    </div>
  )
}

function formatDay(value: string): string {
  const date = new Date(`${value}T00:00:00`)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', weekday: 'short' })
}
