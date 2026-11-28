import type { NextFunction, Request, Response } from 'express'
import type { DatabaseSync } from 'node:sqlite'
import { nowIso, uid } from './util.js'

const MAX_DETAILS = 16_000
const MAX_TEXT = 300
const SECRET_KEY = /pass(word)?|token|secret|authorization|cookie|api[_-]?key|private[_-]?key/i

export interface AuditEntry {
  userId?: string | null
  userLogin?: string
  pointId?: string | null
  action: string
  entity?: string
  entityId?: string
  result?: 'success' | 'failure'
  ip?: string
  userAgent?: string
  details?: unknown
}

export interface AuditRecord {
  id: string
  userId: string | null
  userLogin: string
  pointId: string | null
  pointName: string
  action: string
  entity: string
  entityId: string
  result: string
  ip: string
  userAgent: string
  details: string
  createdAt: string
}

export interface AuditOptions {
  actions: string[]
  users: Array<{ id: string; login: string; name: string }>
  points: Array<{ id: string; name: string }>
}

export interface AuditQuery {
  page: number
  pageSize: number
  action?: string
  entity?: string
  result?: string
  userId?: string
  pointId?: string
  search?: string
  from?: string
  to?: string
}

type MutableAudit = Partial<AuditEntry> & { message?: string }

function cleanValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[обрезано]'
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') return value.length > 1000 ? `${value.slice(0, 1000)}…` : value
  if (Buffer.isBuffer(value)) return `[двоичные данные, ${value.length} байт]`
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => cleanValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(key)) {
        result[key] = '[скрыто]'
      } else {
        result[key] = cleanValue(item, depth + 1)
      }
    }
    return result
  }
  return String(value)
}

function safeDetails(value: unknown): string {
  try {
    const json = JSON.stringify(cleanValue(value))
    return json.length > MAX_DETAILS ? `${json.slice(0, MAX_DETAILS)}…` : json
  } catch {
    return '{}'
  }
}

function clip(value: unknown, limit = MAX_TEXT): string {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}

