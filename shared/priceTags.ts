// Ценники: размеры, раскладка на печатном листе и подготовка задания печати.
//
// Размеры считаются в миллиметрах: браузер печатает физические единицы, а
// @page получает точный размер страницы. Клиент и тесты используют один и тот
// же расчёт, поэтому предпросмотр и бумага не расходятся.

export type PriceTagSize = 'large' | '60x40'
export type PriceTagSheet = 'single' | 'a4-portrait' | 'a4-landscape'
export type PriceTagTextScale = 'normal' | 'compact' | 'tiny'

export interface PriceTagLayout {
  size: PriceTagSize
  sheet: PriceTagSheet
  pageWidthMm: number
  pageHeightMm: number
  tagWidthMm: number
  tagHeightMm: number
  // Поля листа по горизонтали и вертикали. Для больших ценников они разные:
  // на A4 книжном по ширине остаётся 4 мм, а по высоте — 11 мм,
  // и все четыре ценника должны попасть в печатную область без масштабирования.
  marginXMm: number
  marginYMm: number
  gapMm: number
  columns: number
  rows: number
  perSheet: number
}

export interface PriceTagSheetOption {
  value: PriceTagSheet
  label: string
  hint: string
}

export const PRICE_TAG_SIZE_LABEL: Record<PriceTagSize, string> = {
  large: 'Большой (143 × 103 мм)',
  '60x40': 'Малый (60 × 40 мм)',
}

// Большие ценники печатаются по четыре на листе A4 книжной ориентации:
// сетка 2 × 2, каждый 103 × 143 мм (тот же формат 143 × 103 мм, повёрнутый
// в книжную ориентацию). Малые можно печатать сеткой на A4 или по одному
// на этикет-принтере 60 × 40 мм.
export const PRICE_TAG_SHEETS: Record<PriceTagSize, PriceTagSheetOption[]> = {
  large: [
    {
      value: 'a4-portrait',
      label: 'A4 книжный — 4 шт.',
      hint: 'Сетка 2 × 2, каждый 143 × 103 мм, книжная ориентация',
    },
  ],
  '60x40': [
    {
      value: 'a4-portrait',
      label: 'A4 книжный — 18',
      hint: 'Сетка 3 × 6',
    },
    {
      value: 'a4-landscape',
      label: 'A4 альбомный — 16',
      hint: 'Сетка 4 × 4',
    },
    {
      value: 'single',
      label: '60 × 40 — по одному',
      hint: 'Для этикет-принтера',
    },
  ],
}

export const DEFAULT_PRICE_TAG_SHEET: Record<PriceTagSize, PriceTagSheet> = {
  large: 'a4-portrait',
  '60x40': 'a4-portrait',
}

export const MAX_PRICE_TAG_COPIES = 100
export const MAX_PRICE_TAG_ITEMS = 500

export interface PriceTagJobItem {
  productId: string
  copies: number
}

// Задание живёт в sessionStorage вкладки: печатный экран не зависит от
// навигационного состояния React, но и не теряет выбор при обновлении.
export interface PriceTagJob {
  items: PriceTagJobItem[]
  size: PriceTagSize
  sheet: PriceTagSheet
  pointId: string | null
  pointName: string
}

export function isPriceTagSize(value: unknown): value is PriceTagSize {
  return value === 'large' || value === '60x40'
}

export function priceTagSheetOptions(size: PriceTagSize): PriceTagSheetOption[] {
  return PRICE_TAG_SHEETS[size]
}

export function normalizePriceTagSheet(size: PriceTagSize, sheet: unknown): PriceTagSheet {
  return PRICE_TAG_SHEETS[size].some((option) => option.value === sheet)
    ? (sheet as PriceTagSheet)
    : DEFAULT_PRICE_TAG_SHEET[size]
}

