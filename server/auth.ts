import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { HttpError, badRequest, nowIso, normalizeLogin } from './util.js'

// Аутентификация: пароли на scrypt, сессии — случайный токен в HttpOnly-cookie.
// В базе лежит только SHA-256 от токена: утечка файла базы не даёт готовых сессий.

export const SESSION_COOKIE = 'selfcrm_retail_session'

const SCRYPT_KEY_LENGTH = 64

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, SCRYPT_KEY_LENGTH).toString('hex')
  return `scrypt$${salt}$${hash}`
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  const [, salt, hash] = parts
  const expected = Buffer.from(hash, 'hex')
  const actual = scryptSync(password, salt, SCRYPT_KEY_LENGTH)
  if (expected.length !== actual.length) return false
  return timingSafeEqual(expected, actual)
}

// Проверка для несуществующего логина: тот же scrypt, иначе по времени
// ответа можно понять, какие логины заведены в системе.
let dummyPasswordHash: string | null = null

export function verifyPasswordForMissingUser(password: string): void {
  dummyPasswordHash ??= hashPassword(randomBytes(24).toString('hex'))
  verifyPassword(password.slice(0, 200), dummyPasswordHash)
}

export function validatePassword(password: unknown): string {
  if (typeof password !== 'string') throw badRequest('Пароль обязателен')
  if (password.length < 8) throw badRequest('Пароль должен быть не короче 8 символов')
  if (password.length > 200) throw badRequest('Пароль слишком длинный')
  return password
}

// Сравнение кодов установки без утечки длины/префикса по времени.
export function tokensEqual(actual: string, expected: string): boolean {
  const left = Buffer.from(actual, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

export function validateLogin(login: unknown): string {
  if (typeof login !== 'string') throw badRequest('Логин обязателен')
  const normalized = normalizeLogin(login)
  if (!/^[a-z0-9._-]{3,32}$/.test(normalized)) {
    throw badRequest('Логин: 3–32 символа, латиница, цифры, точка, дефис или подчёркивание')
  }
  return normalized
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export interface CreatedSession {
  token: string
  expiresAt: string
}

export function createSession(db: DatabaseSync, userId: string, days = 7): CreatedSession {
  const token = randomBytes(32).toString('hex')
  const createdAt = nowIso()
  const expires = new Date(Date.now() + days * 24 * 60 * 60 * 1000)
  const expiresAt = expires.toISOString()
  db.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).run(hashToken(token), userId, createdAt, expiresAt)
  return { token, expiresAt }
}

export function findSessionUserId(db: DatabaseSync, token: string): string | null {
  if (!token) return null
  const tokenHash = hashToken(token)
  const row = db
    .prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?')
    .get(tokenHash) as { user_id: string; expires_at: string } | undefined
  if (!row) return null
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash)
    return null
  }
  return row.user_id
}

export function deleteSession(db: DatabaseSync, token: string): void {
  if (!token) return
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token))
}

// Смена пароля и блокировка пользователя закрывают все его сессии.
export function deleteUserSessions(db: DatabaseSync, userId: string, exceptToken?: string): void {
  if (exceptToken) {
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(
      userId,
      hashToken(exceptToken),
    )
    return
  }
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
}

export function pruneExpiredSessions(db: DatabaseSync): void {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowIso())
}

// ----- cookie -----

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  if (!header) return result
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (!name) continue
    try {
      result[name] = decodeURIComponent(value)
    } catch {
      result[name] = value
    }
  }
  return result
}

export function sessionCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

export function clearSessionCookie(secure: boolean): string {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0']
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

// ----- ограничение попыток входа -----
//
// Простой счётчик в памяти: перебор пароля по локальной сети должен упираться
// в задержку, а не только в сложность пароля. Перезапуск контейнера счётчик
// сбрасывает — для домашнего/офисного сервера этого достаточно.

export const MAX_ATTEMPTS = 10
export const MAX_IP_ATTEMPTS = 50
const MAX_LIMITER_ENTRIES = 10_000
const WINDOW_MS = 15 * 60 * 1000

export class LoginLimiter {
  private attempts = new Map<string, { count: number; resetAt: number }>()

  // Ограничитель живёт в памяти, поэтому карта должна иметь верхнюю границу:
  // иначе перебор с тысяч адресов/логинов сам станет способом исчерпать память.
  private prune(now: number): void {
    if (this.attempts.size < MAX_LIMITER_ENTRIES) return
    for (const [key, entry] of this.attempts) {
      if (entry.resetAt <= now) this.attempts.delete(key)
    }
    while (this.attempts.size >= MAX_LIMITER_ENTRIES) {
      const oldest = this.attempts.keys().next().value
      if (oldest === undefined) break
      this.attempts.delete(oldest)
    }
  }

  private entry(key: string) {
    const now = Date.now()
    const found = this.attempts.get(key)
    if (!found || found.resetAt < now) {
      this.prune(now)
      const fresh = { count: 0, resetAt: now + WINDOW_MS }
      this.attempts.set(key, fresh)
      return fresh
    }
    return found
  }

  check(key: string, max = MAX_ATTEMPTS): void {
    const entry = this.entry(key)
    if (entry.count >= max) {
      const minutes = Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 60000))
      throw new HttpError(429, `Слишком много попыток входа. Повторите через ${minutes} мин.`)
    }
  }

  fail(key: string): void {
    this.entry(key).count += 1
  }

  reset(key: string): void {
    this.attempts.delete(key)
  }
}
