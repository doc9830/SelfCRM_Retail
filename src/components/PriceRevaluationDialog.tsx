import { useMemo, useState } from 'react'
import { errorText, api } from '../api'
import { money, plural, round2 } from '../../shared/format.js'
import type { Product } from '../../shared/types.js'
import { Icon } from './Icons'
import { Button, ErrorNote, Input, Modal, cx } from './ui'

interface PriceChange {
  id: string
  price: number
}

// Переоценка меняет только цену и не трогает остальные поля товара. После
// сохранения показываем предложение сразу напечатать ценники на изменённые
// позиции — это основной сценарий работы магазина.
export function PriceRevaluationDialog({
  products,
  onClose,
  onSaved,
  onPrint,
}: {
  products: Product[]
  onClose: () => void
  onSaved: (products: Product[]) => void
  onPrint: (productIds: string[]) => void
}) {
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [prices, setPrices] = useState<Record<string, string>>({})
  const [bulkPercent, setBulkPercent] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ids: string[]; count: number } | null>(null)

  const productsById = useMemo(
    () => new Map(products.map((product) => [product.id, product])),
    [products],
  )
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    if (!term) return products
    return products.filter((product) =>
      `${product.name} ${product.sku}`.toLowerCase().includes(term),
    )
  }, [products, search])
  const allFilteredSelected =
    filtered.length > 0 && filtered.every((product) => selected.has(product.id))
  const someFilteredSelected = filtered.some((product) => selected.has(product.id))

  function priceValue(productId: string): number | null {
    const product = productsById.get(productId)
    if (!product) return null
    const raw = (prices[productId] ?? String(product.price)).trim()
    if (!raw) return null
    const value = Number(raw.replace(',', '.'))
    if (!Number.isFinite(value) || value < 0 || value > 1_000_000_000) return null
    return round2(value)
  }

  const changedCount = useMemo(() => {
    let count = 0
    for (const id of selected) {
      const product = productsById.get(id)
      if (!product) continue
      const value = priceValue(id)
      if (value !== null && Math.abs(value - product.price) >= 0.005) count += 1
    }
    return count
  }, [selected, prices, productsById]) // eslint-disable-line react-hooks/exhaustive-deps

  function toggle(product: Product) {
    setError('')
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(product.id)) next.delete(product.id)
      else next.add(product.id)
      return next
    })
    setPrices((previous) =>
      previous[product.id] === undefined
        ? { ...previous, [product.id]: String(product.price) }
        : previous,
    )
  }

  function toggleFiltered() {
    setError('')
    setSelected((previous) => {
      const next = new Set(previous)
      if (allFilteredSelected) {
        for (const product of filtered) next.delete(product.id)
      } else {
        for (const product of filtered) next.add(product.id)
      }
      return next
    })
    setPrices((previous) => {
      const next = { ...previous }
      for (const product of filtered) {
        if (next[product.id] === undefined) next[product.id] = String(product.price)
      }
      return next
    })
  }

  function setPrice(productId: string, value: string) {
    setError('')
    setPrices((previous) => ({ ...previous, [productId]: value }))
  }

  function applyPercent(value: number) {
    if (!Number.isFinite(value) || value === 0) {
      setError('Укажите процент изменения, например 10 или −5')
      return
    }
    if (selected.size === 0) {
      setError('Сначала выберите товары')
      return
    }
    const next = { ...prices }
    let applied = 0
    for (const id of selected) {
      const current = priceValue(id)
      if (current === null) continue
      next[id] = String(round2(current * (1 + value / 100)))
      applied += 1
    }
    if (applied === 0) {
      setError('У выбранных товаров не заполнены цены')
      return
    }
    setError('')
    setPrices(next)
  }

  function applyPercentField() {
    applyPercent(Number(bulkPercent.replace(',', '.')))
  }

  function collectChanges(): PriceChange[] | null {
    if (selected.size === 0) {
      setError('Выберите хотя бы один товар')
      return null
    }
    const changes: PriceChange[] = []
    for (const id of selected) {
      const product = productsById.get(id)
      if (!product) continue
      const value = priceValue(id)
      if (value === null) {
        setError(`Укажите новую цену для «${product.name}»`)
        return null
      }
      if (Math.abs(value - product.price) >= 0.005) {
        changes.push({ id, price: value })
      }
    }
    if (changes.length === 0) {
      setError('Цены не изменились')
      return null
    }
    return changes
  }

  async function save() {
    const changes = collectChanges()
    if (!changes) return
    setBusy(true)
    setError('')
    try {
      const data = await api.patch<{ products: Product[] }>('/products/revaluation', {
        items: changes,
      })
      onSaved(data.products)
      setResult({ ids: changes.map((change) => change.id), count: changes.length })
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  if (result) {
    return (
      <Modal title="Переоценка" onClose={onClose} wide>
        <div className="success-note">
          Цены обновлены: {result.count}{' '}
          {plural(result.count, 'товар', 'товара', 'товаров')}. Изменения уже действуют в
          каталоге и на кассе.
        </div>
        <p className="tag-dialog-hint">
          Напечатайте новые ценники только на изменённые позиции — товары уже отмечены в
          следующем окне.
        </p>
        <div className="form-actions">
          <Button variant="ghost" onClick={onClose}>
            Закрыть
          </Button>
          <Button icon="print" onClick={() => onPrint(result.ids)}>
            Печать новых ценников
          </Button>
        </div>
      </Modal>
    )
  }

  return (
    <Modal title="Переоценка" onClose={onClose} wide>
      <div className="revaluation-dialog">
        <p className="tag-dialog-hint">
          Отметьте товары, укажите новые цены или измените выбранные на процент. После
          сохранения можно сразу напечатать ценники на изменённые позиции.
        </p>

        <div className="revaluation-bulk">
          <div className="revaluation-bulk-copy">
            <div className="cell-title">Быстрое изменение выбранных</div>
            <div className="cell-sub">Процент считается от цены в поле «Стало»</div>
          </div>
          <div className="revaluation-bulk-actions">
            <Input
              className="revaluation-percent"
              type="number"
              step="0.1"
              value={bulkPercent}
              onChange={(event) => setBulkPercent(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  applyPercentField()
                }
              }}
              placeholder="0"
              aria-label="Процент изменения цены"
            />
            <Button variant="outline" size="sm" onClick={applyPercentField}>
              Применить
            </Button>
            <div className="chips">
              {[-10, -5, 5, 10].map((value) => (
                <button
                  key={value}
                  type="button"
                  className="chip"
                  onClick={() => applyPercent(value)}
                >
                  {value > 0 ? `+${value}` : value}%
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="tag-dialog-search-row">
          <div className="search">
            <Icon name="search" size={16} />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Найти товар по названию или SKU"
              aria-label="Поиск товаров для переоценки"
            />
          </div>
          {selected.size > 0 && (
            <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
              Снять выбор
            </Button>
          )}
        </div>


        <div className="table-wrap revaluation-list">
          <table className="table">
            <thead>
              <tr>
                <th className="tag-check">
                  <input
                    type="checkbox"
                    checked={allFilteredSelected}
                    ref={(node) => {
                      if (node) node.indeterminate = someFilteredSelected && !allFilteredSelected
                    }}
                    onChange={toggleFiltered}
                    aria-label="Выбрать все найденные товары"
                  />
                </th>
                <th>Товар</th>
                <th className="num">Было</th>
                <th className="num">Стало</th>
                <th className="num">Изменение</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((product) => {
                const checked = selected.has(product.id)
                const nextPrice = checked ? priceValue(product.id) : null
                const delta = nextPrice === null ? null : round2(nextPrice - product.price)
                return (
                  <tr
                    key={product.id}
                    className={cx('row-clickable', checked && 'row-selected')}
                    onClick={() => toggle(product)}
                  >
                    <td className="tag-check" onClick={(event) => event.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggle(product)}
                        aria-label={`Выбрать ${product.name}`}
                      />
                    </td>
                    <td>
                      <div className="cell-title">{product.name}</div>
                      <div className="cell-sub">
                        {product.sku || 'Без SKU'}
                        {product.kind === 'service' ? ' · Услуга' : ''}
                        {product.archived ? ' · В архиве' : ''}
                      </div>
                    </td>
                    <td className="num nowrap">{money(product.price)}</td>
                    <td className="num" onClick={(event) => event.stopPropagation()}>
                      <Input
                        className="revaluation-price-input"
                        type="number"
                        min={0}
                        step="0.01"
                        value={prices[product.id] ?? String(product.price)}
                        onChange={(event) => setPrice(product.id, event.target.value)}
                        disabled={!checked}
                        aria-label={`Новая цена для ${product.name}`}
                      />
                    </td>
                    <td className="num nowrap">
                      {delta === null || delta === 0 ? (
                        <span className="cell-sub">—</span>
                      ) : (
                        <span className={delta > 0 ? 'price-up' : 'price-down'}>
                          {delta > 0 ? '+' : ''}
                          {money(delta)}
                        </span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {filtered.length === 0 && (
            <div className="tag-list-empty">
              {products.length === 0 ? 'В каталоге нет товаров' : 'Ничего не найдено'}
            </div>
          )}
        </div>

        {error && <ErrorNote>{error}</ErrorNote>}

        <div className="tag-dialog-footer">
          <div className="tag-dialog-count">
            Выбрано: {selected.size} · изменено: {changedCount}
          </div>
          <div className="toolbar">
            <Button variant="ghost" onClick={onClose}>
              Отмена
            </Button>
            <Button icon="save" onClick={save} disabled={busy || selected.size === 0}>
              {busy ? 'Сохранение…' : 'Сохранить цены'}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

