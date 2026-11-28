import { useMemo, useState } from 'react'
import { money, plural } from '../../shared/format.js'
import {
  DEFAULT_PRICE_TAG_SHEET,
  MAX_PRICE_TAG_ITEMS,
  PRICE_TAG_SIZE_LABEL,
  isPriceTagSize,
  normalizePriceTagSheet,
  priceTagItemCount,
  priceTagLayout,
  priceTagPageCount,
  priceTagSheetOptions,
  type PriceTagJobItem,
  type PriceTagSheet,
  type PriceTagSize,
} from '../../shared/priceTags.js'
import type { Product } from '../../shared/types.js'
import { useApp } from '../context'
import { savePriceTagJob } from '../priceTags'
import { navigate } from '../router'
import { Icon } from './Icons'
import { Button, ErrorNote, Field, Input, Modal, Select, cx } from './ui'

const SIZE_OPTIONS = [
  { value: 'large', label: PRICE_TAG_SIZE_LABEL.large },
  { value: '60x40', label: PRICE_TAG_SIZE_LABEL['60x40'] },
]

// Окно подготовки задания: выбор товаров, количества копий и раскладки.
// Сама печать открывается отдельным экраном, чтобы браузер получил чистую
// страницу с точным @page, без интерфейса каталога.
export function PriceTagsDialog({
  products,
  initialSelected = [],
  onClose,
}: {
  products: Product[]
  initialSelected?: string[]
  onClose: () => void
}) {
  const { currentPoint } = useApp()
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Map<string, number>>(() => {
    const result = new Map<string, number>()
    const available = new Set(products.map((product) => product.id))
    for (const id of initialSelected) {
      if (available.has(id) && !result.has(id)) result.set(id, 1)
    }
    return result
  })
  const [size, setSize] = useState<PriceTagSize>('large')
  const [sheet, setSheet] = useState<PriceTagSheet>(DEFAULT_PRICE_TAG_SHEET.large)
  const [error, setError] = useState('')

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
  const selectedItems = useMemo<PriceTagJobItem[]>(
    () =>
      Array.from(selected.entries())
        .filter(([productId]) => productsById.has(productId))
        .map(([productId, copies]) => ({ productId, copies })),
    [productsById, selected],
  )
  const layout = priceTagLayout(size, sheet)
  const tagCount = priceTagItemCount(selectedItems)
  const pageCount = priceTagPageCount(tagCount, layout.perSheet)
  const allFilteredSelected =
    filtered.length > 0 && filtered.every((product) => selected.has(product.id))
  const someFilteredSelected = filtered.some((product) => selected.has(product.id))

  function toggle(productId: string) {
    setError('')
    setSelected((previous) => {
      const next = new Map(previous)
      if (next.has(productId)) next.delete(productId)
      else next.set(productId, 1)
      return next
    })
  }

  function toggleFiltered() {
    setError('')
    setSelected((previous) => {
      const next = new Map(previous)
      if (allFilteredSelected) {
        for (const product of filtered) next.delete(product.id)
      } else {
        for (const product of filtered) {
          if (!next.has(product.id)) next.set(product.id, 1)
        }
      }
      return next
    })
  }

  function setCopies(productId: string, value: string) {
    const parsed = Number(value)
    const copies = Number.isFinite(parsed)
      ? Math.min(100, Math.max(1, Math.trunc(parsed)))
      : 1
    setSelected((previous) => {
      const next = new Map(previous)
      next.set(productId, copies)
      return next
    })
  }

  function changeSize(value: string) {
    if (!isPriceTagSize(value)) return
    setSize(value)
    setSheet((previous) => normalizePriceTagSheet(value, previous))
  }

  function submit() {
    if (selectedItems.length === 0) {
      setError('Выберите хотя бы один товар')
      return
    }
    if (selectedItems.length > MAX_PRICE_TAG_ITEMS) {
      setError(`За один раз можно напечатать не больше ${MAX_PRICE_TAG_ITEMS} товаров`)
      return
    }
    const saved = savePriceTagJob({
      items: selectedItems,
      size,
      sheet,
      pointId: currentPoint?.id ?? null,
      pointName: currentPoint?.name ?? '',
    })
    if (!saved) {
      setError('Браузер не разрешил сохранить задание печати. Попробуйте ещё раз')
      return
    }
    navigate({ name: 'priceTags', id: null })
  }

  return (
    <Modal title="Печать ценников" onClose={onClose} wide>
      <div className="tag-dialog">
        <div className="form-grid">
          <Field label="Размер ценника">
            <Select
              value={size}
              onChange={changeSize}
              options={SIZE_OPTIONS}
              ariaLabel="Размер ценника"
            />
          </Field>
          <Field label="Раскладка на листе" hint={`${layout.columns} × ${layout.rows} · ${layout.perSheet} на листе`}>
            <Select
              value={sheet}
              onChange={(value) => setSheet(normalizePriceTagSheet(size, value))}
              options={priceTagSheetOptions(size)}
              ariaLabel="Раскладка на листе"
            />
          </Field>
        </div>

        <div className="tag-dialog-summary">
          <span>
            {tagCount > 0
              ? `Выбрано товаров: ${selectedItems.length} · ценников: ${tagCount}`
              : 'Товары ещё не выбраны'}
          </span>
          <span>
            {pageCount > 0
              ? layout.sheet === 'single'
                ? `Этикеток 60 × 40: ${tagCount}`
                : `Листов A4: ${pageCount}`
              : 'Выберите товары'}
          </span>
        </div>

        <div className="search tag-dialog-search">
          <Icon name="search" size={16} />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Найти товар по названию или SKU"
            aria-label="Поиск товаров для ценников"
          />
        </div>

        <div className="table-wrap price-tag-list">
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
                <th className="num">Цена</th>
                <th className="num">Экземпляров</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((product) => {
                const checked = selected.has(product.id)
                return (
                  <tr
                    key={product.id}
                    className={cx('row-clickable', checked && 'row-selected')}
                    onClick={() => toggle(product.id)}
                  >
                    <td className="tag-check" onClick={(event) => event.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggle(product.id)}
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
                      {checked ? (
                        <Input
                          className="tag-copies-input"
                          type="number"
                          min={1}
                          max={100}
                          step={1}
                          value={selected.get(product.id) ?? 1}
                          onChange={(event) => setCopies(product.id, event.target.value)}
                          aria-label={`Количество ценников для ${product.name}`}
                        />
                      ) : (
                        <span className="cell-sub">—</span>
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
            {selectedItems.length > 0
              ? `К печати: ${tagCount} ${plural(tagCount, 'ценник', 'ценника', 'ценников')}${
                  layout.sheet === 'single' ? '' : ` · листов: ${pageCount}`
                }`
              : 'Отметьте товары в списке'}
          </div>
          <div className="toolbar">
            <Button variant="ghost" onClick={onClose}>
              Отмена
            </Button>
            <Button icon="print" onClick={submit} disabled={selectedItems.length === 0}>
              Печать
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

