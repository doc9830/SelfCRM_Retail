import { useEffect, useMemo, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { money, qty as fmtQty } from '../../shared/format.js'
import type { StockDocumentDetail, StockRow } from '../../shared/types.js'
import { Icon } from './Icons'
import { Button, ErrorNote, Field, Input, Modal, Select, Textarea } from './ui'

// Создание перемещения. Откуда и куда выбираются из доступных пользователю
// точек — перемещать можно с любого склада на любой, даже при открытой смене.
// Документ создаётся черновиком: остатки изменятся только после того, как
// получатель подтвердит приём.

interface Line {
  key: string
  productId: string
  qty: string
}

let lineSeq = 0

function newLine(): Line {
  lineSeq += 1
  return { key: `transfer-line-${lineSeq}`, productId: '', qty: '1' }
}

export function TransferForm({
  initialFromPointId,
  onClose,
  onCreated,
}: {
  initialFromPointId?: string
  onClose: () => void
  onCreated: (document: StockDocumentDetail) => void
}) {
  const { points, currentPoint } = useApp()
  const [fromPointId, setFromPointId] = useState(
    initialFromPointId ?? currentPoint?.id ?? points[0]?.id ?? '',
  )
  const [toPointId, setToPointId] = useState('')
  const [rows, setRows] = useState<StockRow[]>([])
  const [lines, setLines] = useState<Line[]>([newLine()])
  const [comment, setComment] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!fromPointId) {
      setRows([])
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError('')
    api
      .get<{ rows: StockRow[] }>('/transfers/stock', { query: { pointId: fromPointId } })
      .then((data) => {
        if (!alive) return
        setRows(data.rows)
        // Товар со склада-источника мог закончиться: строки со старым
        // выбором сбрасываем, чтобы нельзя было отправить чужой остаток.
        setLines([newLine()])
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
  }, [fromPointId])

  // На получателя нельзя выбрать ту же точку и архивированные точки.
  const destinationOptions = points.filter((point) => point.id !== fromPointId)
  const byId = useMemo(() => new Map(rows.map((row) => [row.productId, row])), [rows])

  function patchLine(key: string, patch: Partial<Line>) {
    setLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)))
  }

  function removeLine(key: string) {
    setLines((prev) => (prev.length > 1 ? prev.filter((line) => line.key !== key) : prev))
  }

  const total = lines.reduce((sum, line) => {
    const row = byId.get(line.productId)
    const value = Number(line.qty)
    if (!row || !Number.isFinite(value)) return sum
    return sum + value * row.price
  }, 0)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    if (!fromPointId) {
      setError('Выберите склад, откуда перемещается товар')
      return
    }
    if (!toPointId) {
      setError('Выберите склад, куда перемещается товар')
      return
    }
    const items = lines
      .filter((line) => line.productId)
      .map((line) => ({ productId: line.productId, qty: Number(line.qty) }))
    if (items.length === 0) {
      setError('Добавьте хотя бы один товар')
      return
    }
    const invalid = items.find((item) => !Number.isInteger(item.qty) || item.qty <= 0)
    if (invalid) {
      setError('Количество должно быть целым и больше нуля')
      return
    }
    setBusy(true)
    try {
      const created = await api.post<StockDocumentDetail>('/transfers', {
        fromPointId,
        toPointId,
        comment,
        items,
      })
      onCreated(created)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="Новое перемещение" onClose={onClose} wide>
      <form onSubmit={submit}>
        <div className="form-grid">
          <Field label="Откуда">
            <Select
              value={fromPointId}
              onChange={(value) => {
                setFromPointId(value)
                if (value === toPointId) setToPointId('')
              }}
              options={points.map((point) => ({
                value: point.id,
                label: point.name,
                hint: point.address || undefined,
              }))}
              placeholder="Выберите склад"
              ariaLabel="Откуда"
            />
          </Field>
          <Field
            label="Куда"
            hint={
              destinationOptions.length === 0
                ? 'Нужна ещё одна доступная точка — перемещать некуда'
                : undefined
            }
          >
            <Select
              value={toPointId}
              onChange={setToPointId}
              options={destinationOptions.map((point) => ({
                value: point.id,
                label: point.name,
                hint: point.address || undefined,
              }))}
              placeholder="Выберите склад"
              ariaLabel="Куда"
            />
          </Field>
        </div>

        <div className="transfer-hint">
          <Icon name="history" size={18} />
          <span>
            Перемещение можно создать в любое время, даже при открытой смене. После
            отправки товар будет числиться «в пути», а остатки изменятся только после
            подтверждения приёмки на складе-получателе.
          </span>
        </div>

        <div className="section" style={{ marginTop: 14 }}>
          <div className="section-head">
            <div className="section-title" style={{ fontSize: 14 }}>
              Позиции
            </div>
            <div className="toolbar">
              <Button
                type="button"
                variant="outline"
                size="sm"
                icon="plus"
                onClick={() => setLines((prev) => [...prev, newLine()])}
              >
                Добавить строку
              </Button>
            </div>
          </div>

          {loading ? (
            <div className="hint-line">Загружаем остатки склада…</div>
          ) : rows.length === 0 ? (
            <div className="hint-line">
              На складе-отправителе нет товаров. Сначала оформите приход.
            </div>
          ) : (
            <div className="lines">
              {lines.map((line) => {
                const row = byId.get(line.productId)
                const value = Number(line.qty)
                const sum = row && Number.isFinite(value) ? value * row.price : 0
                return (
                  <div className="line-row" key={line.key}>
                    <Select
                      value={line.productId}
                      onChange={(value) => patchLine(line.key, { productId: value })}
                      options={rows
                        .filter((item) => item.available > 0 || item.productId === line.productId)
                        .filter(
                          (item) =>
                            item.productId === line.productId ||
                            !lines.some((other) => other.productId === item.productId),
                        )
                        .map((item) => ({
                          value: item.productId,
                          label: item.name,
                          hint: `${fmtQty(item.available)} ${item.unit} доступно`,
                        }))}
                      placeholder="Выберите товар"
                      searchable
                      ariaLabel="Товар"
                    />
                    <Input
                      type="number"
                      min={1}
                      step={1}
                      value={line.qty}
                      onChange={(event) => patchLine(line.key, { qty: event.target.value })}
                      aria-label="Количество"
                      title={
                        row
                          ? `Доступно к перемещению: ${fmtQty(row.available)} ${row.unit}`
                          : undefined
                      }
                    />
                    <div className="line-sum">{row ? money(sum) : '—'}</div>
                    <button
                      type="button"
                      className="icon-btn icon-btn-danger"
                      onClick={() => removeLine(line.key)}
                      aria-label="Убрать строку"
                      disabled={lines.length === 1}
                    >
                      <Icon name="trash" size={16} />
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <Field label="Комментарий">
          <Textarea
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            rows={2}
            placeholder="Например: пополнение витрины к выходным"
          />
        </Field>

        <div className="line-total">
          <span>Сумма по цене продажи</span>
          <b>{money(total)}</b>
        </div>

        {error && (
          <div style={{ marginTop: 12 }}>
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}

        <div className="form-actions">
          <Button type="button" variant="ghost" onClick={onClose}>
            Отмена
          </Button>
          <Button type="submit" icon="check" disabled={busy || loading}>
            {busy ? 'Создаём…' : 'Создать перемещение'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
