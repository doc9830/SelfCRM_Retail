import { useCallback, useEffect, useRef, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDateTime, money } from '../../shared/format.js'
import type {
  CashOperationType,
  CashShift,
  CashShiftClosePreview,
  CashShiftState,
  FiscalReceipt,
} from '../../shared/types.js'
import { CashShiftSummaryView } from '../components/CashShiftSummary'
import { FiscalPrintDialog } from '../components/FiscalPrintDialog'
import { notifyShiftChanged } from '../components/ShiftBanner'
import { Icon } from '../components/Icons'
import { SectionTabs, type SectionTabItem } from '../components/SectionTabs'
import {
  Button,
  Card,
  ErrorNote,
  Field,
  Input,
  Loading,
  Modal,
  Select,
  Textarea,
} from '../components/ui'
import { navigate } from '../router'

type OperationType = CashOperationType

// Касса: открытие и закрытие смены, внесения и расходы, X-отчёт.
// Баннер в шапке напоминает о незакрытой смене, а этот экран ведёт её
// до отчёта в журнале «Документы».
export function Cash() {
  const { can, currentPoint, points, setCurrentPoint, settings } = useApp()
  const [state, setState] = useState<CashShiftState | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [openCash, setOpenCash] = useState('')
  const [openModal, setOpenModal] = useState(false)
  // Z-отчёт в браузерном режиме печатает кассир: после закрытия смены
  // показываем диалог, а в отчёт переходим после его закрытия.
  const [pendingPrint, setPendingPrint] = useState<{ receiptId: string; shiftId: string } | null>(
    null,
  )
  const [openPointId, setOpenPointId] = useState('')
  const [openCarry, setOpenCarry] = useState<number | null>(null)
  const [openPointBusy, setOpenPointBusy] = useState(false)
  const openPointRequest = useRef(0)
  const [operation, setOperation] = useState<OperationType | null>(null)
  const [operationAmount, setOperationAmount] = useState('')
  const [operationComment, setOperationComment] = useState('')
  const [closeOpen, setCloseOpen] = useState(false)
  const [actualCash, setActualCash] = useState('')
  const [actualCard, setActualCard] = useState('')
  const [closeNote, setCloseNote] = useState('')
  const [preview, setPreview] = useState<CashShiftClosePreview | null>(null)
  const [xReport, setXReport] = useState(false)
  const loadRequest = useRef(0)

  const load = useCallback(async () => {
    const request = ++loadRequest.current
    setLoading(true)
    setError('')
    try {
      const data = await api.get<CashShiftState>('/cash/shift/current')
      // После переключения точки ответ старой точки уже не нужен: иначе
      // на экране могла бы остаться чужая смена.
      if (request !== loadRequest.current) return
      setState(data)
      if (!data.shift) setOpenCash(String(data.carryCash))
    } catch (caught) {
      if (request === loadRequest.current) setError(errorText(caught))
    } finally {
      if (request === loadRequest.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, currentPoint?.id])

  function startOpenShift() {
    openPointRequest.current += 1
    setError('')
    setNotice('')
    // Модальное окно сразу показывает текущую точку: её можно оставить или
    // выбрать другую из списка. Смена будет привязана ровно к этой точке.
    const initialPointId = currentPoint?.id ?? ''
    setOpenPointId(initialPointId)
    setOpenCarry(null)
    setOpenCash('')
    setOpenPointBusy(Boolean(initialPointId))
    setOpenModal(true)
    if (initialPointId) void chooseOpenPoint(initialPointId)
  }

  async function chooseOpenPoint(id: string) {
    const request = ++openPointRequest.current
    setOpenPointId(id)
    setOpenCash('')
    setOpenCarry(null)
    if (!id) {
      setOpenPointBusy(false)
      return
    }
    setOpenPointBusy(true)
    setError('')
    try {
      // Остаток прошлой смены зависит от точки, поэтому подтягиваем его
      // до ввода фактической суммы.
      const data = await api.get<CashShiftState>('/cash/shift/current', { pointId: id })
      if (request !== openPointRequest.current) return
      if (data.shift) {
        setError(`На точке «${currentPointName(id)}» смена уже открыта. Выберите другую точку.`)
        return
      }
      setOpenCarry(data.carryCash)
      setOpenCash(String(data.carryCash))
    } catch (caught) {
      if (request === openPointRequest.current) setError(errorText(caught))
    } finally {
      if (request === openPointRequest.current) setOpenPointBusy(false)
    }
  }

  function currentPointName(id: string): string {
    return points.find((point) => point.id === id)?.name ?? 'точка'
  }

  async function openShift() {
    if (busy || !openPointId || openPointBusy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const data = await api.post<CashShiftState>('/cash/shifts/open', {
        pointId: openPointId,
        openingCash: openCash.trim() === '' ? undefined : Number(openCash) || 0,
      })
      setState(data)
      // Смена окончательно закрепляет рабочую точку: после открытия интерфейс
      // переключается туда же, а не остаётся на ранее выбранной вкладке.
      setCurrentPoint(data.userShift?.pointId ?? openPointId)
      setOpenModal(false)
      notifyShiftChanged()
      setNotice(`Смена открыта на точке «${currentPointName(openPointId)}». Можно принимать оплату.`)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  async function saveOperation() {
    if (!operation || busy) return
    setBusy(true)
    setError('')
    try {
      await api.post<CashShift>('/cash/shifts/current/operations', {
        type: operation,
        amount: Number(operationAmount) || 0,
        comment: operationComment,
      })
      setOperation(null)
      setOperationAmount('')
      setOperationComment('')
      setNotice(operation === 'in' ? 'Внесение сохранено.' : 'Расход сохранён.')
      await load()
      notifyShiftChanged()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  async function checkClose() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const data = await api.post<CashShiftClosePreview>(
        '/cash/shifts/current/preview-close',
        { actualCash: Number(actualCash) || 0, actualCard: Number(actualCard) || 0 },
      )
      setPreview(data)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  async function closeShift(closeWithDiscrepancy: boolean) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const shift = await api.post<CashShift>('/cash/shifts/current/close', {
        actualCash: Number(actualCash) || 0,
        actualCard: Number(actualCard) || 0,
        closeWithDiscrepancy,
        note: closeNote,
      })
      notifyShiftChanged()
      setCloseOpen(false)
      setPreview(null)
      // Z-отчёт в режиме browser остаётся queued: печатаем его из браузера
      // сразу после закрытия, пока кассир стоит у кассы.
      let zReportId = ''
      try {
        const receipts = await api.get<FiscalReceipt[]>('/fiscal/receipts', {
          query: { shiftId: shift.id },
        })
        const queued = receipts.find(
          (receipt) => receipt.type === 'z_report' && receipt.status === 'queued',
        )
        if (queued) zReportId = queued.id
      } catch {
        // Журнал недоступен (например, нет права на чеки) — просто открываем
        // отчёт смены: продажа и закрытие смены уже сохранены.
      }
      if (zReportId) {
        setPendingPrint({ receiptId: zReportId, shiftId: shift.id })
      } else {
        navigate({ name: 'shiftReport', id: shift.id })
      }
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  if (!can('salesCreate')) {
    return <ErrorNote>Раздел «Касса» доступен тем, кто оформляет продажи.</ErrorNote>
  }
  if (loading) return <Loading text="Проверяем кассовую смену…" />
  if (error && !state) return <ErrorNote>{error}</ErrorNote>
  if (!state) return <ErrorNote>Не удалось загрузить кассу</ErrorNote>

  const shift = state.shift
  const userShift = state.userShift
  const ownShiftHere = Boolean(shift && userShift && shift.id === userShift.id)
  const shiftElsewhere = Boolean(userShift && userShift.pointId !== currentPoint?.id)
  // «Смена» — рабочее место кассира, «Журнал кассы» — история денег за любой
  // период. Обе части одного раздела, поэтому меню остаётся коротким.
  const tabs: SectionTabItem[] = [
    { name: 'cash', label: 'Смена' },
    ...(can('salesView') || can('reportsView')
      ? [{ name: 'cashJournal' as const, label: 'Журнал кассы' }]
      : []),
  ]
  return (
    <div className={`section cash-screen${xReport ? ' cash-screen-xprint' : ''}`}>
      <div className="section-head">
        <div>
          <SectionTabs items={tabs} active="cash" label="Касса" />
          <div className="hint-line">
            {shift?.pointName ?? currentPoint?.name ?? 'Точка не выбрана'} ·{' '}
            {shift
              ? `смена открыта ${formatDateTime(shift.openedAt)}`
              : shiftElsewhere
                ? `смена открыта на точке «${userShift?.pointName}»`
                : 'смена не открыта'}
          </div>
        </div>
        <div className="toolbar">
          <Button variant="ghost" icon="refresh" size="sm" onClick={() => void load()}>
            Обновить
          </Button>
          {shift && (
            <Button variant="outline" icon="doc" size="sm" onClick={() => setXReport(true)}>
              X-отчёт
            </Button>
          )}
        </div>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}
      {notice && <div className="notice-note">{notice}</div>}

      {!shift ? (
        <div className="cash-open-grid">
          {shiftElsewhere ? (
            <Card className="cash-open-card">
              <div className="pos-card-title">Смена уже открыта</div>
              <div className="shift-warning">
                <Icon name="alert" size={18} />
                У вас открыта смена на точке «{userShift?.pointName}». Заказы, оплата и склад
                этой точки доступны только там — на других точках можно смотреть данные, но не
                менять их. Перемещения между складами доступны всегда.
              </div>
              <Button
                icon="map-pin"
                onClick={() => {
                  if (userShift) setCurrentPoint(userShift.pointId)
                }}
              >
                Перейти к смене
              </Button>
            </Card>
          ) : (
            <Card className="cash-open-card">
              <div className="pos-card-title">Открыть смену</div>
              <div className="hint-line">
                Сначала выберите торговую точку. Из прошлой смены этой точки переносится остаток,
                затем укажите фактическую сумму в кассе — разница станет корректировкой.
              </div>
              <Button icon="cash" onClick={startOpenShift} disabled={busy}>
                Открыть смену
              </Button>
            </Card>
          )}

          <Card>
            <div className="pos-card-title">История смен</div>
            {state.history.length === 0 ? (
              <div className="field-hint">Закрытых смен пока нет.</div>
            ) : (
              <ShiftHistory history={state.history} />
            )}
          </Card>
        </div>
      ) : (
        <>
          {!ownShiftHere && (
            <div className="shift-warning">
              <Icon name="alert" size={18} />
              {shiftElsewhere
                ? `Смена на этой точке открыта другим сотрудником, а ваша смена — на точке «${userShift?.pointName}». Денежные операции и склад доступны только в вашей смене.`
                : `На этой точке смена открыта другим сотрудником (${shift.openedByName || 'кассир'}). Денежные операции и склад доступны только её кассиру.`}
            </div>
          )}
          {ownShiftHere && state.expired && (
            <div className="shift-warning">
              <Icon name="alert" size={18} />
              Смена длится больше 24 часов. Денежные операции заблокированы — закройте смену.
            </div>
          )}
          <CashShiftSummaryView shift={shift} />

          {ownShiftHere && (
            <div className="toolbar cash-actions">
              <Button
                variant="outline"
                icon="arrow-down"
                onClick={() => setOperation('in')}
                disabled={state.expired}
                title={state.expired ? 'Смена просрочена — сначала закройте её' : undefined}
              >
                Внесение
              </Button>
              <Button
                variant="outline"
                icon="arrow-up"
                onClick={() => setOperation('out')}
                disabled={state.expired}
                title={state.expired ? 'Смена просрочена — сначала закройте её' : undefined}
              >
                Расход
              </Button>
              <span className="print-toolbar-spacer" />
              <Button variant="danger" icon="lock" onClick={() => setCloseOpen(true)}>
                Закрыть смену
              </Button>
            </div>
          )}

          <Card>
            <div className="pos-card-head">
              <div className="pos-card-title">Движения денег в смене</div>
              <span className="badge">{shift.openedByName}</span>
            </div>
            {shift.operations.length === 0 ? (
              <div className="field-hint">Внесений и расходов пока нет.</div>
            ) : (
              <div className="sale-return-list">
                {shift.operations.map((item) => (
                  <div className="sale-return-item" key={item.id}>
                    <div>
                      <b>{item.kind === 'opening' ? 'Корректировка при открытии' : item.type === 'in' ? 'Внесение' : 'Расход'}</b>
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
            <div className="pos-card-title">История смен</div>
            <ShiftHistory history={state.history} />
          </Card>
        </>
      )}


      {xReport && shift && (
        <Modal title="X-отчёт" onClose={() => setXReport(false)} wide>
          <CashShiftSummaryView shift={shift} />
          <div className="form-actions">
            <Button variant="ghost" onClick={() => setXReport(false)}>
              Закрыть
            </Button>
            <Button icon="print" onClick={() => window.print()}>
              Печать
            </Button>
          </div>
        </Modal>
      )}

      {openModal && (
        <Modal
          title="Открытие кассовой смены"
          onClose={() => {
            openPointRequest.current += 1
            setOpenModal(false)
            setOpenPointId('')
            setOpenCarry(null)
            setOpenPointBusy(false)
          }}
        >
          <div className="cash-modal">
            <Field
              label="Точка смены"
              hint="Смена, её касса, заказы и склад будут привязаны именно к этой точке."
            >
              <Select
                value={openPointId}
                onChange={(id) => void chooseOpenPoint(id)}
                placeholder="Выберите точку"
                disabled={busy}
                options={(can('canSwitchPoints')
                  ? points
                  : points.filter((point) => point.id === currentPoint?.id)
                ).map((point) => ({ value: point.id, label: point.name }))}
              />
            </Field>

            {openPointId && (
              <>
                {openPointBusy ? (
                  <div className="field-hint">Проверяем прошлую смену выбранной точки…</div>
                ) : (
                  <>
                    <Field
                      label="Фактическая сумма в кассе"
                      hint={
                        openCarry === null
                          ? 'Сначала выберите точку'
                          : `Перенос с прошлой смены: ${money(openCarry)}`
                      }
                    >
                      <Input
                        type="number"
                        min={0}
                        step="0.01"
                        value={openCash}
                        onChange={(event) => setOpenCash(event.target.value)}
                        disabled={openCarry === null}
                      />
                    </Field>
                    {openCarry !== null && (
                      <div className="hint-line">
                        Пересчитайте кассу на выбранной точке. Если факт отличается от переноса{' '}
                        <b>{money(openCarry)}</b>, в смене появится корректировка при открытии.
                      </div>
                    )}
                  </>
                )}
              </>
            )}

            {error && <ErrorNote>{error}</ErrorNote>}

            <div className="form-actions">
              <Button
                variant="ghost"
                onClick={() => {
                  openPointRequest.current += 1
                  setOpenModal(false)
                  setOpenPointBusy(false)
                }}
              >
                Отмена
              </Button>
              <Button
                icon="cash"
                onClick={() => void openShift()}
                disabled={busy || openPointBusy || !openPointId || openCarry === null}
              >
                {busy
                  ? 'Открываем…'
                  : openPointId
                    ? `Открыть смену на «${currentPointName(openPointId)}»`
                    : 'Открыть смену'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {operation && (
        <Modal
          title={operation === 'in' ? 'Внесение в кассу' : 'Расход из кассы'}
          onClose={() => setOperation(null)}
        >
          <div className="cash-modal">
            <Field
              label="Сумма"
              hint={
                operation === 'in'
                  ? 'Деньги добавляются к остатку в кассе'
                  : 'Деньги уменьшают остаток в кассе'
              }
            >
              <Input
                type="number"
                min={0}
                step="0.01"
                value={operationAmount}
                onChange={(event) => setOperationAmount(event.target.value)}
                autoFocus
              />
            </Field>
            <Field label="Комментарий" hint="Например: размен, инкассация, покупка пакетов">
              <Input
                value={operationComment}
                onChange={(event) => setOperationComment(event.target.value)}
              />
            </Field>
            <div className="form-actions">
              <Button variant="ghost" onClick={() => setOperation(null)}>
                Отмена
              </Button>
              <Button icon="save" onClick={() => void saveOperation()} disabled={busy}>
                {busy ? 'Сохраняем…' : 'Сохранить'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {closeOpen && shift && (
        <Modal
          title={settings.fiscalEnabled ? 'Закрытие смены · Z-отчёт' : 'Закрытие смены'}
          onClose={() => {
            setCloseOpen(false)
            setPreview(null)
          }}
          wide
        >
          <div className="cash-modal">
            {!preview ? (
              <>
                <CashShiftSummaryView shift={shift} />
                <div className="cash-close-fields">
                  <Field label="Фактическая сумма в кассе" hint="Пересчитайте наличные">
                    <Input
                      type="number"
                      min={0}
                      step="0.01"
                      value={actualCash}
                      onChange={(event) => setActualCash(event.target.value)}
                      autoFocus
                    />
                  </Field>
                  <Field label="Фактическая сумма по терминалу" hint="Снимите итог с терминала">
                    <Input
                      type="number"
                      min={0}
                      step="0.01"
                      value={actualCard}
                      onChange={(event) => setActualCard(event.target.value)}
                    />
                  </Field>
                </div>
                <Field label="Комментарий" hint="Необязательно: причина расхождения">
                  <Textarea
                    rows={2}
                    value={closeNote}
                    onChange={(event) => setCloseNote(event.target.value)}
                  />
                </Field>
                <div className="form-actions">
                  <Button variant="ghost" onClick={() => setCloseOpen(false)}>
                    Отмена
                  </Button>
                  <Button icon="check" onClick={() => void checkClose()} disabled={busy}>
                    {busy ? 'Сверяем…' : 'Проверить суммы'}
                  </Button>
                </div>
              </>
            ) : (

              <>
                <div className={preview.hasDiscrepancy ? 'cash-diff-bad cash-diff-box' : 'cash-diff-ok cash-diff-box'}>
                  {preview.hasDiscrepancy
                    ? 'Суммы не сходятся. Проверьте поля, подсвеченные красным, или закройте смену с расхождением.'
                    : 'Все суммы сходятся. Смену можно закрыть.'}
                </div>
                <div className="cash-summary-card">
                  <div
                    className={
                      Math.abs(preview.discrepancyCash) >= 0.005
                        ? 'pay-side-row cash-diff-bad'
                        : 'pay-side-row'
                    }
                  >
                    <span>Касса: ожидалось / фактически</span>
                    <b>
                      {money(preview.shift.expectedCash)} / {money(preview.actualCash)}
                    </b>
                  </div>
                  {Math.abs(preview.discrepancyCash) >= 0.005 && (
                    <div className="pay-side-row cash-diff-bad">
                      <span>Расхождение по кассе</span>
                      <b>
                        {preview.discrepancyCash > 0 ? '+' : ''}
                        {money(preview.discrepancyCash)}
                      </b>
                    </div>
                  )}
                  <div
                    className={
                      Math.abs(preview.discrepancyCard) >= 0.005
                        ? 'pay-side-row cash-diff-bad'
                        : 'pay-side-row'
                    }
                  >
                    <span>Терминал: ожидалось / фактически</span>
                    <b>
                      {money(preview.shift.expectedCard)} / {money(preview.actualCard)}
                    </b>
                  </div>
                  {Math.abs(preview.discrepancyCard) >= 0.005 && (
                    <div className="pay-side-row cash-diff-bad">
                      <span>Расхождение по терминалу</span>
                      <b>
                        {preview.discrepancyCard > 0 ? '+' : ''}
                        {money(preview.discrepancyCard)}
                      </b>
                    </div>
                  )}
                </div>
                <div className="form-actions">
                  <Button variant="ghost" onClick={() => setPreview(null)}>
                    Исправить
                  </Button>
                  <Button
                    variant={preview.hasDiscrepancy ? 'danger' : 'primary'}
                    icon="lock"
                    onClick={() => void closeShift(preview.hasDiscrepancy)}
                    disabled={busy}
                  >
                    {busy
                      ? 'Закрываем…'
                      : preview.hasDiscrepancy
                        ? 'Закрыть с расхождением'
                        : 'Закрыть смену'}
                  </Button>
                </div>
              </>
            )}
          </div>
        </Modal>
      )}

      {xReport && shift && (
        <div className="x-report-print">
          <div className="section-title">X-отчёт по кассовой смене</div>
          <div className="hint-line">
            {currentPoint?.name ?? '—'} · {formatDateTime(shift.openedAt)} · {shift.openedByName}
          </div>
          <CashShiftSummaryView shift={shift} />
        </div>
      )}

      {pendingPrint && (
        <FiscalPrintDialog
          receiptId={pendingPrint.receiptId}
          onClose={() => {
            const shiftId = pendingPrint.shiftId
            setPendingPrint(null)
            navigate({ name: 'shiftReport', id: shiftId })
          }}
        />
      )}
    </div>
  )
}

function ShiftHistory({ history }: { history: CashShift[] }) {
  if (history.length === 0) return <div className="field-hint">Закрытых смен пока нет.</div>
  return (
    <div className="sale-return-list">
      {history.map((item) => (
        <div className="sale-return-item" key={item.id}>
          <div>
            <b>{formatDateTime(item.openedAt)}</b>
            <div className="cell-sub">
              закрыта {item.closedAt ? formatDateTime(item.closedAt) : '—'} ·{' '}
              {item.closedByName || '—'}
            </div>
            {item.closeMode === 'discrepancy' && (
              <span className="badge badge-red">с расхождением</span>
            )}
          </div>
          <div className="sale-return-money">
            <b>{money(item.netSales)}</b>
            <Button
              variant="outline"
              size="sm"
              icon="doc"
              onClick={() => navigate({ name: 'shiftReport', id: item.id })}
            >
              Отчёт
            </Button>
          </div>
        </div>
      ))}
    </div>
  )
}

