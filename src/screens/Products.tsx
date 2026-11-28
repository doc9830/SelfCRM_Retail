import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { money, plural, qty as fmtQty } from '../../shared/format.js'
import type { DocumentType, Product, ProductKind, StockRow } from '../../shared/types.js'
import { DocumentForm } from '../components/DocumentForm'
import { TransferForm } from '../components/TransferForm'
import { ExportMenu, type ExportItem } from '../components/ExportMenu'
import { MovementHistory } from '../components/MovementHistory'
import { SectionTabs, type SectionTabItem } from '../components/SectionTabs'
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
import { Icon, type IconName } from '../components/Icons'
import { PriceTagsDialog } from '../components/PriceTagsDialog'
import { PriceRevaluationDialog } from '../components/PriceRevaluationDialog'
import { useDownload } from '../download'
import { navigate } from '../router'

// Каталог и склад — один экран: товары, цены, остатки и складские операции.
// Услуги попадают в справочник для цен, но в складских документах не
// участвуют — сервер их отклоняет, здесь об этом напоминает прочерк.

// Если у пользователя есть только право «Смотреть склад», /products ему
// недоступен. Тогда показываем тот же экран на данных /stock, без архива.
function stockRowsToProducts(rows: StockRow[]): Product[] {
  return rows.map((row) => ({
    id: row.productId,
    name: row.name,
    sku: row.sku,
    barcode: row.barcode,
    unit: row.unit,
    price: row.price,
    cost: row.cost,
    minStock: row.minStock,
    kind: row.kind,
    archived: false,
    createdAt: '',
    stock: row.qty,
    reserved: row.reserved,
    available: row.available,
  }))
}

