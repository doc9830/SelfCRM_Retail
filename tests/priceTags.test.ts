import { describe, expect, it } from 'vitest'
import {
  MAX_PRICE_TAG_COPIES,
  MAX_PRICE_TAG_ITEMS,
  normalizePriceTagJob,
  normalizePriceTagSheet,
  paginatePriceTags,
  priceTagItemCount,
  priceTagLayout,
  priceTagNameScale,
  priceTagPageCount,
  priceTagPageSize,
  priceTagPriceScale,
} from '../shared/priceTags.js'

// Большие ценники печатаются по четыре на A4 книжной ориентации (2 × 2),
// малые — сеткой или одной этикеткой. Геометрия должна оставаться точной:
// от неё зависит @page.
describe('Геометрия ценников', () => {
  it('делит A4 книжный на четыре больших ценника 143 × 103 мм', () => {
    const layout = priceTagLayout('large', 'a4-portrait')

    expect(layout).toMatchObject({
      pageWidthMm: 210,
      pageHeightMm: 297,
      tagWidthMm: 103,
      tagHeightMm: 143,
      marginXMm: 2,
      marginYMm: 5.5,
      gapMm: 0,
      columns: 2,
      rows: 2,
      perSheet: 4,
    })
    expect(priceTagPageSize(layout)).toBe('210mm 297mm')
    // Ценники и поля должны точно заполнять лист без масштабирования.
    expect(layout.columns * layout.tagWidthMm + layout.marginXMm * 2).toBe(210)
    expect(layout.rows * layout.tagHeightMm + layout.marginYMm * 2).toBe(297)
    // Старое значение sheet приводится к единственному листу для больших.
    expect(priceTagLayout('large', 'a4-landscape')).toMatchObject({
      sheet: 'a4-portrait',
      perSheet: 4,
    })
  })

  it('раскладывает малые ценники 60 × 40 на A4 книжной и альбомной', () => {
    const portrait = priceTagLayout('60x40', 'a4-portrait')
    expect(portrait).toMatchObject({ columns: 3, rows: 6, perSheet: 18 })

    const landscape = priceTagLayout('60x40', 'a4-landscape')
    expect(landscape).toMatchObject({
      pageWidthMm: 297,
      pageHeightMm: 210,
      columns: 4,
      rows: 4,
      perSheet: 16,
    })

    const single = priceTagLayout('60x40', 'single')
    expect(single).toMatchObject({
      pageWidthMm: 60,
      pageHeightMm: 40,
      perSheet: 1,
    })
  })

  it('считает страницы и режет поток ценников по листам', () => {
    expect(priceTagPageCount(0, 4)).toBe(0)
    expect(priceTagPageCount(1, 4)).toBe(1)
    expect(priceTagPageCount(5, 4)).toBe(2)

    const pages = paginatePriceTags([1, 2, 3, 4, 5], 4)
    expect(pages).toEqual([[1, 2, 3, 4], [5]])
  })

  it('подбирает лист при смене размера и отбрасывает чужие значения', () => {
    expect(normalizePriceTagSheet('large', 'single')).toBe('a4-portrait')
    expect(normalizePriceTagSheet('large', 'a4-landscape')).toBe('a4-portrait')
    expect(normalizePriceTagSheet('large', 'a4-portrait')).toBe('a4-portrait')
    expect(normalizePriceTagSheet('60x40', 'a4-landscape')).toBe('a4-landscape')
    expect(normalizePriceTagSheet('60x40', 'unknown')).toBe('a4-portrait')
  })

  it('уменьшает длинные названия и суммы, чтобы они поместились', () => {
    expect(priceTagNameScale('large', 'Чай')).toBe('normal')
    expect(priceTagNameScale('large', 'Я'.repeat(39))).toBe('compact')
    expect(priceTagNameScale('large', 'Я'.repeat(63))).toBe('tiny')

    expect(priceTagPriceScale('large', '999,00 ₽')).toBe('normal')
    expect(priceTagPriceScale('large', '1 299,00 ₽')).toBe('compact')
    expect(priceTagPriceScale('large', '1 234 567,89 ₽')).toBe('tiny')
  })
})

describe('Задание печати ценников', () => {
  it('нормализует испорченное задание и убирает дубли', () => {
    const job = normalizePriceTagJob({
      size: 'a5',
      sheet: 'single',
      pointId: 'p1',
      pointName: 'Точка',
      items: [
        { productId: 'a', copies: 3 },
        { productId: 'a', copies: 5 },
        { productId: 'b', copies: 0 },
        { productId: '', copies: 2 },
        { productId: 'c', copies: 1000 },
      ],
    })

    expect(job).not.toBeNull()
    expect(job?.size).toBe('large')
    expect(job?.sheet).toBe('a4-portrait')
    expect(job?.items).toEqual([
      { productId: 'a', copies: 3 },
      { productId: 'b', copies: 1 },
      { productId: 'c', copies: MAX_PRICE_TAG_COPIES },
    ])
    expect(priceTagItemCount(job?.items ?? [])).toBe(104)
  })

  it('ограничивает список товаров и не принимает пустое задание', () => {
    const rawItems = Array.from({ length: MAX_PRICE_TAG_ITEMS + 10 }, (_, index) => ({
      productId: `p${index}`,
      copies: 1,
    }))
    const job = normalizePriceTagJob({ size: '60x40', items: rawItems })
    expect(job?.items).toHaveLength(MAX_PRICE_TAG_ITEMS)

    expect(normalizePriceTagJob({ items: [] })).toBeNull()
    expect(normalizePriceTagJob(null)).toBeNull()
    expect(normalizePriceTagJob({ items: 'нет' })).toBeNull()
  })
})
