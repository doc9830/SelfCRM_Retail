import type { DatabaseSync } from 'node:sqlite'
import type { PromoCode } from '../shared/types.js'
import { HttpError, badRequest, notFound, nowIso, uid } from './util.js'

// Промокоды создаёт администратор. Скидка по коду — целое число процентов
// от 1 до 10; в заказе сохраняется снимок процента, поэтому позже код можно
// изменить или отключить, а старые чеки останутся прежними.

type Row = Record<string, unknown>

const str = (value: unknown): string => (value === null || value === undefined ? '' : String(value))
const num = (value: unknown): number => {
  const result = Number(value)
  return Number.isFinite(result) ? result : 0
}

export const PROMO_MIN_PERCENT = 1
export const PROMO_MAX_PERCENT = 10

// Код хранится в верхнем регистре: «sale10» и «SALE10» — один промокод.
// Допускаем латиницу, кириллицу, цифры, дефис и подчёркивание.
export function normalizePromoCode(value: unknown): string {
  if (typeof value !== 'string') return ''
  const code = value.trim().toUpperCase()
  if (!/^[A-ZА-ЯЁ0-9_-]{2,32}$/.test(code)) {
    throw badRequest('Промокод: 2–32 символа — буквы, цифры, дефис или подчёркивание')
  }
  return code
}

export function requirePromoPercent(value: unknown): number {
  const percent = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(percent) || percent < PROMO_MIN_PERCENT || percent > PROMO_MAX_PERCENT) {
    throw badRequest(`Скидка по промокоду — целое число от ${PROMO_MIN_PERCENT} до ${PROMO_MAX_PERCENT}%`)
  }
  return percent
}

function mapPromoRow(row: Row): PromoCode {
  return {
    id: str(row.id),
    code: str(row.code),
    percent: num(row.percent),
    active: num(row.active) === 1,
    createdAt: str(row.created_at),
  }
}

export function listPromoCodes(db: DatabaseSync): PromoCode[] {
  const rows = db.prepare('SELECT * FROM promo_codes ORDER BY created_at DESC').all() as Row[]
  return rows.map(mapPromoRow)
}

export function getPromoCode(db: DatabaseSync, id: string): PromoCode | null {
  const row = db.prepare('SELECT * FROM promo_codes WHERE id = ?').get(id) as Row | undefined
  return row ? mapPromoRow(row) : null
}

// Поиск по коду без учёта регистра. Для кассы нужен только действующий код.
export function findPromoCode(db: DatabaseSync, code: string, onlyActive = false): PromoCode | null {
  const normalized = String(code ?? '').trim().toUpperCase()
  if (!normalized) return null
  const row = db
    .prepare(`SELECT * FROM promo_codes WHERE code = ?${onlyActive ? ' AND active = 1' : ''}`)
    .get(normalized) as Row | undefined
  return row ? mapPromoRow(row) : null
}

export interface PromoCodeInput {
  code: unknown
  percent: unknown
  active?: unknown
}

export function createPromoCode(db: DatabaseSync, input: PromoCodeInput): PromoCode {
  const code = normalizePromoCode(input.code)
  const percent = requirePromoPercent(input.percent)
  if (findPromoCode(db, code)) throw new HttpError(409, 'Такой промокод уже есть')
  const id = uid()
  const createdAt = nowIso()
  const active = typeof input.active === 'boolean' ? input.active : true
  db.prepare(
    'INSERT INTO promo_codes (id, code, percent, active, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, code, percent, active ? 1 : 0, createdAt)
  return { id, code, percent, active, createdAt }
}

export interface PromoCodePatch {
  code?: unknown
  percent?: unknown
  active?: unknown
}

export function updatePromoCode(
  db: DatabaseSync,
  id: string,
  patch: PromoCodePatch,
): PromoCode {
  const current = getPromoCode(db, id)
  if (!current) throw notFound('Промокод не найден')
  const code = patch.code === undefined ? current.code : normalizePromoCode(patch.code)
  const percent = patch.percent === undefined ? current.percent : requirePromoPercent(patch.percent)
  const active = typeof patch.active === 'boolean' ? patch.active : current.active
  if (code !== current.code) {
    const existing = findPromoCode(db, code)
    if (existing && existing.id !== id) throw new HttpError(409, 'Такой промокод уже есть')
  }
  db.prepare('UPDATE promo_codes SET code = ?, percent = ?, active = ? WHERE id = ?').run(
    code,
    percent,
    active ? 1 : 0,
    id,
  )
  return { ...current, code, percent, active }
}

export function deletePromoCode(db: DatabaseSync, id: string): void {
  const result = db.prepare('DELETE FROM promo_codes WHERE id = ?').run(id)
  if (Number(result.changes) === 0) throw notFound('Промокод не найден')
}