// Геометрия листа. Для сетки считаем, сколько целых ценников помещается с
// учётом полей и промежутков, — размеры не «примерные», а реальные.
export function priceTagLayout(size: PriceTagSize, sheet: unknown): PriceTagLayout {
  const safeSheet = normalizePriceTagSheet(size, sheet)

  if (size === 'large') {
    // 103 × 2 + 2 × 2 = 210 мм по ширине и 143 × 2 + 5,5 × 2 = 297 мм
    // по высоте. Поля подобраны так, чтобы четыре ценника влезли в A4
    // книжной ориентации без масштабирования.
    return {
      size,
      sheet: safeSheet,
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
    }
  }

  if (safeSheet === 'single') {
    return {
      size,
      sheet: safeSheet,
      pageWidthMm: 60,
      pageHeightMm: 40,
      tagWidthMm: 60,
      tagHeightMm: 40,
      marginXMm: 0,
      marginYMm: 0,
      gapMm: 0,
      columns: 1,
      rows: 1,
      perSheet: 1,
    }
  }

  const tagWidthMm = 60
  const tagHeightMm = 40
  const marginXMm = 5
  const marginYMm = 5
  const gapMm = 4
  const landscape = safeSheet === 'a4-landscape'
  const pageWidthMm = landscape ? 297 : 210
  const pageHeightMm = landscape ? 210 : 297
  const columns = Math.max(
    1,
    Math.floor((pageWidthMm - marginXMm * 2 + gapMm) / (tagWidthMm + gapMm)),
  )
  const rows = Math.max(
    1,
    Math.floor((pageHeightMm - marginYMm * 2 + gapMm) / (tagHeightMm + gapMm)),
  )

  return {
    size,
    sheet: safeSheet,
    pageWidthMm,
    pageHeightMm,
    tagWidthMm,
    tagHeightMm,
    marginXMm,
    marginYMm,
    gapMm,
    columns,
    rows,
    perSheet: columns * rows,
  }
}

// CSS-значение для @page. Именно оно задаёт физический размер бумаги.
export function priceTagPageSize(layout: PriceTagLayout): string {
  return `${layout.pageWidthMm}mm ${layout.pageHeightMm}mm`
}

export function priceTagPageCount(tagCount: number, perSheet: number): number {
  if (!Number.isFinite(tagCount) || tagCount <= 0) return 0
  return Math.ceil(tagCount / Math.max(1, Math.floor(perSheet)))
}

export function paginatePriceTags<T>(tags: readonly T[], perSheet: number): T[][] {
  const size = Math.max(1, Math.floor(perSheet))
  const pages: T[][] = []
  for (let index = 0; index < tags.length; index += size) {
    pages.push(tags.slice(index, index + size))
  }
  return pages
}

export function priceTagItemCount(items: readonly PriceTagJobItem[]): number {
  return items.reduce(
    (sum, item) =>
      sum +
      Math.max(1, Math.min(MAX_PRICE_TAG_COPIES, Math.trunc(Number(item.copies) || 1))),
    0,
  )
}


// Задание приходит из sessionStorage, то есть может быть испорчено или
// устареть. Приводим его к безопасному виду: неизвестные товары и лишние
// копии не должны ломать печать.
export function normalizePriceTagJob(raw: unknown): PriceTagJob | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const source = raw as Record<string, unknown>
  const size = isPriceTagSize(source.size) ? source.size : 'large'
  const sheet = normalizePriceTagSheet(size, source.sheet)
  const pointId = typeof source.pointId === 'string' ? source.pointId : null
  const pointName = typeof source.pointName === 'string' ? source.pointName : ''
  if (!Array.isArray(source.items)) return null

  const items: PriceTagJobItem[] = []
  const seen = new Set<string>()
  for (const rawItem of source.items) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
    const item = rawItem as Record<string, unknown>
    const productId = typeof item.productId === 'string' ? item.productId.trim() : ''
    if (!productId || seen.has(productId)) continue
    const copiesValue = Number(item.copies)
    const copies = Number.isFinite(copiesValue)
      ? Math.min(MAX_PRICE_TAG_COPIES, Math.max(1, Math.trunc(copiesValue)))
      : 1
    seen.add(productId)
    items.push({ productId, copies })
    if (items.length >= MAX_PRICE_TAG_ITEMS) break
  }

  if (items.length === 0) return null
  return { items, size, sheet, pointId, pointName }
}

function textLength(value: string): number {
  return Array.from(value.trim()).length
}

// Длинные названия и крупные суммы уменьшаем классами, чтобы текст оставался
// внутри физического ценника, а не обрезался на краю.
export function priceTagNameScale(size: PriceTagSize, name: string): PriceTagTextScale {
  const length = textLength(name)
  if (size === 'large') return length > 62 ? 'tiny' : length > 38 ? 'compact' : 'normal'
  return length > 56 ? 'tiny' : length > 32 ? 'compact' : 'normal'
}

export function priceTagPriceScale(size: PriceTagSize, priceText: string): PriceTagTextScale {
  const length = textLength(priceText)
  if (size === 'large') return length > 12 ? 'tiny' : length > 8 ? 'compact' : 'normal'
  return length > 13 ? 'tiny' : length > 9 ? 'compact' : 'normal'
}

