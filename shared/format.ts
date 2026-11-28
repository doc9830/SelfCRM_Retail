// Форматирование чисел и дат — общее для интерфейса и печатных документов.
// Взято из SelfCRM (utils/format.ts), чтобы retail-версия выглядела так же.

const moneyFmt = new Intl.NumberFormat('ru-RU', {
  style: 'currency',
  currency: 'RUB',
  maximumFractionDigits: 2,
})

const dateFmt = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
})

const dateTimeFmt = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})

const dayMonthFmt = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit' })
const dayMonthYearFmt = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: '2-digit',
})

export function money(value: number): string {
  return moneyFmt.format(Number.isFinite(value) ? value : 0)
}

export function formatDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return dateFmt.format(d)
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return dateTimeFmt.format(d)
}

// Короткая дата для списков: в текущем году «19.09», в прошлых — «19.09.25».
export function formatShortDate(iso: string, now: Date = new Date()): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.getFullYear() === now.getFullYear() ? dayMonthFmt.format(d) : dayMonthYearFmt.format(d)
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

// Подпись скидки одинаковая в чеке, карточке заказа и A4-товарном чеке.
// Промокод показываем вместе с процентом, ручную скидку — процентом или
// фиксированной суммой. Так в документах не появляется «скидка 0%».
export function saleDiscountLabel(sale: {
  discountPercent: number
  discountAmount: number
  promoCode: string
}): string {
  if (sale.promoCode) {
    return `Скидка · ${sale.promoCode}${sale.discountPercent > 0 ? ` (${sale.discountPercent}%)` : ''}`
  }
  if (sale.discountPercent > 0) return `Скидка ${sale.discountPercent}%`
  if (sale.discountAmount > 0) return 'Скидка суммой'
  return 'Скидка'
}

export function plural(n: number, one: string, few: string, many: string): string {
  const abs = Math.abs(n)
  const n10 = abs % 10
  const n100 = abs % 100
  if (n10 === 1 && n100 !== 11) return one
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few
  return many
}

// Количество в документах — целое (штуки, упаковки, кг без дробей).
export function qty(value: number): string {
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(value)
}