export function Products() {
  const { can, currentPoint, openShiftPointId, points } = useApp()
  const [products, setProducts] = useState<Product[]>([])
  const [search, setSearch] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [onlyLow, setOnlyLow] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<Product | 'new' | null>(null)
  const [tagDialog, setTagDialog] = useState<{ initialSelected: string[] } | null>(null)
  const [revaluationOpen, setRevaluationOpen] = useState(false)
  const [formType, setFormType] = useState<DocumentType | null>(null)
  const [transferOpen, setTransferOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const [historyFor, setHistoryFor] = useState<Product | null>(null)
  const loadRequest = useRef(0)
  const downloads = useDownload()

  const catalogAccess = can('catalogView')
  const stockAccess = can('stockView')
  const manage = can('catalogManage')

  const load = useCallback(async () => {
    const request = ++loadRequest.current
    setLoading(true)
    setError('')
    if (!catalogAccess && !stockAccess) {
      setLoading(false)
      setError('Нет доступа к каталогу и складу')
      return
    }
    try {
      if (catalogAccess) {
        const data = await api.get<Product[]>('/products', {
          query: { archived: manage && showArchived ? 1 : undefined },
        })
        // Остатки привязаны к складу точки. Поздний ответ предыдущей точки
        // не должен перетирать уже загруженный новый склад.
        if (request !== loadRequest.current) return
        setProducts(data)
      } else {
        const data = await api.get<{ rows: StockRow[] }>('/stock')
        if (request !== loadRequest.current) return
        setProducts(stockRowsToProducts(data.rows))
      }
    } catch (caught) {
      if (request === loadRequest.current) setError(errorText(caught))
    } finally {
      if (request === loadRequest.current) setLoading(false)
    }
  }, [catalogAccess, stockAccess, manage, showArchived])

  useEffect(() => {
    void load()
  }, [load, currentPoint?.id])

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    return products.filter((product) => {
      const available = product.available ?? product.stock ?? 0
      // Без права на каталог экран работает как прежний склад: услуги там
      // не показываются, потому что остатков у них не бывает.
      if (!catalogAccess && product.kind === 'service') return false
      if (onlyLow && (product.kind === 'service' || available > product.minStock)) return false
      if (!term) return true
      return (
        product.name.toLowerCase().includes(term) ||
        product.sku.toLowerCase().includes(term) ||
        product.barcode.toLowerCase().includes(term) ||
        product.unit.toLowerCase().includes(term)
      )
    })
  }, [products, search, onlyLow, catalogAccess])

  const stockRows = filtered.filter((product) => product.kind !== 'service')
  const totalCost = stockRows.reduce(
    (sum, product) => sum + (product.stock ?? 0) * product.cost,
    0,
  )
  const totalPrice = stockRows.reduce(
    (sum, product) => sum + (product.stock ?? 0) * product.price,
    0,
  )

  const actions: Array<{
    type: DocumentType
    label: string
    icon: IconName
    show: boolean
  }> = [
    { type: 'receipt', label: 'Приход', icon: 'arrow-down', show: can('stockReceive') },
    { type: 'writeoff', label: 'Списание', icon: 'arrow-up', show: can('stockWriteOff') },
    { type: 'transfer', label: 'Перемещение', icon: 'repeat', show: can('transferCreate') },
    { type: 'adjustment', label: 'Корректировка', icon: 'history', show: can('stockAdjust') },
  ]
  const quickActions = actions.filter((action) => action.show)
  const showRowActions = stockAccess || manage

  const shiftPoint = points.find((point) => point.id === openShiftPointId)
  const shiftBlocked = !openShiftPointId || currentPoint?.id !== openShiftPointId
  const shiftBlockedHint = openShiftPointId
    ? `Складские документы доступны только на точке смены «${shiftPoint?.name ?? '—'}»`
    : 'Складские документы доступны после открытия кассовой смены на этой точке'

  const hasFilters = Boolean(search.trim() || onlyLow || showArchived)
  const resetFilters = () => {
    setSearch('')
    setOnlyLow(false)
    setShowArchived(false)
  }

  const exportItems: ExportItem[] = []
  if (catalogAccess) {
    exportItems.push({
      id: 'products',
      label: 'Каталог XLS',
      busy: downloads.busyKey === 'products',
      disabled: downloads.busyKey !== null,
      onClick: () =>
        void downloads.run(
          'products',
          '/export/products',
          {
            query: search.trim() || undefined,
            archived: manage && showArchived ? 1 : undefined,
            low: onlyLow ? 1 : undefined,
          },
          'selfcrm-products.xls',
        ),
    })
  }
  if (stockAccess) {
    exportItems.push({
      id: 'stock',
      label: 'Склад XLS',
      busy: downloads.busyKey === 'stock',
      disabled: downloads.busyKey !== null,
      onClick: () =>
        void downloads.run(
          'stock',
          '/export/stock',
          { query: search.trim() || undefined, low: onlyLow ? 1 : undefined },
          'selfcrm-stock.xls',
        ),
    })
  }

  // Перемещения — вторая вкладка склада: остатки, приходы и списания
  // остаются на месте, а история перемещений не занимает отдельный пункт меню.
  const tabs: SectionTabItem[] = [
    { name: 'products', label: 'Каталог и склад' },
    ...(can('transferCreate')
      ? [{ name: 'transfers' as const, label: 'Перемещения' }]
      : []),
  ]

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <SectionTabs items={tabs} active="products" label="Каталог и склад" />
          <div className="hint-line">
            {filtered.length} {plural(filtered.length, 'позиция', 'позиции', 'позиций')} ·{' '}
            {catalogAccess ? 'цены и остатки' : 'остатки'} по точке{' '}
            {currentPoint?.name ?? 'не выбрана'}
          </div>
        </div>
        {(manage || quickActions.length > 0 || catalogAccess) && (
          <div className="toolbar catalog-actions">
            {manage && (
              <Button icon="plus" onClick={() => setEditing('new')}>
                Новый товар
              </Button>
            )}
            {quickActions.map((action) => (
              <Button
                key={action.type}
                variant="outline"
                icon={action.icon}
                onClick={() =>
                  action.type === 'transfer'
                    ? setTransferOpen(true)
                    : setFormType(action.type)
                }
                // Перемещение разрешено при открытой смене: товар возят в
                // рабочее время. Остальные документы по-прежнему требуют
                // смену на этой точке.
                disabled={action.type === 'transfer' ? false : shiftBlocked}
                title={
                  action.type === 'transfer'
                    ? 'Перемещение доступно и при открытой смене'
                    : shiftBlocked
                      ? shiftBlockedHint
                      : undefined
                }
              >
                {action.label}
              </Button>
            ))}
            {manage && (
              <Button
                variant="outline"
                icon="cash"
                disabled={loading || products.length === 0}
                onClick={() => setRevaluationOpen(true)}
              >
                Переоценка
              </Button>
            )}
            {catalogAccess && (
              <Button
                variant="outline"
                icon="tag"
                disabled={loading || products.length === 0}
                onClick={() => setTagDialog({ initialSelected: [] })}
              >
                Ценники
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="toolbar catalog-filter-row">
        <div className="search">
          <Icon name="search" size={16} />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Название, артикул, штрихкод или единица"
            aria-label="Поиск по каталогу и складу"
          />
        </div>
        <Button
          variant={onlyLow ? 'secondary' : 'outline'}
          icon="alert"
          onClick={() => setOnlyLow((value) => !value)}
          aria-pressed={onlyLow}
          title="Только позиции на минимуме или ниже"
        >
          Пора заказать
        </Button>
        {manage && catalogAccess && (
          <Button
            variant={showArchived ? 'secondary' : 'outline'}
            icon="archive"
            onClick={() => setShowArchived((value) => !value)}
            title="Показать товары из архива"
          >
            Архив
          </Button>
        )}
        {exportItems.length > 0 && <ExportMenu items={exportItems} />}
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}
      {downloads.error && <ErrorNote>{downloads.error}</ErrorNote>}
      {notice && (
        <div className="transfer-hint">
          <Icon name="check" size={18} />
          <span>{notice}</span>
        </div>
      )}
      {quickActions.length > 0 && shiftBlocked && (
        <div className="shift-warning">
          <Icon name="alert" size={18} />
          <span>
            {openShiftPointId
              ? `Документы склада можно проводить только на точке открытой смены «${shiftPoint?.name ?? '—'}».`
              : 'Чтобы оформлять приход, списание, перемещение и корректировку, откройте смену на этой точке.'}
          </span>
          <Button
            variant="outline"
            size="sm"
            icon="cash"
            onClick={() => navigate({ name: 'cash', id: null })}
          >
            {openShiftPointId ? 'Касса' : 'Открыть смену'}
          </Button>
        </div>
      )}

      {loading ? (
        <Loading />
      ) : filtered.length === 0 ? (
        <Card>
          <EmptyState
            icon={catalogAccess ? 'box' : 'warehouse'}
            title={
              products.length === 0
                ? catalogAccess
                  ? 'Каталог пуст'
                  : 'На складе пока пусто'
                : onlyLow
                  ? 'Нет позиций на минимуме'
                  : 'Ничего не найдено'
            }
            description={
              products.length === 0
                ? catalogAccess
                  ? 'Заведите первый товар: название, цену и минимальный остаток. После этого можно принимать товар на склад.'
                  : can('stockReceive')
                    ? 'Оформите приход — товар появится на складе точки.'
                    : 'Товар появится, когда его примет сотрудник с правом прихода.'
                : onlyLow
                  ? 'Свободные остатки выше минимальных. Отключите фильтр, чтобы увидеть весь каталог и склад.'
                  : 'Попробуйте изменить запрос или сбросить фильтры.'
            }
            action={
              products.length === 0 && manage ? (
                <Button icon="plus" onClick={() => setEditing('new')}>
                  Новый товар
                </Button>
              ) : products.length === 0 && can('stockReceive') ? (
                <Button
                  icon="arrow-down"
                  onClick={() => setFormType('receipt')}
                  disabled={shiftBlocked}
                >
                  Оформить приход
                </Button>
              ) : hasFilters ? (
                <Button variant="outline" icon="refresh" onClick={resetFilters}>
                  Сбросить фильтры
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <>
          <div className="stat-grid">
            <div className="stat">
              <span className="stat-label">Позиций</span>
              <span className="stat-value">{filtered.length}</span>
              <span className="stat-hint">с учётом фильтра</span>
            </div>
            <div className="stat">
              <span className="stat-label">Себестоимость</span>
              <span className="stat-value">{money(totalCost)}</span>
              <span className="stat-hint">по закупочным ценам</span>
            </div>
            <div className="stat">
              <span className="stat-label">В ценах продажи</span>
              <span className="stat-value">{money(totalPrice)}</span>
              <span className="stat-hint">сколько стоит весь остаток</span>
            </div>
          </div>

          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Товар</th>
                  <th>Ед.</th>
                  <th className="num">На складе</th>
                  <th className="num">Резерв</th>
                  <th className="num">Доступно</th>
                  <th className="num">Минимум</th>
                  <th className="num">Закупка</th>
                  <th className="num">Цена</th>
                  <th className="num" title="Себестоимость остатка">
                    Сумма
                  </th>
                  {showRowActions && <th className="actions" />}
                </tr>
              </thead>
              <tbody>
                {filtered.map((product) => {
                  const stock = product.stock ?? 0
                  const reserved = product.reserved ?? 0
                  const available = product.available ?? stock
                  const service = product.kind === 'service'
                  const isLow = !service && available <= product.minStock
                  return (
                    <tr key={product.id} className={cx(product.archived && 'row-archived')}>
                      <td>
                        <div className="cell-title">
                          {product.name}{' '}
                          {service && <Badge tone="blue">услуга</Badge>}
                          {product.archived && <Badge>архив</Badge>}
                        </div>
                        <div className="cell-sub">
                          {[product.sku || 'без артикула', product.barcode]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      </td>
                      <td className="muted">{product.unit}</td>
                      <td className="num">
                        {service ? (
                          <span className="muted">—</span>
                        ) : (
                          <Badge tone={stock === 0 ? 'red' : 'neutral'}>{fmtQty(stock)}</Badge>
                        )}
                      </td>
                      <td className="num">
                        {service || reserved <= 0 ? (
                          <span className="muted">—</span>
                        ) : (
                          <Badge tone="amber">{fmtQty(reserved)}</Badge>
                        )}
                      </td>
                      <td className="num">
                        {service ? (
                          <span className="muted">—</span>
                        ) : (
                          <Badge
                            tone={available <= 0 ? 'red' : isLow ? 'amber' : 'green'}
                          >
                            {fmtQty(available)}
                          </Badge>
                        )}
                      </td>
                      <td className="num muted">
                        {service ? '—' : fmtQty(product.minStock)}
                      </td>
                      <td className="num">{money(product.cost)}</td>
                      <td className="num">{money(product.price)}</td>
                      <td className="num muted">
                        {service ? '—' : money(stock * product.cost)}
                      </td>
                      {showRowActions && (
                        <td className="actions">
                          {stockAccess && !service && (
                            <button
                              className="icon-btn"
                              onClick={() => setHistoryFor(product)}
                              aria-label={`История ${product.name}`}
                              title="История движения"
                            >
                              <Icon name="history" size={16} />
                            </button>
                          )}
                          {manage && (
                            <button
                              className="icon-btn"
                              onClick={() => setEditing(product)}
                              aria-label={`Изменить ${product.name}`}
                              title="Изменить"
                            >
                              <Icon name="edit" size={16} />
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {formType && (
        <DocumentForm
          initialType={formType}
          onClose={() => setFormType(null)}
          onCreated={() => {
            setFormType(null)
            void load()
          }}
        />
      )}

      {transferOpen && (
        <TransferForm
          initialFromPointId={currentPoint?.id}
          onClose={() => setTransferOpen(false)}
          onCreated={(document) => {
            setTransferOpen(false)
            setNotice(
              `Перемещение ${document.number} создано и ждёт отправки. Отправьте его и подтвердите приём в разделе «Перемещения» — остатки изменятся только после подтверждения.`,
            )
            void load()
          }}
        />
      )}

      {historyFor && (
        <MovementHistory
          row={{
            productId: historyFor.id,
            name: historyFor.name,
            qty: historyFor.stock ?? 0,
            unit: historyFor.unit,
          }}
          onClose={() => setHistoryFor(null)}
        />
      )}

      {tagDialog && (
        <PriceTagsDialog
          products={products}
          initialSelected={tagDialog.initialSelected}
          onClose={() => setTagDialog(null)}
        />
      )}

      {revaluationOpen && (
        <PriceRevaluationDialog
          products={products}
          onClose={() => setRevaluationOpen(false)}
          onSaved={(updated) => {
            const changes = new Map(updated.map((product) => [product.id, product]))
            // Ответ переоценки не содержит остатков: сохраняем их из текущей
            // строки, иначе каталог потеряет цифры склада до перезагрузки.
            setProducts((previous) =>
              previous.map((product) => {
                const changed = changes.get(product.id)
                return changed ? { ...product, ...changed } : product
              }),
            )
          }}
          onPrint={(productIds) => {
            setRevaluationOpen(false)
            setTagDialog({ initialSelected: productIds })
          }}
        />
      )}

      {editing && (
        <ProductForm
          product={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            void load()
          }}
        />
      )}
    </div>
  )
}

interface FormState {
  name: string
  sku: string
  barcode: string
  unit: string
  price: string
  cost: string
  minStock: string
  kind: ProductKind
  archived: boolean
}

function toForm(product: Product | null): FormState {
  return {
    name: product?.name ?? '',
    sku: product?.sku ?? '',
    barcode: product?.barcode ?? '',
    unit: product?.unit ?? 'шт',
    price: product ? String(product.price) : '',
    cost: product ? String(product.cost) : '',
    minStock: product ? String(product.minStock) : '0',
    kind: product?.kind ?? 'product',
    archived: product?.archived ?? false,
  }
}

// Карточка товара. Цена и закупка обязательны (сервер их требует), остальное
// можно оставить пустым — единица по умолчанию «шт», минимум 0.
function ProductForm({
  product,
  onClose,
  onSaved,
}: {
  product: Product | null
  onClose: () => void
  onSaved: () => void
}) {
  const [form, setForm] = useState<FormState>(() => toForm(product))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const set = (key: keyof FormState) => (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((prev) => ({ ...prev, [key]: event.target.value }))

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    if (!form.name.trim()) {
      setError('Укажите название товара')
      return
    }
    const payload = {
      name: form.name,
      sku: form.sku,
      barcode: form.barcode.trim(),
      unit: form.unit || 'шт',
      // Пустое поле — это ноль: сервер ждёт число, а не строку.
      price: Number(form.price || 0),
      cost: Number(form.cost || 0),
      minStock: Number(form.minStock || 0),
      kind: form.kind,
      archived: form.archived,
    }
    if (!Number.isFinite(payload.price) || !Number.isFinite(payload.cost)) {
      setError('Цена и закупка должны быть числами')
      return
    }
    setBusy(true)
    try {
      if (product) await api.patch<Product>(`/products/${product.id}`, payload)
      else await api.post<Product>('/products', payload)
      onSaved()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={product ? 'Изменить товар' : 'Новый товар'} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="form-grid">
          <div className="form-grid-full">
            <Field label="Название">
              <Input value={form.name} onChange={set('name')} autoFocus placeholder="Кофе в зёрнах 1 кг" />
            </Field>
          </div>
          <Field label="Артикул" hint="Необязательно">
            <Input value={form.sku} onChange={set('sku')} placeholder="SKU-001" />
          </Field>
          <Field label="Штрихкод" hint="Можно отсканировать сканером">
            <Input
              value={form.barcode}
              onChange={set('barcode')}
              placeholder="4600000000000"
              inputMode="numeric"
            />
          </Field>
          <Field label="Единица">
            <Input value={form.unit} onChange={set('unit')} placeholder="шт" />
          </Field>
          <Field label="Закупка, ₽">
            <Input
              type="number"
              min={0}
              step="0.01"
              value={form.cost}
              onChange={set('cost')}
              placeholder="0"
            />
          </Field>
          <Field label="Цена продажи, ₽">
            <Input
              type="number"
              min={0}
              step="0.01"
              value={form.price}
              onChange={set('price')}
              placeholder="0"
            />
          </Field>
          <Field label="Минимальный остаток" hint="Порог для подсказки «пора заказать»">
            <Input type="number" min={0} step={1} value={form.minStock} onChange={set('minStock')} />
          </Field>
          <Field label="Тип">
            <Select
              value={form.kind}
              onChange={(value) =>
                setForm((prev) => ({ ...prev, kind: value as ProductKind }))
              }
              options={[
                { value: 'product', label: 'Товар' },
                { value: 'service', label: 'Услуга' },
              ]}
              ariaLabel="Тип позиции"
            />
          </Field>
          {product && (
            <div className="form-grid-full">
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={form.archived}
                  onChange={(event) => setForm((prev) => ({ ...prev, archived: event.target.checked }))}
                />
                <span className="checkbox-text">
                  <span className="checkbox-title">В архиве</span>
                  <span className="checkbox-hint">
                    Товар пропадает из выбора в документах, история и остатки сохраняются
                  </span>
                </span>
              </label>
            </div>
          )}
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
          <Button type="submit" icon="save" disabled={busy}>
            {busy ? 'Сохраняем…' : 'Сохранить'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
