import { useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import { api, errorText } from '../api'
import { companyForPoint } from '../company'
import { useApp } from '../context'
import { formatDate, money, plural } from '../../shared/format.js'
import {
  PRICE_TAG_SIZE_LABEL,
  isPriceTagSize,
  normalizePriceTagSheet,
  paginatePriceTags,
  priceTagLayout,
  priceTagNameScale,
  priceTagPageCount,
  priceTagPageSize,
  priceTagPriceScale,
  priceTagSheetOptions,
  type PriceTagJob,
  type PriceTagSize,
} from '../../shared/priceTags.js'
import type { Product } from '../../shared/types.js'
import { Button, ErrorNote, Loading, Select, cx } from '../components/ui'
import { navigate } from '../router'
import { readPriceTagJob, savePriceTagJob } from '../priceTags'

const SIZE_OPTIONS = [
  { value: 'large', label: PRICE_TAG_SIZE_LABEL.large },
  { value: '60x40', label: PRICE_TAG_SIZE_LABEL['60x40'] },
]

interface PrintedTag {
  key: string
  product: Product
}

// Печатный экран ценников. Он открывается без меню и сам задаёт размер бумаги
// через @page: большие — A4 книжный по 4 штуки (2 × 2, 143 × 103 мм),
// малые — A4 сеткой или отдельная этикетка 60 × 40 мм.
export function PriceTagsPrint() {
  const { company, points, currentPoint, can } = useApp()
  const [job, setJob] = useState<PriceTagJob | null>(() => readPriceTagJob())
  const [products, setProducts] = useState<Product[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [printedAt] = useState(() => new Date().toISOString())
  const manage = can('catalogManage')

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    api
      .get<Product[]>('/products', { query: { archived: manage ? 1 : undefined } })
      .then((data) => {
        if (alive) setProducts(data)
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
  }, [manage])

  const productsById = useMemo(
    () => new Map(products.map((product) => [product.id, product])),
    [products],
  )
  const printedTags = useMemo<PrintedTag[]>(() => {
    if (!job) return []
    return job.items.flatMap((item) => {
      const product = productsById.get(item.productId)
      if (!product) return []
      return Array.from({ length: item.copies }, (_, index) => ({
        key: `${product.id}:${index}`,
        product,
      }))
    })
  }, [job, productsById])
  const missingCount = useMemo(() => {
    if (!job) return 0
    return job.items.filter((item) => !productsById.has(item.productId)).length
  }, [job, productsById])

  const layout = priceTagLayout(job?.size ?? 'large', job?.sheet ?? 'a4-portrait')
  const pages = useMemo(
    () => paginatePriceTags(printedTags, layout.perSheet),
    [printedTags, layout.perSheet],
  )
  const pageSize = priceTagPageSize(layout)
  const organization =
    companyForPoint(company, points, job?.pointId).name ||
    job?.pointName ||
    currentPoint?.name ||
    'Организация'

  // @page нельзя задать инлайновым стилем: подключаем правило на время экрана.
  // Оно идёт после общих стилей печати, поэтому заменяет A4 из основного CSS.
  useEffect(() => {
    const style = document.createElement('style')
    style.dataset.priceTagPage = 'true'
    style.textContent = `@media print { @page { size: ${pageSize}; margin: 0; } html, body { margin: 0 !important; padding: 0 !important; } }`
    document.head.appendChild(style)
    return () => style.remove()
  }, [pageSize])

  useEffect(() => {
    const previous = document.title
    document.title = 'Ценники'
    return () => {
      document.title = previous
    }
  }, [])

  function changeSize(value: string) {
    if (!job || !isPriceTagSize(value)) return
    const next = { ...job, size: value, sheet: normalizePriceTagSheet(value, job.sheet) }
    setJob(next)
    savePriceTagJob(next)
  }


  function changeSheet(value: string) {
    if (!job) return
    const next = { ...job, sheet: normalizePriceTagSheet(job.size, value) }
    setJob(next)
    savePriceTagJob(next)
  }

  const pageCount = priceTagPageCount(printedTags.length, layout.perSheet)
  const sheetStyle: CSSProperties = {
    width: `${layout.pageWidthMm}mm`,
    height: `${layout.pageHeightMm}mm`,
    padding: `${layout.marginYMm}mm ${layout.marginXMm}mm`,
    gap: `${layout.gapMm}mm`,
    gridTemplateColumns: `repeat(${layout.columns}, ${layout.tagWidthMm}mm)`,
    gridAutoRows: `${layout.tagHeightMm}mm`,
  }

  if (!job) {
    return (
      <div className="print-screen price-tag-screen">
        <div className="print-toolbar">
          <Button
            variant="outline"
            icon="chevron-left"
            onClick={() => navigate({ name: 'products', id: null })}
          >
            К каталогу
          </Button>
        </div>
        <div className="price-tag-message">
          <ErrorNote>
            Задание печати не найдено. Вернитесь в каталог и выберите товары заново.
          </ErrorNote>
        </div>
      </div>
    )
  }

  return (
    <div className="print-screen price-tag-screen">
      <div className="print-toolbar">
        <Button
          variant="outline"
          icon="chevron-left"
          onClick={() => navigate({ name: 'products', id: null })}
        >
          К каталогу
        </Button>
        <Button variant="ghost" icon="refresh" onClick={() => window.location.reload()}>
          Обновить
        </Button>
        <div className="print-toolbar-spacer" />
        <div className="price-tag-screen-summary">
          {loading
            ? 'Загружаем товары…'
            : `Ценников: ${printedTags.length} · листов: ${pageCount}`}
        </div>
        <div className="price-tag-toolbar-settings">
          <Select
            value={job.size}
            onChange={changeSize}
            options={SIZE_OPTIONS}
            ariaLabel="Размер ценника"
          />
          <Select
            value={job.sheet}
            onChange={changeSheet}
            options={priceTagSheetOptions(job.size)}
            disabled={priceTagSheetOptions(job.size).length < 2}
            ariaLabel="Раскладка на листе"
          />
        </div>
        <Button icon="print" onClick={() => window.print()} disabled={loading || printedTags.length === 0}>
          Печать
        </Button>
      </div>

      <div className="price-tag-print-hint">
        Для точного размера в окне печати выберите масштаб 100%, поля «нет» и отключите
        колонтитулы. Большие ценники печатаются на A4 книжном по 4 шт. (143 × 103 мм),
        линии между ними — для разреза.
      </div>

      {error && (
        <div className="price-tag-message">
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}
      {missingCount > 0 && (
        <div className="price-tag-message">
          <div className="price-tag-warning">
            Не найдено в каталоге: {missingCount}{' '}
            {plural(missingCount, 'товар', 'товара', 'товаров')}. Возможно, позицию удалили
            или переименовали.
          </div>
        </div>
      )}

      {loading ? (
        <Loading text="Загружаем цены…" />
      ) : printedTags.length === 0 ? (
        <div className="price-tag-message">
          <ErrorNote>
            Нет товаров для печати. Вернитесь в каталог и выберите позиции заново.
          </ErrorNote>
        </div>
      ) : (
        <div className="price-tag-document">
          {pages.map((page, pageIndex) => (
            <section
              key={pageIndex}
              className={cx(
                'price-tag-sheet',
                `price-tag-sheet-${job.size}`,
                layout.perSheet > 1 && 'price-tag-sheet-grid',
              )}
              style={sheetStyle}
              aria-label={`Лист ${pageIndex + 1}`}
            >
              {page.map((tag) => (
                <PriceTag
                  key={tag.key}
                  product={tag.product}
                  size={job.size}
                  organization={organization}
                  printedAt={printedAt}
                />
              ))}
            </section>
          ))}
        </div>
      )}
    </div>
  )
}

function PriceTag({
  product,
  size,
  organization,
  printedAt,
}: {
  product: Product
  size: PriceTagSize
  organization: string
  printedAt: string
}) {
  const priceText = money(product.price)
  return (
    <article className={cx('price-tag', `price-tag-${size}`)}>
      <div className="price-tag-main">
        <div className={cx('price-tag-name', `scale-${priceTagNameScale(size, product.name)}`)}>
          {product.name}
        </div>
        <div className={cx('price-tag-price', `scale-${priceTagPriceScale(size, priceText)}`)}>
          {priceText}
        </div>
      </div>
      <div className="price-tag-footer">
        <span className="price-tag-org">{organization}</span>
        <span className="price-tag-date">{formatDate(printedAt)}</span>
      </div>
    </article>
  )
}

