import { useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDateTime, money } from '../../shared/format.js'
import type { CashShift, FiscalReceipt, FiscalReceiptType } from '../../shared/types.js'
import { CashShiftSummaryView } from '../components/CashShiftSummary'
import { FiscalPrintDialog } from '../components/FiscalPrintDialog'
import { Icon } from '../components/Icons'
import { Badge, Button, Card, ErrorNote, Loading } from '../components/ui'
import { navigate } from '../router'

// Подписи фискальных документов смены. Z-отчёт печатается автоматически при
// закрытии кассы, поэтому его отсутствие в списке — повод проверить ККТ.
const FISCAL_TYPE_LABEL: Record<FiscalReceiptType, string> = {
  sale: 'Чек продажи',
  refund: 'Чек возврата',
  test: 'Тестовый чек',
  z_report: 'Z-отчёт',
  copy: 'Копия чека',
}

// Отчёт по закрытой смене. Создаётся автоматически при закрытии кассы
// и доступен из журнала «Документы» как документ «Отчёт смены».
export function CashShiftReport({ id }: { id: string }) {
  const { can, settings } = useApp()
  const manageFiscal = can('fiscalManage')
  const [shift, setShift] = useState<CashShift | null>(null)
  const [fiscal, setFiscal] = useState<FiscalReceipt[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [printReceiptId, setPrintReceiptId] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setLoading(true)
    api
      .get<CashShift>(`/cash/shifts/${id}`)
      .then((data) => {
        if (alive) setShift(data)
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
  }, [id])

  // Фискальные документы смены видит только тот, кто отвечает за ККТ.
  useEffect(() => {
    if (!manageFiscal) return
    let alive = true
    api
      .get<FiscalReceipt[]>('/fiscal/receipts', { query: { shiftId: id, limit: 100 } })
      .then((data) => {
        if (alive) setFiscal(data)
      })
      .catch(() => {
        if (alive) setFiscal([])
      })
    return () => {
      alive = false
    }
  }, [id, manageFiscal])

  if (loading) return <Loading text="Открываем отчёт по смене…" />
  if (error || !shift) return <ErrorNote>{error || 'Смена не найдена'}</ErrorNote>

  return (
    <div className="section cash-report">
      <div className="section-head">
        <div>
          <div className="section-title">Отчёт по смене</div>
          <div className="hint-line">
            {shift.pointName} · {formatDateTime(shift.openedAt)} —{' '}
            {shift.closedAt ? formatDateTime(shift.closedAt) : 'открыта'} · {shift.openedByName}
            {shift.closedByName ? ` / ${shift.closedByName}` : ''}
          </div>
        </div>
        <div className="toolbar">
          <Button
            variant="ghost"
            icon="chevron-left"
            onClick={() => navigate({ name: 'cash', id: null })}
          >
            В кассу
          </Button>
          {can('documentsView') && (
            <Button
              variant="outline"
              icon="doc"
              onClick={() => navigate({ name: 'documents', id: null })}
            >
              В документы
            </Button>
          )}
          <Button icon="print" onClick={() => window.print()}>
            Печать
          </Button>
        </div>
      </div>

      {shift.closeMode === 'discrepancy' && (
        <div className="cash-diff-bad cash-diff-box">
          <Icon name="alert" size={18} /> Смена закрыта с расхождением. При следующем открытии
          пересчитайте кассу и внесите фактическую сумму — разница будет оформлена корректировкой.
        </div>
      )}
      {shift.note && <div className="notice-note">Комментарий к смене: {shift.note}</div>}

      <CashShiftSummaryView shift={shift} />

      <Card>
        <div className="pos-card-title">Движения денег</div>
        {shift.operations.length === 0 ? (
          <div className="field-hint">Внесений и расходов не было.</div>
        ) : (
          <div className="sale-return-list">
            {shift.operations.map((item) => (
              <div className="sale-return-item" key={item.id}>
                <div>
                  <b>
                    {item.kind === 'opening'
                      ? 'Корректировка при открытии'
                      : item.type === 'in'
                        ? 'Внесение'
                        : 'Расход'}
                  </b>
                  <div className="cell-sub">
                    {formatDateTime(item.createdAt)} · {item.authorName}
                    {item.comment ? ` · ${item.comment}` : ''}
                  </div>
                </div>
                <div className={item.type === 'in' ? 'movement-in' : 'movement-out'}>
                  <b>
                    {item.type === 'in' ? '+' : '−'}
                    {money(item.amount)}
                  </b>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card>
        <div className="pos-card-head">
          <div className="pos-card-title">Итоги</div>
          {shift.reportDocumentId ? (
            <Badge tone="green">документ создан</Badge>
          ) : (
            <Badge tone="amber">смена открыта</Badge>
          )}
        </div>
        <div className="pay-side-row">
          <span>Продаж в смене</span>
          <b>{shift.salesCount}</b>
        </div>
        <div className="pay-side-row">
          <span>Возвратов в смене</span>
          <b>{shift.returnsCount}</b>
        </div>
        <div className="pay-side-row">
          <span>Чистая выручка</span>
          <b>{money(shift.netSales)}</b>
        </div>
        <div className="pay-side-row">
          <span>Остаток на конец смены</span>
          <b>{money(shift.actualCash ?? shift.expectedCash)}</b>
        </div>
      </Card>

      {/* Z-отчёт ставится в очередь при закрытии смены, поэтому его статус
          виден здесь же. В браузерном режиме кассир печатает Z сам — блок
          показывается и без права «Управление ККТ». */}
      {(manageFiscal || fiscal.some((receipt) => receipt.deviceKind === 'browser')) &&
        fiscal.length > 0 && (
        <Card>
          <div className="pos-card-title">Фискальные документы смены</div>
          <div className="sale-return-list">
            {fiscal.map((receipt) => (
              <div className="sale-return-item" key={receipt.id}>
                <div>
                  <b>{FISCAL_TYPE_LABEL[receipt.type]}</b>
                  <div className="cell-sub">
                    {formatDateTime(receipt.createdAt)} · {receipt.deviceName} ·{' '}
                    {money(receipt.total)}
                    {receipt.status === 'printed'
                      ? ` · ФД № ${receipt.fdNumber}`
                      : receipt.status === 'queued'
                        ? ' · в очереди на печать'
                        : receipt.status === 'skipped'
                          ? ' · без чека'
                          : ` · ошибка${receipt.error ? `: ${receipt.error}` : ''}`}
                  </div>
                </div>
                {settings.fiscalEnabled &&
                  receipt.deviceKind === 'browser' &&
                  (receipt.status === 'queued' || receipt.status === 'failed') && (
                    <Button
                      size="sm"
                      variant="outline"
                      icon="print"
                      onClick={() => setPrintReceiptId(receipt.id)}
                    >
                      Напечатать
                    </Button>
                  )}
                <Badge
                  tone={
                    receipt.status === 'printed'
                      ? 'green'
                      : receipt.status === 'queued' || receipt.status === 'skipped'
                        ? 'amber'
                        : 'red'
                  }
                >
                  {receipt.status === 'printed'
                    ? 'напечатан'
                    : receipt.status === 'queued'
                      ? 'в очереди'
                      : receipt.status === 'skipped'
                        ? 'без чека'
                        : 'ошибка'}
                </Badge>
              </div>
            ))}
          </div>
        </Card>
      )}

      {printReceiptId && (
        <FiscalPrintDialog
          receiptId={printReceiptId}
          onClose={() => setPrintReceiptId(null)}
          onUpdated={() => {
            void api
              .get<FiscalReceipt[]>('/fiscal/receipts', { query: { shiftId: id, limit: 100 } })
              .then(setFiscal)
              .catch(() => undefined)
          }}
        />
      )}
    </div>
  )
}
