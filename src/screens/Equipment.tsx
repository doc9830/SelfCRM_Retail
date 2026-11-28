import { useCallback, useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDate, formatDateTime, money, plural } from '../../shared/format.js'
import type {
  FiscalAlert,
  FiscalDevice,
  FiscalDeviceKind,
  FiscalPaymentObject,
  FiscalPrintSettings,
  FiscalReceipt,
  FiscalReceiptStatus,
  FiscalReceiptType,
  FiscalTaxationType,
  FiscalVatType,
  Point,
} from '../../shared/types.js'
import {
  checkAtolConnection,
  defaultAtolSettings,
  readAtolDeviceInfo,
  taxationLabel,
  type AtolCheckResult,
  type AtolDeviceInfo,
} from '../atolWeb'
import { describeAtolFailure } from '../atolDiagnostics'
import { FiscalPrintDialog } from '../components/FiscalPrintDialog'
import { Icon } from '../components/Icons'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorNote,
  Field,
  Input,
  Loading,
  Modal,
  Select,
  cx,
} from '../components/ui'

// Оборудование: фискальные регистраторы точек и журнал чеков. Экран нужен
// администратору, чтобы подключить ККТ, проверить связь тестовой печатью и
// повторить чек, который не напечатался при продаже.

const KIND_LABEL: Record<FiscalDeviceKind, string> = {
  emulator: 'Эмулятор ККТ',
  cloud: 'Облачный провайдер',
  agent: 'Агент АТОЛ',
  browser: 'Веб-сервер АТОЛ (из браузера)',
}

const TYPE_LABEL: Record<FiscalReceiptType, string> = {
  sale: 'продажа',
  refund: 'возврат',
  test: 'тест',
  z_report: 'отчёт смены',
  copy: 'копия',
}

const STATUS_LABEL: Record<FiscalReceiptStatus, string> = {
  printed: 'напечатан',
  failed: 'ошибка',
  queued: 'в очереди',
  skipped: 'без чека',
}

// Итог проверки связи одинаков для карточки устройства и формы настроек.
// Версия API видна, чтобы было понятно, по какому протоколу ответил сервер.
function atolCheckText(result: AtolCheckResult): string {
  const api = result.api === 'v2' ? 'API /api/v2' : 'WEB-сервер'
  return (
    `${result.device}: связь есть (${api}), смена ` +
    `${result.shiftOpened ? 'открыта' : 'закрыта'}` +
    (result.shiftNumber ? ` (№ ${result.shiftNumber})` : '')
  )
}

const STATUS_TONE: Record<FiscalReceiptStatus, 'green' | 'red' | 'amber'> = {
  printed: 'green',
  failed: 'red',
  queued: 'amber',
  skipped: 'amber',
}


