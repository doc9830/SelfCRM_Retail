import { useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDateTime, money, plural } from '../../shared/format.js'
import type { StockDocument, TransferStatus } from '../../shared/types.js'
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
} from '../components/ui'
import { SectionTabs, type SectionTabItem } from '../components/SectionTabs'
import { Pagination } from '../components/Pagination'
import { TransferForm } from '../components/TransferForm'
import { Icon } from '../components/Icons'
import { routeHref } from '../router'
import { usePagedList, useDebouncedValue } from '../usePagedList'

// Перемещения: черновики, товар в пути и история приёмки. Остатки меняются
// только после подтверждения, поэтому один и тот же товар не может уехать
// дважды. Работает и при открытой смене — товар возят в рабочее время.

type StatusFilter = 'all' | 'pending' | TransferStatus

const STATUS_FILTERS: Array<{ id: StatusFilter; label: string }> = [
  { id: 'all', label: 'Все' },
  { id: 'pending', label: 'Ждут приёмки' },
  { id: 'draft', label: 'Черновики' },
  { id: 'in_transit', label: 'В пути' },
  { id: 'done', label: 'Принятые' },
  { id: 'cancelled', label: 'Отменённые' },
]

const STATUS_LABEL: Record<TransferStatus, string> = {
  draft: 'Черновик',
  in_transit: 'В пути',
  done: 'Принято',
  cancelled: 'Отменено',
}

const STATUS_TONE: Record<TransferStatus, 'neutral' | 'blue' | 'green' | 'red' | 'amber'> = {
  draft: 'amber',
  in_transit: 'blue',
  done: 'green',
  cancelled: 'neutral',
}

type ActionKind = 'ship' | 'confirm' | 'cancel'

