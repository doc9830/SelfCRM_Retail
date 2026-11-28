import { normalizePriceTagJob, type PriceTagJob } from '../shared/priceTags.js'

// Задание печати передаётся на отдельный экран через sessionStorage: адрес
// остаётся коротким, а обновление вкладки не теряет выбранные товары.
export const PRICE_TAG_JOB_KEY = 'selfcrm-retail:price-tag-job'

export function savePriceTagJob(job: PriceTagJob): boolean {
  try {
    sessionStorage.setItem(PRICE_TAG_JOB_KEY, JSON.stringify(job))
    return true
  } catch {
    // Приватный режим или переполненное хранилище: покажем ошибку в окне,
    // вместо перехода на пустой печатный экран.
    return false
  }
}

export function readPriceTagJob(): PriceTagJob | null {
  try {
    const raw = sessionStorage.getItem(PRICE_TAG_JOB_KEY)
    if (!raw) return null
    return normalizePriceTagJob(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}
