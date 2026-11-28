import { money } from '../../shared/format.js'
import type { CashShift } from '../../shared/types.js'
import { Card } from './ui'

// Сводка кассовой смены. Один компонент для X-отчёта, закрытия и печатного
// отчёта: цифры не могут разойтись между экранами.
export function CashShiftSummaryView({ shift }: { shift: CashShift }) {
  return (
    <div className="cash-summary">
      <div className="stat-grid cash-summary-grid">
        <div className="stat">
          <span className="stat-label">Выручка</span>
          <span className="stat-value">{money(shift.grossSales)}</span>
          <span className="stat-hint">{shift.salesCount} чек(ов) в смене</span>
        </div>
        <div className="stat">
          <span className="stat-label">Наличные</span>
          <span className="stat-value">{money(shift.cashSales)}</span>
          <span className="stat-hint">принято за смену</span>
        </div>
        <div className="stat">
          <span className="stat-label">Карта</span>
          <span className="stat-value">{money(shift.cardSales)}</span>
          <span className="stat-hint">по терминалу</span>
        </div>
        <div className={shift.returnsTotal > 0 ? 'stat stat-warn' : 'stat'}>
          <span className="stat-label">Возвраты</span>
          <span className="stat-value">{money(shift.returnsTotal)}</span>
          <span className="stat-hint">
            нал. {money(shift.cashRefunds)} · карта {money(shift.cardRefunds)}
          </span>
        </div>
      </div>

      <Card className="cash-summary-card">
        <div className="pay-side-row cash-shift-point">
          <span>Точка смены</span>
          <b>{shift.pointName || '—'}</b>
        </div>
        <div className="pay-side-row">
          <span>Остаток с прошлой смены</span>
          <b>{money(shift.openingCash)}</b>
        </div>
        <div className="pay-side-row">
          <span>Внесения в кассу</span>
          <b>+{money(shift.cashIn)}</b>
        </div>
        <div className="pay-side-row">
          <span>Расходы из кассы</span>
          <b>−{money(shift.cashOut)}</b>
        </div>
        <div className="pay-side-row">
          <span>Возвраты наличными</span>
          <b>−{money(shift.cashRefunds)}</b>
        </div>
        <div className="pay-side-row pay-side-total">
          <span>Требуется в кассе</span>
          <b>{money(shift.expectedCash)}</b>
        </div>
        <div className="pay-side-row">
          <span>Требуется по терминалу</span>
          <b>{money(shift.expectedCard)}</b>
        </div>
        {shift.status === 'closed' && (
          <>
            <div className="pay-side-row">
              <span>Фактически в кассе</span>
              <b>{money(shift.actualCash ?? 0)}</b>
            </div>
            <div className="pay-side-row">
              <span>Фактически по терминалу</span>
              <b>{money(shift.actualCard ?? 0)}</b>
            </div>
            {(shift.discrepancyCash ?? 0) !== 0 && (
              <div className="pay-side-row cash-diff-bad">
                <span>Расхождение по кассе</span>
                <b>{(shift.discrepancyCash ?? 0) > 0 ? '+' : ''}{money(shift.discrepancyCash ?? 0)}</b>
              </div>
            )}
            {(shift.discrepancyCard ?? 0) !== 0 && (
              <div className="pay-side-row cash-diff-bad">
                <span>Расхождение по терминалу</span>
                <b>{(shift.discrepancyCard ?? 0) > 0 ? '+' : ''}{money(shift.discrepancyCard ?? 0)}</b>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  )
}
