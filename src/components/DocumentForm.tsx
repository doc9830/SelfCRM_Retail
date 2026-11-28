import { useEffect, useMemo, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { money, qty as fmtQty } from '../../shared/format.js'
import { DOCUMENT_TYPE_LABEL, MANUAL_DOCUMENT_TYPES } from '../../shared/documents.js'
import type {
  DocumentType,
  PermissionKey,
  Product,
  StockDocumentDetail,
  StockRow,
} from '../../shared/types.js'
import { Icon } from './Icons'
import { Button, ErrorNote, Field, Input, Modal, Select, Textarea } from './ui'

// Создание складского документа. Один компонент на приход, списание,
// перемещение и корректировку: у них общий набор полей и одна форма ответа,
// различаются только подписи и правило количества.
//
// Товары берём из остатков склада (/stock), а не из справочника: там сразу
// виден остаток для проверки, а услуги в документы всё равно не попадают.

const TYPE_PERMISSION: Record<DocumentType, PermissionKey> = {
  receipt: 'stockReceive',
  writeoff: 'stockWriteOff',
  transfer: 'transferCreate',
  adjustment: 'stockAdjust',
  // Продажей занимается касса, а не форма документа: сюда тип не попадает.
  sale: 'salesCreate',
  return: 'salesCreate',
  shift: 'salesCreate',
}

const QTY_LABEL: Record<DocumentType, string> = {
  receipt: 'Кол-во',
  writeoff: 'Кол-во',
  transfer: 'Кол-во',
  adjustment: 'Факт. остаток',
  sale: 'Кол-во',
  return: 'Кол-во',
  shift: 'Кол-во',
}

interface Line {
  key: string
  productId: string
  qty: string
}

let lineSeq = 0

function newLine(): Line {
  lineSeq += 1
  return { key: `line-${lineSeq}`, productId: '', qty: '1' }
}

export function DocumentForm({
  initialType,
  onClose,
  onCreated,
}: {
  initialType: DocumentType
  onClose: () => void
  onCreated: (document: StockDocumentDetail) => void
}) {
  const { can, points, currentPoint, openShiftPointId } = useApp()
  const availableTypes = MANUAL_DOCUMENT_TYPES.filter((type) => can(TYPE_PERMISSION[type]))
  const [type, setType] = useState<DocumentType>(
    availableTypes.includes(initialType) ? initialType : (availableTypes[0] ?? initialType),
  )
  const [rows, setRows] = useState<StockRow[]>([])
  const [lines, setLines] = useState<Line[]>([newLine()])
  const [toPointId, setToPointId] = useState('')
  const [comment, setComment] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [newProductOpen, setNewProductOpen] = useState(false)

  useEffect(() => {
    let alive = true
    setLoading(true)
    api
      .get<{ rows: StockRow[] }>('/stock')
      .then((data) => {
        if (alive) setRows(data.rows)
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
  }, [])

  const otherPoints = points.filter((point) => point.id !== currentPoint?.id)
  const byId = useMemo(() => new Map(rows.map((row) => [row.productId, row])), [rows])
  const shiftPoint = points.find((point) => point.id === openShiftPointId)
  const wrongPoint = Boolean(openShiftPointId && currentPoint?.id !== openShiftPointId)
  const wrongDestination = Boolean(
    type === 'transfer' && openShiftPointId && toPointId && toPointId !== openShiftPointId,
  )
  const shiftBlocked = !openShiftPointId || wrongPoint || wrongDestination

  function patchLine(key: string, patch: Partial<Line>) {
    setLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)))
  }

  function removeLine(key: string) {
    setLines((prev) => (prev.length > 1 ? prev.filter((line) => line.key !== key) : prev))
  }

  // Новый товар создаётся отдельным запросом под правом «Приход», после чего
  // сразу становится строкой документа. Так первый приход не требует идти
  // в каталог и заводить карточку вручную.
  function addNewProduct(product: Product, qty: number) {
    const row: StockRow = {
      productId: product.id,
      name: product.name,
      sku: product.sku,
      barcode: product.barcode,
      unit: product.unit,
      price: product.price,
      cost: product.cost,
      minStock: product.minStock,
      kind: product.kind,
      qty: 0,
      reserved: 0,
      available: 0,
      inTransit: 0,
    }
    setRows((prev) =>
      [...prev, row].sort((a, b) => a.name.localeCompare(b.name, 'ru')),
    )
    setLines((prev) => {
      const blank = prev.find((line) => !line.productId)
      if (blank) {
        return prev.map((line) =>
          line.key === blank.key
            ? { ...line, productId: product.id, qty: String(qty) }
            : line,
        )
      }
      return [...prev, { key: newLine().key, productId: product.id, qty: String(qty) }]
    })
    setNewProductOpen(false)
    setError('')
  }

  // Итог по документу: для прихода и перемещения — по цене продажи, для
  // списания — по закупке (себестоимость потерь), для корректировки —
  // изменение себестоимости склада.
  const total = lines.reduce((sum, line) => {
    const row = byId.get(line.productId)
    if (!row) return sum
    const value = Number(line.qty)
    if (!Number.isFinite(value)) return sum
    if (type === 'writeoff') return sum + value * row.cost
    if (type === 'adjustment') return sum + (value - row.qty) * row.cost
    return sum + value * row.price
  }, 0)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    if (wrongPoint) {
      setError(
        `Документы можно проводить только на точке открытой смены «${shiftPoint?.name ?? '—'}»`,
      )
      return
    }
    if (wrongDestination) {
      setError(
        `При открытой смене перемещение возможно только на точке «${shiftPoint?.name ?? '—'}»: закройте смену, чтобы переместить товар на другую точку`,
      )
      return
    }
    const items = lines
      .filter((line) => line.productId)
      .map((line) => ({ productId: line.productId, qty: Number(line.qty) }))
    if (items.length === 0) {
      setError('Добавьте хотя бы один товар')
      return
    }
    if (type === 'transfer' && !toPointId) {
      setError('Выберите точку, куда перемещается товар')
      return
    }
    setBusy(true)
    try {
      const created = await api.post<StockDocumentDetail>('/documents', {
        type,
        pointId: currentPoint?.id,
        toPointId: type === 'transfer' ? toPointId : undefined,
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
    <>
      <Modal
        title="Новый документ"
        onClose={onClose}
        wide
      >
      <form onSubmit={submit}>
        <div className="chips" style={{ marginBottom: 14 }}>
          {availableTypes.map((item) => (
            <button
              key={item}
              type="button"
              className={item === type ? 'chip chip-active' : 'chip'}
              onClick={() => {
                setType(item)
                setError('')
              }}
            >
              {DOCUMENT_TYPE_LABEL[item]}
            </button>
          ))}
        </div>

        {shiftBlocked && (
          <div className="shift-warning">
            <Icon name="alert" size={18} />
            {!openShiftPointId
              ? 'Сначала откройте кассовую смену на этой точке — документы проводятся только в смене.'
              : wrongPoint
                ? `Документы можно проводить только на точке открытой смены «${shiftPoint?.name ?? '—'}».`
                : `Перемещение на другую точку при открытой смене недоступно: закройте смену «${shiftPoint?.name ?? '—'}».`}
          </div>
        )}

        <div className="form-grid">
          <Field label="Склад">
            <Input value={currentPoint?.name ?? '—'} readOnly />
          </Field>
          {type === 'transfer' ? (
            <Field
              label="Куда"
              hint={otherPoints.length === 0 ? 'Других доступных точек нет' : undefined}
            >
              <Select
                value={toPointId}
                onChange={setToPointId}
                options={otherPoints.map((point) => ({ value: point.id, label: point.name }))}
                placeholder="Выберите точку"
                ariaLabel="Куда"
              />
            </Field>
          ) : (
            <Field label="Дата">
              <Input value={new Date().toLocaleDateString('ru-RU')} readOnly />
            </Field>
          )}
        </div>

        <div className="section" style={{ marginTop: 14 }}>
          <div className="section-head">
            <div className="section-title" style={{ fontSize: 14 }}>
              Позиции
            </div>
            <div className="toolbar">
              {type === 'receipt' && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  icon="plus"
                  onClick={() => setNewProductOpen(true)}
                >
                  Новый товар
                </Button>
              )}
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
          <DocumentLines
            lines={lines}
            rows={rows}
            type={type}
            loading={loading}
            byId={byId}
            onPatch={patchLine}
            onRemove={removeLine}
          />

          <div className="doc-total">
            <span>{type === 'adjustment' ? 'Разница по себестоимости' : 'Итого'}</span>
            <span className="doc-total-value">{money(total)}</span>
          </div>

          {type === 'adjustment' && (
            <div className="hint-line">
              Укажите фактический остаток: склад подстроится под него, недостача спишется,
              излишек оприходуется.
            </div>
          )}
          {type === 'receipt' && (
            <div className="hint-line">
              Товара ещё нет в списке? Нажмите «Новый товар» — карточка создастся и сразу
              попадёт в приход.
            </div>
          )}
        </div>

        <div style={{ marginTop: 14 }}>
          <Field label="Комментарий" hint="Необязательно: попадёт в печатную форму">
            <Textarea
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              placeholder="Например: поставка от «Ромашка», накладная № 18"
            />
          </Field>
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
          <Button type="submit" icon="check" disabled={busy || loading || shiftBlocked}>
            {busy ? 'Проводим…' : 'Провести'}
          </Button>
        </div>
      </form>
      </Modal>
      {newProductOpen && (
        <NewProductModal onClose={() => setNewProductOpen(false)} onCreated={addNewProduct} />
      )}
    </>
  )
}

// Быстрая карточка товара для первого прихода: минимум полей, которые
// нужны складу и кассе. Остальное можно дополнить в каталоге позже.
function NewProductModal({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: (product: Product, qty: number) => void
}) {
  const [name, setName] = useState('')
  const [sku, setSku] = useState('')
  const [unit, setUnit] = useState('шт')
  const [qty, setQty] = useState('1')
  const [price, setPrice] = useState('0')
  const [cost, setCost] = useState('0')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    if (!name.trim()) {
      setError('Укажите название товара')
      return
    }
    const quantity = Math.trunc(Number(qty))
    if (!Number.isFinite(quantity) || quantity <= 0) {
      setError('Количество должно быть больше нуля')
      return
    }
    const priceValue = Number(price)
    const costValue = Number(cost)
    if (!Number.isFinite(priceValue) || priceValue < 0 || !Number.isFinite(costValue) || costValue < 0) {
      setError('Цена и закупка должны быть неотрицательными числами')
      return
    }
    setBusy(true)
    try {
      const product = await api.post<Product>('/stock/products', {
        name: name.trim(),
        sku: sku.trim(),
        unit: unit.trim() || 'шт',
        price: priceValue,
        cost: costValue,
        minStock: 0,
        kind: 'product',
      })
      onCreated(product, quantity)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="Новый товар в приход" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="form-grid">
          <div className="form-grid-full">
            <Field label="Название">
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Например: Кофе зерновой 1 кг"
                autoFocus
              />
            </Field>
          </div>
          <Field label="Артикул" hint="Необязательно">
            <Input value={sku} onChange={(event) => setSku(event.target.value)} placeholder="SKU-001" />
          </Field>
          <Field label="Единица">
            <Input value={unit} onChange={(event) => setUnit(event.target.value)} placeholder="шт" />
          </Field>
          <Field label="Количество" hint="Сразу попадёт в приход">
            <Input
              type="number"
              min={1}
              step={1}
              value={qty}
              onChange={(event) => setQty(event.target.value)}
            />
          </Field>
          <Field label="Цена продажи">
            <Input
              type="number"
              min={0}
              step="0.01"
              value={price}
              onChange={(event) => setPrice(event.target.value)}
            />
          </Field>
          <Field label="Закупка">
            <Input
              type="number"
              min={0}
              step="0.01"
              value={cost}
              onChange={(event) => setCost(event.target.value)}
            />
          </Field>
        </div>
        <div className="hint-line" style={{ marginTop: 10 }}>
          Товар появится в каталоге и сразу станет строкой прихода.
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
          <Button type="submit" icon="check" disabled={busy}>
            {busy ? 'Создаём…' : 'Создать и добавить'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

// Строки документа вынесены отдельно: они перерисовываются на каждый ввод
// количества, а форма целиком — нет.
function DocumentLines({
  lines,
  rows,
  type,
  loading,
  byId,
  onPatch,
  onRemove,
}: {
  lines: Line[]
  rows: StockRow[]
  type: DocumentType
  loading: boolean
  byId: Map<string, StockRow>
  onPatch: (key: string, patch: Partial<Line>) => void
  onRemove: (key: string) => void
}) {
  if (loading) return <div className="hint-line">Загружаем остатки…</div>
  if (rows.length === 0) {
    return (
      <div className="hint-line">
        {type === 'receipt'
          ? 'На складе пока нет товаров. Нажмите «Новый товар» — карточка создастся и сразу попадёт в приход.'
          : 'На складе пока нет товаров. Сначала оформите приход или заведите товары в каталоге.'}
      </div>
    )
  }

  return (
    <div className="lines">
      {lines.map((line) => {
        const row = byId.get(line.productId)
        const value = Number(line.qty)
        const sum = row && Number.isFinite(value) ? value * row.price : 0
        return (
          <div className="line-row" key={line.key}>
            <Select
              value={line.productId}
              onChange={(value) => onPatch(line.key, { productId: value })}
              options={rows
                .filter((item) => item.qty !== 0 || type === 'receipt' || item.productId === line.productId)
                .filter(
                  (item) =>
                    item.productId === line.productId ||
                    !lines.some((other) => other.productId === item.productId),
                )
                .map((item) => ({
                  value: item.productId,
                  label: item.name,
                  hint: `${fmtQty(item.qty)} ${item.unit}`,
                }))}
              placeholder="Выберите товар"
              searchable
              ariaLabel="Товар"
            />
            <Input
              type="number"
              min={type === 'adjustment' ? 0 : 1}
              step={1}
              value={line.qty}
              onChange={(event) => onPatch(line.key, { qty: event.target.value })}
              aria-label={QTY_LABEL[type]}
              title={row ? `Сейчас на складе: ${fmtQty(row.qty)} ${row.unit}` : QTY_LABEL[type]}
            />
            <div className="line-sum">{row ? money(sum) : '—'}</div>
            <button
              type="button"
              className="icon-btn icon-btn-danger"
              onClick={() => onRemove(line.key)}
              aria-label="Убрать строку"
              disabled={lines.length === 1}
            >
              <Icon name="trash" size={16} />
            </button>
          </div>
        )
      })}
    </div>
  )
}