export function Equipment() {
  const { points, currentPoint, can, settings } = useApp()
  const manage = can('fiscalManage')
  const [devices, setDevices] = useState<FiscalDevice[]>([])
  const [receipts, setReceipts] = useState<FiscalReceipt[]>([])
  const [alerts, setAlerts] = useState<FiscalAlert[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [editing, setEditing] = useState<FiscalDevice | 'new' | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  // Чек, который печатается из браузера (режим browser).
  const [printReceiptId, setPrintReceiptId] = useState<string | null>(null)

  // silent — тихое обновление после теста печати или повтора: список не
  // должен мигать «Загрузкой» при каждом действии.
  const load = useCallback(async (silent = false) => {
    if (!manage) {
      setLoading(false)
      return
    }
    if (!silent) setLoading(true)
    setError('')
    try {
      // ?all=1 — устройства и чеки по всем доступным точкам: администратор
      // обслуживает всё оборудование, а не только текущую кассу.
      const [deviceData, receiptData, alertData] = await Promise.all([
        api.get<FiscalDevice[]>('/fiscal/devices', { query: { all: 1 } }),
        api.get<FiscalReceipt[]>('/fiscal/receipts', { query: { all: 1, limit: 30 } }),
        api.get<FiscalAlert[]>('/fiscal/alerts', { query: { all: 1 } }),
      ])
      setDevices(deviceData)
      setReceipts(receiptData)
      setAlerts(alertData)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [manage])

  useEffect(() => {
    void load()
  }, [load])

  async function run(id: string, action: () => Promise<void>) {
    setBusyId(id)
    setError('')
    setNotice('')
    try {
      await action()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusyId(null)
    }
  }

  function testPrint(device: FiscalDevice) {
    void run(device.id, async () => {
      const receipt = await api.post<FiscalReceipt>(`/fiscal/devices/${device.id}/test`)
      setNotice(`Тестовый чек напечатан: ФД № ${receipt.fdNumber}`)
      await load(true)
    })
  }

  // Проверка связи с веб-сервером АТОЛ выполняется из браузера: сервер CRM
  // не видит 127.0.0.1 кассы. Печати нет — проверять можно в любой момент.
  function checkConnection(device: FiscalDevice) {
    void run(device.id, async () => {
      try {
        const result = await checkAtolConnection(device.printSettings)
        setNotice(atolCheckText(result))
      } catch (caught) {
        // Проверка не прошла: вместо «Failed to fetch» показываем причину —
        // CSP, CORS, блокировка локальной сети или молчащий веб-сервер.
        setError(await describeAtolFailure(device.printSettings.url, caught))
      }
    })
  }

  function testOrCheck(device: FiscalDevice) {
    if (device.kind === 'browser') checkConnection(device)
    else testPrint(device)
  }

  function toggle(device: FiscalDevice) {
    void run(device.id, async () => {
      const updated = await api.patch<FiscalDevice>(`/fiscal/devices/${device.id}`, {
        active: !device.active,
      })
      setDevices((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
    })
  }

  function remove(device: FiscalDevice) {
    if (!window.confirm(`Удалить устройство «${device.name}»?`)) return
    void run(device.id, async () => {
      await api.delete(`/fiscal/devices/${device.id}`)
      setDevices((prev) => prev.filter((item) => item.id !== device.id))
    })
  }

  function retry(receipt: FiscalReceipt) {
    void run(receipt.id, async () => {
      const updated = await api.post<FiscalReceipt>(`/fiscal/receipts/${receipt.id}/retry`)
      if (updated.status === 'printed') setNotice(`Чек напечатан: ФД № ${updated.fdNumber}`)
      await load(true)
    })
  }

  // Копия печатается только по зарегистрированному чеку: это новый ФД на тот
  // же расчёт, покупатель может получить его вместо потерянного бумажного.
  function copy(receipt: FiscalReceipt) {
    void run(receipt.id, async () => {
      const copyReceipt = await api.post<FiscalReceipt>(`/fiscal/receipts/${receipt.id}/copy`)
      setNotice(
        copyReceipt.status === 'printed'
          ? `Копия напечатана: ФД № ${copyReceipt.fdNumber}`
          : 'Копия отправлена в очередь — проверьте статус через минуту',
      )
      await load(true)
    })
  }

  // Ручная обработка очереди: после обрыва связи чек мог остаться в статусе
  // «в очереди», и его нужно отправить повторно, не трогая продажу.
  function processQueue() {
    void run('queue', async () => {
      await api.post<FiscalReceipt[]>('/fiscal/queue/process', undefined, {
        query: { all: 1 },
      })
      setNotice('Очередь отправлена — статусы обновлены')
      await load(true)
    })
  }

  if (!manage) {
    return (
      <Card>
        <EmptyState
          icon="lock"
          title="Раздел доступен с правом «Управление ККТ»"
          description="ККТ подключает администратор или сотрудник с правом управления оборудованием."
        />
      </Card>
    )
  }

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <div className="section-title">Оборудование</div>
          <div className="hint-line">
            Фискальные регистраторы точек. Чек создаётся автоматически при проведении продажи; здесь —
            подключение, тест печати и повторы.
          </div>
        </div>
        <div className="toolbar">
          <Button icon="refresh" variant="ghost" size="sm" onClick={() => void load()}>
            Обновить
          </Button>
          <Button icon="plus" onClick={() => setEditing('new')}>
            Подключить ККТ
          </Button>
        </div>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}
      {notice && <div className="hint-line">{notice}</div>}

      {!settings.fiscalEnabled && (
        <Card>
          <div className="fiscal-alert" role="status">
            <Icon name="alert" size={18} />
            <div>
              <div className="cell-title">Фискализация выключена</div>
              <div className="hint-line">
                CRM работает как учётная система: при продаже, возврате и закрытии смены чеки не
                создаются, печать и повтор недоступны. Оборудование можно заводить и читать
                паспорт ККТ — это настройка. Включить режим: «Настройки» → «Режим работы» →
                «Печатать фискальные чеки».
              </div>
            </div>
          </div>
        </Card>
      )}

      {alerts.length > 0 && (
        <Card>
          <div className="section-head">
            <div>
              <div className="section-title">Требует внимания</div>
              <div className="hint-line">
                Проверки выполняются на сервере: срок ФН, ошибки печати и зависшая очередь.
              </div>
            </div>
            {receipts.some((receipt) => receipt.status === 'queued') && (
              <Button
                size="sm"
                variant="outline"
                icon="refresh"
                disabled={busyId === 'queue'}
                onClick={processQueue}
              >
                Обработать очередь
              </Button>
            )}
          </div>
          <div className="fiscal-alerts">
            {alerts.map((alert) => (
              <div
                key={`${alert.code}:${alert.deviceId}:${alert.receiptId ?? 'device'}`}
                className={cx('fiscal-alert', alert.severity === 'error' && 'fiscal-alert-error')}
              >
                <Badge tone={alert.severity === 'error' ? 'red' : 'amber'}>
                  {alert.severity === 'error' ? 'ошибка' : 'внимание'}
                </Badge>
                <div>
                  <div className="cell-title">{alert.title}</div>
                  <div className="hint-line">
                    {alert.pointName} · {alert.deviceName} · {alert.message}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {loading ? (
        <Loading />
      ) : devices.length === 0 ? (
        <Card>
          <EmptyState
            icon="print"
            title="ККТ не подключена"
            description="Продажи работают и без фискального регистратора. Подключите эмулятор, чтобы проверить чеки, а для работы по 54-ФЗ — веб-сервер АТОЛ на компьютере кассы."
            action={
              <Button icon="plus" onClick={() => setEditing('new')}>
                Подключить ККТ
              </Button>
            }
          />
        </Card>
      ) : (
        devices.map((device) => (
          <Card key={device.id}>
            <div className="section-head">
              <div>
                <div className="cell-title">
                  {device.name}{' '}
                  {device.active ? (
                    <Badge tone="green">включено</Badge>
                  ) : (
                    <Badge tone="red">отключено</Badge>
                  )}
                  {device.failedCount > 0 && <Badge tone="amber">ошибки: {device.failedCount}</Badge>}
                </div>
                <div className="hint-line">
                  {device.pointName} · {KIND_LABEL[device.kind]}
                  {device.model ? ` · ${device.model}` : ''}
                </div>
              </div>
              <div className="toolbar">
                {(device.kind === 'browser' || settings.fiscalEnabled) && (
                  <Button
                    variant="outline"
                    size="sm"
                    icon={device.kind === 'browser' ? 'refresh' : 'print'}
                    disabled={busyId === device.id}
                    onClick={() => testOrCheck(device)}
                  >
                    {device.kind === 'browser' ? 'Проверить связь' : 'Тест печати'}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  icon="edit"
                  disabled={busyId === device.id}
                  onClick={() => setEditing(device)}
                >
                  Изменить
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busyId === device.id}
                  onClick={() => toggle(device)}
                >
                  {device.active ? 'Отключить' : 'Включить'}
                </Button>
                <button
                  type="button"
                  className="icon-btn icon-btn-danger"
                  disabled={busyId === device.id}
                  onClick={() => remove(device)}
                  aria-label={`Удалить устройство ${device.name}`}
                  title="Удалить"
                >
                  <Icon name="trash" size={16} />
                </button>
              </div>
            </div>

            <div className="stat-grid">
              <div className="stat">
                <div className="stat-label">Чеков</div>
                <div className="stat-value">{device.receiptsCount}</div>
              </div>
              <div className={cx('stat', device.failedCount > 0 && 'stat-warn')}>
                <div className="stat-label">С ошибкой</div>
                <div className="stat-value">{device.failedCount}</div>
              </div>
              <div className="stat">
                <div className="stat-label">Последний чек</div>
                <div className="stat-hint">
                  {device.lastPrintedAt ? formatDateTime(device.lastPrintedAt) : 'ещё не печатали'}
                </div>
              </div>
            </div>

            <div className="hint-line">
              ФН: {device.fnNumber || 'не указан'}
              {device.fnEndDate ? ` · действует до ${formatDate(device.fnEndDate)}` : ''}
              {device.serial ? ` · серийный № ${device.serial}` : ''}
            </div>
          </Card>
        ))
      )}

      <Card>
        <div className="section-head">
          <div>
            <div className="section-title">Журнал чеков</div>
            <div className="hint-line">
              Последние {receipts.length} {plural(receipts.length, 'чек', 'чека', 'чеков')} по всем
              точкам. Ошибку печати можно повторить, уже напечатанный чек не дублируется.
            </div>
          </div>
        </div>

        {receipts.length === 0 ? (
          <EmptyState
            icon="receipt"
            title="Чеков пока нет"
            description="Они появятся после первой продажи или тестовой печати."
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Когда</th>
                  <th>Документ</th>
                  <th>Устройство</th>
                  <th>Тип</th>
                  <th className="num">Сумма</th>
                  <th>Статус</th>
                  <th className="actions" />
                </tr>
              </thead>
              <tbody>
                {receipts.map((receipt) => (
                  <tr key={receipt.id}>
                    <td className="muted">{formatDateTime(receipt.createdAt)}</td>
                    <td>
                      {receipt.status === 'printed' ? (
                        <>
                          <div>ФД № {receipt.fdNumber}</div>
                          <div className="muted">ФПД {receipt.fiscalSign}</div>
                        </>
                      ) : (
                        <span className="muted">не зарегистрирован</span>
                      )}
                    </td>
                    <td>
                      <div>{receipt.deviceName}</div>
                      <div className="muted">{KIND_LABEL[receipt.deviceKind]}</div>
                    </td>
                    <td>{TYPE_LABEL[receipt.type]}</td>
                    <td className="num">{money(receipt.total)}</td>
                    <td>
                      <Badge tone={STATUS_TONE[receipt.status]}>{STATUS_LABEL[receipt.status]}</Badge>
                      {receipt.status === 'failed' && receipt.error && (
                        <div className="field-error">{receipt.error}</div>
                      )}
                    </td>
                    <td className="actions">
                      {!settings.fiscalEnabled ? (
                        <span className="muted">—</span>
                      ) : (
                        <>
                          {receipt.deviceKind === 'browser' &&
                          (receipt.status === 'queued' || receipt.status === 'failed') ? (
                            <Button
                              size="sm"
                              variant="outline"
                              icon="print"
                              disabled={busyId === receipt.id}
                              onClick={() => setPrintReceiptId(receipt.id)}
                            >
                              Напечатать
                            </Button>
                          ) : receipt.status !== 'printed' ? (
                            <Button
                              size="sm"
                              variant="outline"
                              icon="repeat"
                              disabled={busyId === receipt.id}
                              onClick={() => retry(receipt)}
                            >
                              Повторить
                            </Button>
                          ) : null}
                          {receipt.status === 'printed' && receipt.type !== 'test' && (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon="print"
                              disabled={busyId === receipt.id}
                              onClick={() => copy(receipt)}
                              title="Напечатать копию по зарегистрированному чеку"
                            >
                              Копия
                            </Button>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {editing && (
        <DeviceForm
          device={editing === 'new' ? null : editing}
          points={points.filter((point) => point.active)}
          defaultPointId={currentPoint?.id ?? ''}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setDevices((prev) =>
              prev.some((item) => item.id === saved.id)
                ? prev.map((item) => (item.id === saved.id ? saved : item))
                : [...prev, saved],
            )
            setEditing(null)
          }}
        />
      )}

      {printReceiptId && (
        <FiscalPrintDialog
          receiptId={printReceiptId}
          onClose={() => setPrintReceiptId(null)}
          onUpdated={() => void load(true)}
        />
      )}
    </div>
  )
}


// Форма подключения и правки ККТ. Для браузерного режима здесь же задаются
// адрес веб-сервера АТОЛ и реквизиты чека: СНО, НДС и признак предмета
// расчёта. Без них ККТ не примет чек.
function DeviceForm({
  device,
  points,
  defaultPointId,
  onClose,
  onSaved,
}: {
  device: FiscalDevice | null
  points: Point[]
  defaultPointId: string
  onClose: () => void
  onSaved: (device: FiscalDevice) => void
}) {
  const [pointId, setPointId] = useState(device?.pointId ?? defaultPointId ?? points[0]?.id ?? '')
  const [kind, setKind] = useState<FiscalDeviceKind>(device?.kind ?? 'emulator')
  const [print, setPrint] = useState<FiscalPrintSettings>(
    device?.printSettings ?? defaultAtolSettings(),
  )
  const [name, setName] = useState(device?.name ?? '')
  const [model, setModel] = useState(device?.model ?? '')
  const [serial, setSerial] = useState(device?.serial ?? '')
  const [fnNumber, setFnNumber] = useState(device?.fnNumber ?? '')
  const [fnEndDate, setFnEndDate] = useState(device?.fnEndDate ?? '')
  const [active, setActive] = useState(device?.active ?? true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [check, setCheck] = useState('')
  const [checkError, setCheckError] = useState('')
  const [checkBusy, setCheckBusy] = useState(false)
  // Паспорт ККТ: модель, ФН, срок ФН, СНО и статус смены. Читается отдельно
  // от проверки связи — перед подключением устройства, чтобы сверить СНО с
  // настройками CRM и заполнить карточку.
  const [info, setInfo] = useState<AtolDeviceInfo | null>(null)
  const [infoBusy, setInfoBusy] = useState(false)

  function patchPrint(values: Partial<FiscalPrintSettings>) {
    setPrint((current) => ({ ...current, ...values }))
    setCheck('')
    setCheckError('')
  }

  async function testConnection() {
    if (checkBusy) return
    setCheckBusy(true)
    setCheck('')
    setCheckError('')
    try {
      const result = await checkAtolConnection(print)
      setCheck(atolCheckText(result))
    } catch (caught) {
      setCheckError(await describeAtolFailure(print.url, caught))
    } finally {
      setCheckBusy(false)
    }
  }

  // Чтение паспорта ККТ: только запросы статуса, печати нет. Данные
  // подставляются в карточку по кнопке — так администратор видит, что именно
  // попадёт в сохранённые настройки.
  async function readDevice() {
    if (infoBusy) return
    setInfoBusy(true)
    setInfo(null)
    setCheck('')
    setCheckError('')
    try {
      setInfo(await readAtolDeviceInfo(print))
    } catch (caught) {
      setCheckError(await describeAtolFailure(print.url, caught))
    } finally {
      setInfoBusy(false)
    }
  }

  function applyInfo() {
    if (!info) return
    if (info.device) setModel(info.device)
    if (info.serial) setSerial(info.serial)
    if (info.fnNumber) setFnNumber(info.fnNumber)
    if (info.fnEndDate) setFnEndDate(info.fnEndDate)
    if (info.taxationType) patchPrint({ taxationType: info.taxationType })
    setInfo(null)
    setCheck('Реквизиты перенесены из ККТ — проверьте и сохраните карточку')
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    const payload = {
      name: name.trim(),
      model: model.trim(),
      serial: serial.trim(),
      fnNumber: fnNumber.trim(),
      fnEndDate,
      active,
      ...(kind === 'browser' ? { settings: print } : {}),
    }
    try {
      const saved = device
        ? await api.patch<FiscalDevice>(`/fiscal/devices/${device.id}`, payload)
        : await api.post<FiscalDevice>('/fiscal/devices', {
            ...payload,
            pointId,
            kind,
          })
      onSaved(saved)
    } catch (caught) {
      setError(errorText(caught))
      setBusy(false)
    }
  }

  return (
    <Modal title={device ? 'Настройки ККТ' : 'Подключение ККТ'} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="form-grid">
          <Field
            label="Торговая точка"
            hint={device ? 'Точку устройства изменить нельзя — чеки уже связаны с ней' : undefined}
          >
            <Select
              value={pointId}
              onChange={setPointId}
              disabled={Boolean(device)}
              options={points.map((point) => ({ value: point.id, label: point.name }))}
              ariaLabel="Торговая точка"
            />
          </Field>
          <Field
            label="Способ печати"
            hint={
              device
                ? 'Способ печати задаётся при подключении устройства'
                : 'Веб-сервер АТОЛ печатает из браузера кассира на этом компьютере'
            }
          >
            <Select
              value={kind}
              onChange={(value) => setKind(value as FiscalDeviceKind)}
              disabled={Boolean(device)}
              options={[
                { value: 'emulator', label: KIND_LABEL.emulator },
                { value: 'browser', label: KIND_LABEL.browser },
                { value: 'cloud', label: KIND_LABEL.cloud, disabled: true },
                { value: 'agent', label: KIND_LABEL.agent, disabled: true },
              ]}
              ariaLabel="Способ печати"
            />
          </Field>
          <Field label="Название" hint="Как устройство подписано в журнале чеков">
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Касса на входе"
              autoFocus
              autoComplete="off"
            />
          </Field>
          <Field label="Модель" hint="Необязательно">
            <Input
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder="АТОЛ 30Ф"
              autoComplete="off"
            />
          </Field>
          <Field label="Серийный номер" hint="Необязательно">
            <Input
              value={serial}
              onChange={(event) => setSerial(event.target.value)}
              autoComplete="off"
            />
          </Field>
          <Field label="Номер фискального накопителя" hint="Необязательно">
            <Input
              value={fnNumber}
              onChange={(event) => setFnNumber(event.target.value)}
              inputMode="numeric"
              autoComplete="off"
            />
          </Field>
          <Field label="Срок действия ФН" hint="Дата, до которой действует накопитель">
            <Input type="date" value={fnEndDate} onChange={(event) => setFnEndDate(event.target.value)} />
          </Field>
          <Field
            label="Состояние"
            hint="Отключённая ККТ не печатает: продажа пройдёт, а чек сохранится с ошибкой"
          >
            <label className="checkbox">
              <input
                type="checkbox"
                checked={active}
                onChange={(event) => setActive(event.target.checked)}
              />
              <span className="checkbox-text">
                <span className="checkbox-title">Устройство включено</span>
              </span>
            </label>
          </Field>
        </div>

        {kind === 'browser' && (
          <div className="device-print-settings">
            <div className="pos-card-title">Веб-сервер АТОЛ</div>
            <div className="hint-line">
              Драйвер ДТО 10 и веб-сервер запускаются на компьютере кассы. Адрес указывайте без
              <code> /api/v2</code> — CRM сама определяет, старый это WEB-сервер или новый с
              префиксом <code>/api/v2</code>. Печать работает в браузере, открытом на этом же
              компьютере. Если смена на ККТ закрыта, CRM откроет её автоматически перед первым
              чеком.
            </div>
            <div className="form-grid">
              <Field
                label="Адрес веб-сервера"
                hint="Порт 16732 без /api/v2 и без слэша в конце"
              >
                <Input
                  value={print.url}
                  onChange={(event) => patchPrint({ url: event.target.value })}
                  placeholder="http://127.0.0.1:16732"
                  autoComplete="off"
                />
              </Field>
              <Field
                label="Устройство в веб-сервере"
                hint="Пусто — устройство по умолчанию. Старый WEB-сервер выбирает ККТ в своих настройках, id учитывается в API /api/v2"
              >
                <Input
                  value={print.deviceId}
                  onChange={(event) => patchPrint({ deviceId: event.target.value })}
                  placeholder="по умолчанию"
                  autoComplete="off"
                />
              </Field>
              <Field
                label="Кассир в чеке"
                hint="Пусто — подставляется автор продажи. Можно указать «Фамилия И.О.»"
              >
                <Input
                  value={print.cashier}
                  onChange={(event) => patchPrint({ cashier: event.target.value })}
                  placeholder="Иванов И.И."
                  autoComplete="off"
                />
              </Field>
              <Field
                label="Система налогообложения"
                hint="Должна совпадать с СНО, указанной при регистрации ККТ: значение печатается в чеке и хранится в фискальном накопителе"
              >
                <Select
                  value={print.taxationType}
                  onChange={(value) => patchPrint({ taxationType: value as FiscalTaxationType })}
                  options={[
                    { value: 'usnIncome', label: 'УСН доходы' },
                    { value: 'usnIncomeOutcome', label: 'УСН доходы минус расходы' },
                    { value: 'osn', label: 'ОСН' },
                    { value: 'esn', label: 'ЕСХН' },
                    { value: 'patent', label: 'Патент' },
                  ]}
                  ariaLabel="Система налогообложения"
                />
              </Field>
              <Field
                label="НДС в чеке"
                hint="Ставка по умолчанию для всех позиций. На патенте и УСН обычно «Без НДС» — ставка должна соответствовать режиму, иначе ККТ отклонит чек"
              >
                <Select
                  value={print.vatType}
                  onChange={(value) => patchPrint({ vatType: value as FiscalVatType })}
                  options={[
                    { value: 'none', label: 'Без НДС' },
                    { value: 'vat0', label: 'НДС 0%' },
                    { value: 'vat5', label: 'НДС 5%' },
                    { value: 'vat7', label: 'НДС 7%' },
                    { value: 'vat10', label: 'НДС 10%' },
                    { value: 'vat20', label: 'НДС 20%' },
                    { value: 'vat105', label: 'НДС 5/105' },
                    { value: 'vat107', label: 'НДС 7/107' },
                    { value: 'vat110', label: 'НДС 10/110' },
                    { value: 'vat120', label: 'НДС 20/120' },
                  ]}
                  ariaLabel="НДС"
                />
              </Field>
              <Field
                label="Предмет расчёта"
                hint="Товар для обычной продажи; услуга или работа — для услуг и работ"
              >
                <Select
                  value={print.paymentObject}
                  onChange={(value) =>
                    patchPrint({ paymentObject: value as FiscalPaymentObject })
                  }
                  options={[
                    { value: 'commodity', label: 'Товар' },
                    { value: 'service', label: 'Услуга' },
                    { value: 'work', label: 'Работа' },
                  ]}
                  ariaLabel="Предмет расчёта"
                />
              </Field>
            </div>
            <div className="form-actions">
              <Button
                type="button"
                variant="outline"
                icon="refresh"
                onClick={() => void testConnection()}
                disabled={checkBusy}
              >
                {checkBusy ? 'Проверяем…' : 'Проверить связь'}
              </Button>
              <Button
                type="button"
                variant="outline"
                icon="download"
                onClick={() => void readDevice()}
                disabled={infoBusy}
              >
                {infoBusy ? 'Читаем…' : 'Прочитать из ККТ'}
              </Button>
            </div>
            {check && <div className="notice-note">{check}</div>}
            {checkError && <ErrorNote>{checkError}</ErrorNote>}
            {info && (
              <div className="notice-note" style={{ display: 'grid', gap: 6 }}>
                <div>
                  <strong>{info.device || 'ККТ'}</strong>
                  {info.serial ? `, зав. № ${info.serial}` : ''}
                </div>
                <div>
                  ФН: {info.fnNumber || 'не сообщён'}
                  {info.fnEndDate ? `, действует до ${formatDate(info.fnEndDate)}` : ''}
                </div>
                <div>
                  СНО в ККТ: {taxationLabel(info.taxationType)}
                  {info.taxationType
                    ? info.taxationType === print.taxationType
                      ? ' — совпадает с настройкой CRM'
                      : ` — в CRM выбрано «${taxationLabel(print.taxationType)}»`
                    : ''}
                </div>
                <div>
                  Смена ККТ: {info.shiftNumber ? `№ ${info.shiftNumber}, ` : ''}
                  {info.shiftOpened ? 'открыта' : 'закрыта'}
                  {info.documentsCount !== null ? `, документов: ${info.documentsCount}` : ''}
                </div>
                <div className="hint-line">
                  Итоги смены WEB-сервер в JSON не отдаёт: суммы Z-отчёта сверяйте по
                  бумаге или в личном кабинете ОФД.
                </div>
                {info.taxationType && info.taxationType !== print.taxationType && (
                  <ErrorNote>
                    СНО в ККТ не совпадает с настройкой CRM. С чужой СНО чеки уйдут в
                    ОФД с неверным режимом — исправьте настройку до первой продажи.
                  </ErrorNote>
                )}
                {info.fnEndDate && info.fnEndDate < new Date().toISOString().slice(0, 10) && (
                  <ErrorNote>
                    Срок действия ФН истёк — ККТ печатать не сможет, нужна замена
                    накопителя.
                  </ErrorNote>
                )}
                <div className="form-actions">
                  <Button type="button" variant="outline" icon="save" onClick={applyInfo}>
                    Заполнить карточку
                  </Button>
                </div>
                <details>
                  <summary>Ответ ККТ</summary>
                  <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, marginTop: 8 }}>
                    {info.raw}
                  </pre>
                </details>
              </div>
            )}
          </div>
        )}

        {error && (
          <div style={{ marginTop: 12 }}>
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}

        <div className="hint-line" style={{ marginTop: 12 }}>
          {kind === 'browser'
            ? 'Чек печатается на реальной ККТ через веб-сервер АТОЛ. Если веб-сервер не запущен или открыт на другом компьютере, чек останется в очереди — его можно напечатать позже из карточки заказа.'
            : 'Эмулятор формирует фискальные документы только в базе — в ОФД и налоговую данные не передаются. Для реальных расчётов по 54-ФЗ выберите веб-сервер АТОЛ.'}
        </div>

        <div className="form-actions">
          <Button type="button" variant="ghost" onClick={onClose}>
            Отмена
          </Button>
          <Button type="submit" icon="save" disabled={busy || !name.trim() || !pointId}>
            {device ? 'Сохранить' : 'Подключить'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