/** Записывает событие аудита. Ошибка записи не должна ломать основной запрос. */
export function writeAudit(db: DatabaseSync, entry: AuditEntry): void {
  try {
    db.prepare(
      `INSERT INTO audit_log
        (id, user_id, user_login, point_id, action, entity, entity_id, result, ip, user_agent, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      uid(),
      entry.userId ?? null,
      clip(entry.userLogin),
      entry.pointId ?? null,
      clip(entry.action, 120) || 'unknown',
      clip(entry.entity, 80),
      clip(entry.entityId, 120),
      entry.result === 'failure' ? 'failure' : 'success',
      clip(entry.ip),
      clip(entry.userAgent),
      safeDetails(entry.details ?? {}),
      nowIso(),
    )
  } catch (error) {
    console.error('[audit] не удалось записать событие', error)
  }
}

/** Человеческое имя действия по методу и маршруту. */
export function auditAction(method: string, path: string): string {
  const m = method.toUpperCase()
  const p = path.replace(/\/+$/, '') || '/'
  const map: Array<[RegExp, string]> = [
    [/^\/auth\/login$/, 'auth.login'],
    [/^\/auth\/logout$/, 'auth.logout'],
    [/^\/auth\/password$/, 'auth.password'],
    [/^\/setup$/, 'setup'],
    [/^\/update\/check$/, 'update.check'],
    [/^\/update\/start$/, 'update.start'],
    [/^\/products\/revaluation$/, 'product.revaluation'],
    [/^\/products\/?$/, 'product.create'],
    [/^\/products\/[^/]+$/, 'product.update'],
    [/^\/imports\/preview$/, 'import.preview'],
    [/^\/imports\/[^/]+\/apply$/, 'import.apply'],
    [/^\/stock\/products$/, 'stock.product.create'],
    [/^\/backup\/restore$/, 'backup.restore'],
    [/^\/documents\/?$/, 'document.create'],
    [/^\/sales\/[^/]+\/payments(?:\/[^/]+)?$/, m === 'DELETE' ? 'sale.payment.delete' : 'sale.payment'],
    [/^\/sales\/[^/]+\/preorder$/, 'sale.preorder'],
    [/^\/sales\/[^/]+\/returns$/, 'sale.return'],
    [/^\/sales\/[^/]+\/fulfill$/, 'sale.fulfill'],
    [/^\/sales\/[^/]+$/, m === 'DELETE' ? 'sale.delete' : 'sale.update'],
    [/^\/sales\/?$/, 'sale.create'],
    [/^\/transfers\/[^/]+\/ship$/, 'transfer.ship'],
    [/^\/transfers\/[^/]+\/confirm$/, 'transfer.confirm'],
    [/^\/transfers\/[^/]+\/cancel$/, 'transfer.cancel'],
    [/^\/transfers\/?$/, 'transfer.create'],
    [/^\/cash\/shifts\/open$/, 'shift.open'],
    [/^\/cash\/shifts\/[^/]+\/close$/, 'shift.close'],
    [/^\/cash\/.*\/operations$/, 'cash.operation'],
    [/^\/promo-codes\/[^/]+$/, m === 'DELETE' ? 'promo.delete' : 'promo.update'],
    [/^\/promo-codes\/?$/, 'promo.create'],
    [/^\/customers\/[^/]+$/, 'customer.update'],
    [/^\/customers\/?$/, 'customer.create'],
    [/^\/users\/[^/]+$/, m === 'DELETE' ? 'user.delete' : 'user.update'],
    [/^\/users\/?$/, 'user.create'],
    [/^\/points\/[^/]+$/, 'point.update'],
    [/^\/points\/?$/, 'point.create'],
    [/^\/company$/, 'settings.company'],
    [/^\/settings$/, 'settings.update'],
    [/^\/fiscal\/devices\/[^/]+\/test$/, 'fiscal.test'],
    [/^\/fiscal\/devices\/[^/]+$/, m === 'DELETE' ? 'fiscal.device.delete' : 'fiscal.device.update'],
    [/^\/fiscal\/devices\/?$/, 'fiscal.device.create'],
    [/^\/fiscal\/receipts\/[^/]+\/(retry|copy|printed|skip)$/, 'fiscal.receipt'],
    [/^\/fiscal\/queue\/process$/, 'fiscal.queue'],
  ]
  for (const [pattern, action] of map) {
    if (pattern.test(p)) return action
  }
  return 'api.mutation'
}

function entityFromPath(path: string): { entity: string; entityId: string } {
  const parts = path.split('/').filter(Boolean)
  if (parts[0] === 'auth' || parts[0] === 'setup' || parts[0] === 'update') {
    return { entity: parts[0], entityId: '' }
  }
  if (parts[0] === 'stock' && parts[1] === 'products') return { entity: 'product', entityId: '' }
  if (parts[0] === 'cash') return { entity: 'cash', entityId: parts[2] ?? '' }
  if (parts[0] === 'fiscal') return { entity: 'fiscal', entityId: parts[2] ?? '' }
  const names: Record<string, string> = {
    products: 'product',
    sales: 'sale',
    documents: 'document',
    customers: 'customer',
    users: 'user',
    points: 'point',
    transfers: 'transfer',
    imports: 'import',
    'promo-codes': 'promo',
  }
  return { entity: names[parts[0]] ?? parts[0] ?? '', entityId: parts[1] ?? '' }
}

function requestPoint(req: Request, body: unknown): string | null {
  const header = req.get('x-point-id')
  if (header) return header
  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) {
    const value = (body as Record<string, unknown>).pointId
    if (typeof value === 'string' && value) return value
  }
  return null
}

/** Аудит всех изменяющих API-запросов после cookie-auth. */
export function auditMiddleware(db: DatabaseSync) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next()
      return
    }

    let responseId = ''
    const originalJson = res.json.bind(res)
    // Создающие маршруты не имеют :id в URL. Запоминаем id из ответа,
    // чтобы журнал связывал запись с созданным объектом.
    res.json = ((payload: unknown) => {
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const id = (payload as Record<string, unknown>).id
        if (typeof id === 'string') responseId = id
      }
      return originalJson(payload as never)
    }) as Response['json']

    res.on('finish', () => {
      const override = (res.locals.audit ?? {}) as MutableAudit
      const overrideDetails =
        override.details && typeof override.details === 'object' && !Array.isArray(override.details)
          ? (override.details as Record<string, unknown>)
          : {}
      const body = req.body
      const path = req.path || req.originalUrl.split('?')[0] || '/'
      const fallback = entityFromPath(path)
      const login =
        path === '/auth/login' && body && typeof body === 'object' && !Buffer.isBuffer(body)
          ? (body as Record<string, unknown>).login
          : undefined
      const action = override.action ?? auditAction(req.method, path)
      const success = res.statusCode < 400
      writeAudit(db, {
        userId: override.userId ?? req.user?.id ?? null,
        userLogin:
          override.userLogin ?? req.user?.login ?? (typeof login === 'string' ? login.slice(0, 120) : ''),
        pointId: override.pointId ?? requestPoint(req, body),
        action,
        entity: override.entity ?? fallback.entity,
        entityId: override.entityId ?? (req.params?.id || responseId || fallback.entityId),
        result: override.result ?? (success ? 'success' : 'failure'),
        ip: req.ip || req.socket.remoteAddress || '',
        userAgent: req.get('user-agent') || '',
        details: {
          ...overrideDetails,
          method: req.method,
          path,
          status: res.statusCode,
          query: req.query,
          body: Buffer.isBuffer(body) ? `[двоичные данные, ${body.length} байт]` : body,
          message: override.message ?? res.locals.auditMessage ?? '',
        },
      })
    })
    next()
  }
}

export function queryAudit(db: DatabaseSync, query: AuditQuery): {
  items: AuditRecord[]
  total: number
} {
  const where: string[] = []
  const params: Array<string | number> = []
  const add = (sql: string, value: string | number): void => {
    where.push(sql)
    params.push(value)
  }
  if (query.action) add('a.action = ?', query.action)
  if (query.entity) add('a.entity = ?', query.entity)
  if (query.result) add('a.result = ?', query.result)
  if (query.userId) add('a.user_id = ?', query.userId)
  if (query.pointId) add('a.point_id = ?', query.pointId)
  if (query.from) add('a.created_at >= ?', query.from)
  if (query.to) add('a.created_at <= ?', query.to)
  if (query.search) {
    const value = `%${query.search}%`
    where.push('(a.user_login LIKE ? OR a.action LIKE ? OR a.entity LIKE ? OR a.entity_id LIKE ? OR a.details LIKE ?)')
    params.push(value, value, value, value, value)
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const total = Number(
    (db.prepare(`SELECT COUNT(*) AS n FROM audit_log a ${clause}`).get(...params) as { n: number }).n,
  )
  const rows = db
    .prepare(
      `SELECT a.id, a.user_id AS userId, a.user_login AS userLogin, a.point_id AS pointId,
              COALESCE(p.name, '') AS pointName, a.action, a.entity, a.entity_id AS entityId,
              a.result, a.ip, a.user_agent AS userAgent, a.details, a.created_at AS createdAt
       FROM audit_log a LEFT JOIN points p ON p.id = a.point_id
       ${clause}
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, query.pageSize, (query.page - 1) * query.pageSize) as unknown as AuditRecord[]
  return { items: rows, total }
}

export function auditOptions(db: DatabaseSync): AuditOptions {
  const actions = (
    db.prepare('SELECT DISTINCT action FROM audit_log ORDER BY action').all() as Array<{ action: string }>
  ).map((row) => row.action)
  const users = db
    .prepare('SELECT id, login, name FROM users ORDER BY name, login')
    .all() as unknown as AuditOptions['users']
  const points = db.prepare('SELECT id, name FROM points ORDER BY name').all() as unknown as AuditOptions['points']
  return { actions, users, points }
}

export function pruneAudit(db: DatabaseSync, days = 365): number {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  const result = db.prepare('DELETE FROM audit_log WHERE created_at < ?').run(cutoff)
  return Number(result.changes)
}