const ACTION_TITLE: Record<ActionKind, string> = {
  ship: 'Отправить перемещение',
  confirm: 'Подтвердить приёмку',
  cancel: 'Отменить перемещение',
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

const PAGE_SIZE = 25

export function Transfers() {
  const { can, points, currentPoint } = useApp()
  const [from, setFrom] = useState(firstDayOfMonthKey)
  const [to, setTo] = useState(todayKey)
  const [status, setStatus] = useState<StatusFilter>('all')
  const [allPoints, setAllPoints] = useState(false)
  const [query, setQuery] = useState('')
  const debouncedQuery = useDebouncedValue(query, 250)
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)
  const [pendingAction, setPendingAction] = useState<{
    kind: ActionKind
    document: StockDocument
  } | null>(null)

  const list = usePagedList<StockDocument>({
    path: '/transfers',
    params: {
      from,
      to,
      status: status === 'all' ? undefined : status,
      all: allPoints ? 1 : undefined,
      query: debouncedQuery.trim() || undefined,
    },
    pageSize: PAGE_SIZE,
    reloadKey: currentPoint?.id,
  })

  async function runAction() {
    if (!pendingAction) return
    setBusy(true)
    setActionError('')
    try {
      await api.post(`/transfers/${pendingAction.document.id}/${pendingAction.kind}`, {})
      const verb =
        pendingAction.kind === 'ship'
          ? 'отправлено'
          : pendingAction.kind === 'confirm'
            ? 'подтверждено'
            : 'отменено'
      setNotice(
        `Перемещение ${pendingAction.document.number} ${verb}. ` +
          (pendingAction.kind === 'confirm'
            ? 'Остатки на обоих складах обновлены.'
            : pendingAction.kind === 'ship'
              ? 'Товар числится «в пути» до подтверждения приёмки.'
              : 'Остатки не изменились.'),
      )
      setPendingAction(null)
      list.reload()
    } catch (caught) {
      setActionError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  const canCreate = can('transferCreate') && points.length > 1

  // Перемещения — вкладка склада; если каталог недоступен, вкладка одна и
  // остаётся обычным заголовком.
  const tabs: SectionTabItem[] = [
    ...(can('catalogView') || can('stockView')
      ? [{ name: 'products' as const, label: 'Каталог и склад' }]
      : []),
    { name: 'transfers', label: 'Перемещения' },
  ]

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <SectionTabs items={tabs} active="transfers" label="Каталог и склад" />
          <div className="hint-line">
            {currentPoint ? currentPoint.name : 'Точка не выбрана'}
            {allPoints ? ' и все доступные точки' : ''} · {from} — {to} · {list.total}{' '}
            {plural(list.total, 'перемещение', 'перемещения', 'перемещений')}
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
              title="Показать перемещения всех доступных точек"
            >
              Все точки
            </Button>
          )}
          <Button
            icon="plus"
            onClick={() => {
              setNotice('')
              setCreating(true)
            }}
            disabled={!canCreate}
            title={points.length <= 1 ? 'Для перемещения нужны две доступные точки' : undefined}
          >
            Новое перемещение
          </Button>
        </div>
      </div>

      <div className="toolbar journal-filters">
        {STATUS_FILTERS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={item.id === status ? 'chip chip-active' : 'chip'}
            onClick={() => setStatus(item.id)}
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
              placeholder="Номер, комментарий, точка или автор"
            />
          </Field>
        </div>
      </div>

      {notice && (
        <div className="transfer-hint">
          <Icon name="check" size={18} />
          <span>{notice}</span>
        </div>
      )}
      {list.error && <ErrorNote>{list.error}</ErrorNote>}

      {list.loading ? (
        <Loading />
      ) : list.items.length === 0 ? (
        <Card>
          <EmptyState
            icon="repeat"
            title="Перемещений нет"
            description="Создайте перемещение: оно появится в списке, после отправки товар будет «в пути», а остатки изменятся после подтверждения приёмки."
            action={
              canCreate ? (
                <Button icon="plus" onClick={() => setCreating(true)}>
                  Новое перемещение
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
                <th>Дата</th>
                <th>Номер</th>
                <th>Маршрут</th>
                <th className="num">Позиции</th>
                <th className="num">Сумма</th>
                <th>Статус</th>
                <th>Автор</th>
                <th>Подтвердил</th>
                <th className="actions">Действия</th>
              </tr>
            </thead>
            <tbody>
              {list.items.map((document) => (
                <tr key={document.id}>
                  <td className="muted nowrap">{formatDateTime(document.date)}</td>
                  <td>
                    <b>№ {document.number}</b>
                    {document.comment && <div className="cell-sub">{document.comment}</div>}
                  </td>
                  <td>
                    <div className="transfer-route">
                      <span>{document.fromPointName || '—'}</span>
                      <Icon name="repeat" size={14} />
                      <span>{document.toPointName || '—'}</span>
                    </div>
                  </td>
                  <td className="num">{document.itemsCount}</td>
                  <td className="num">{money(document.total)}</td>
                  <td>
                    <Badge tone={STATUS_TONE[document.transferStatus]}>
                      {STATUS_LABEL[document.transferStatus]}
                    </Badge>
                    <div className="cell-sub">
                      {document.transferStatus === 'in_transit' && document.shippedAt
                        ? `отправлено ${formatDateTime(document.shippedAt)}`
                        : document.transferStatus === 'done' && document.confirmedAt
                          ? `принято ${formatDateTime(document.confirmedAt)}`
                          : document.transferStatus === 'cancelled' && document.cancelledAt
                            ? `отменено ${formatDateTime(document.cancelledAt)}`
                            : 'ждёт отправки'}
                    </div>
                  </td>
                  <td className="muted">{document.authorName}</td>
                  <td className="muted">{document.confirmedByName || '—'}</td>
                  <td className="actions">
                    {document.transferStatus === 'draft' && (
                      <Button
                        size="sm"
                        icon="repeat"
                        variant="secondary"
                        onClick={() => setPendingAction({ kind: 'ship', document })}
                      >
                        Переместить
                      </Button>
                    )}
                    {document.transferStatus === 'in_transit' && (
                      <Button
                        size="sm"
                        icon="check"
                        onClick={() => setPendingAction({ kind: 'confirm', document })}
                      >
                        Подтвердить
                      </Button>
                    )}
                    {(document.transferStatus === 'draft' ||
                      document.transferStatus === 'in_transit') && (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="close"
                        onClick={() => setPendingAction({ kind: 'cancel', document })}
                        title="Отменить перемещение"
                      >
                        Отменить
                      </Button>
                    )}
                    <a
                      className="btn btn-outline btn-sm"
                      href={routeHref({ name: 'print', id: document.id })}
                      title="Печать документа"
                    >
                      <Icon name="doc" size={16} />
                      Документ
                    </a>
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

      {creating && (
        <TransferForm
          initialFromPointId={currentPoint?.id}
          onClose={() => setCreating(false)}
          onCreated={(document) => {
            setCreating(false)
            setNotice(
              `Перемещение ${document.number} создано и ждёт отправки. Нажмите «Переместить», когда товар поедет.`,
            )
            list.reload()
          }}
        />
      )}

      {pendingAction && (
        <Modal
          title={ACTION_TITLE[pendingAction.kind]}
          onClose={() => {
            setPendingAction(null)
            setActionError('')
          }}
        >
          <div className="hint-line" style={{ marginBottom: 10 }}>
            Перемещение № {pendingAction.document.number}:{' '}
            {pendingAction.document.fromPointName} → {pendingAction.document.toPointName},{' '}
            {pendingAction.document.itemsCount}{' '}
            {plural(pendingAction.document.itemsCount, 'позиция', 'позиции', 'позиций')} на{' '}
            {money(pendingAction.document.total)}.
          </div>
          <div className="hint-line" style={{ marginBottom: 10 }}>
            {pendingAction.kind === 'ship'
              ? 'Товар станет «в пути»: остатки пока не изменятся, но количество будет закреплено за перемещением.'
              : pendingAction.kind === 'confirm'
                ? 'Получатель принимает товар: остатки уменьшатся у отправителя и увеличатся у получателя. Действие нельзя отменить.'
                : 'Документ закроется без движения товара. Отменить принятое перемещение нельзя.'}
          </div>
          {actionError && <ErrorNote>{actionError}</ErrorNote>}
          <div className="form-actions">
            <Button
              variant="ghost"
              onClick={() => {
                setPendingAction(null)
                setActionError('')
              }}
            >
              Закрыть
            </Button>
            <Button
              icon={pendingAction.kind === 'cancel' ? 'close' : 'check'}
              variant={pendingAction.kind === 'cancel' ? 'danger' : 'primary'}
              onClick={() => void runAction()}
              disabled={busy}
            >
              {busy
                ? 'Сохраняем…'
                : pendingAction.kind === 'ship'
                  ? 'Отправить'
                  : pendingAction.kind === 'confirm'
                    ? 'Подтвердить приёмку'
                    : 'Отменить перемещение'}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  )
}
