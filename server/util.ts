import { randomUUID } from 'node:crypto'

// Ошибка с HTTP-кодом: её текст показывается пользователю как есть,
// поэтому сообщения пишутся человеческим языком и по-русски.
export class HttpError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'HttpError'
  }
}

export function badRequest(message: string): HttpError {
  return new HttpError(400, message)
}

export function forbidden(message = 'Недостаточно прав'): HttpError {
  return new HttpError(403, message)
}

export function notFound(message = 'Не найдено'): HttpError {
  return new HttpError(404, message)
}

export function uid(): string {
  return randomUUID()
}

export function nowIso(): string {
  return new Date().toISOString()
}

// Логин хранится в нижнем регистре: «Admin» и «admin» — один пользователь.
export function normalizeLogin(login: string): string {
  return login.trim().toLowerCase()
}

export function requireString(value: unknown, field: string, maxLength = 200): string {
  if (typeof value !== 'string') throw badRequest(`Поле «${field}» обязательно`)
  const trimmed = value.trim()
  if (!trimmed) throw badRequest(`Поле «${field}» обязательно`)
  if (trimmed.length > maxLength) throw badRequest(`Поле «${field}»: не больше ${maxLength} символов`)
  return trimmed
}

export function optionalString(value: unknown, maxLength = 500): string {
  if (value === null || value === undefined) return ''
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, maxLength)
}

// Количество в складских документах — целое положительное число.
export function requirePositiveInt(value: unknown, field: string): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) throw badRequest(`Поле «${field}» должно быть числом`)
  const int = Math.trunc(num)
  if (int <= 0) throw badRequest(`Поле «${field}» должно быть больше нуля`)
  if (int > 10_000_000) throw badRequest(`Поле «${field}»: слишком большое значение`)
  return int
}

export function requireNonNegativeInt(value: unknown, field: string): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) throw badRequest(`Поле «${field}» должно быть числом`)
  const int = Math.trunc(num)
  if (int < 0) throw badRequest(`Поле «${field}» не может быть отрицательным`)
  if (int > 10_000_000) throw badRequest(`Поле «${field}»: слишком большое значение`)
  return int
}

export function requireMoney(value: unknown, field: string): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num) || num < 0) throw badRequest(`Поле «${field}»: укажите сумму`)
  if (num > 1_000_000_000) throw badRequest(`Поле «${field}»: слишком большое значение`)
  return Math.round((num + Number.EPSILON) * 100) / 100
}

export function asBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true'
}
