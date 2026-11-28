import { existsSync, mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { APP_VERSION, SCHEMA_VERSION } from '../shared/version.js'
import type {
  UpdateAction,
  UpdateAvailable,
  UpdateHistoryItem,
  UpdatePhase,
  UpdateRequestInfo,
  UpdateStatus,
} from '../shared/types.js'
import type { ServerConfig } from './env.js'
import { HttpError, badRequest, forbidden, nowIso, uid } from './util.js'

// Мост между веб-интерфейсом и host-updater. Приложение НЕ обновляет себя:
// оно только кладёт JSON-запрос в каталог request/ и читает status/.
// Сам updater живёт на хосте под root, проверяет подпись релиза и digest
// образа. Поэтому скомпрометированный контейнер не получает Docker-сокет.

const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/
const MAX_NOTES = 4000
const ACTIVE_PHASES: UpdatePhase[] = [
  'checking',
  'downloading',
  'preflight',
  'backing_up',
  'stopping',
  'migrating',
  'starting',
]

interface UpdateUser {
  id: string
  login: string
}

interface RequestPayload {
  id: string
  action: UpdateAction
  version: string
  requestedBy: string
  requestedAt: string
  appVersion: string
}

export function updatesDirectory(config: ServerConfig): string {
  return config.updatesDir || join(config.dataDir, 'updates')
}

export function updatesEnabled(config: ServerConfig): boolean {
  return config.allowUpdates === true
}

function statusFile(config: ServerConfig): string {
  return join(updatesDirectory(config), 'status', 'status.json')
}

function requestDirectory(config: ServerConfig): string {
  return join(updatesDirectory(config), 'request')
}

export function defaultUpdateStatus(config: ServerConfig): UpdateStatus {
  return {
    enabled: updatesEnabled(config),
    currentVersion: APP_VERSION,
    schemaVersion: SCHEMA_VERSION,
    phase: 'idle',
    available: null,
    targetVersion: null,
    message: '',
    progress: null,
    checkedAt: null,
    startedAt: null,
    finishedAt: null,
    error: '',
    lastRequest: null,
  }
}

function text(value: unknown, max = 500): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function version(value: unknown): string {
  const parsed = text(value, 32)
  return VERSION_RE.test(parsed) ? parsed : ''
}

function iso(value: unknown): string | null {
  const parsed = text(value, 40)
  if (!parsed) return null
  const time = Date.parse(parsed)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

function num(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.min(max, Math.max(min, Math.round(value)))
}

function available(value: unknown): UpdateAvailable | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const source = value as Record<string, unknown>
  const parsedVersion = version(source.version)
  if (!parsedVersion) return null
  return {
    version: parsedVersion,
    publishedAt: iso(source.publishedAt) ?? '',
    minVersion: version(source.minVersion),
    notes: text(source.notes, MAX_NOTES),
    releaseUrl: text(source.releaseUrl, 500),
  }
}

function lastRequest(value: unknown): UpdateRequestInfo | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const source = value as Record<string, unknown>
  const action = source.action === 'update' ? 'update' : source.action === 'check' ? 'check' : ''
  if (!action) return null
  return {
    action,
    version: version(source.version),
    requestedBy: text(source.requestedBy, 100),
    requestedAt: iso(source.requestedAt) ?? '',
  }
}

// Читаем только известные поля. status.json пишет root-updater, но даже его
// содержимое не должно превращаться в произвольный HTML или команду.
export function readUpdateStatus(config: ServerConfig): UpdateStatus {
  const base = defaultUpdateStatus(config)
  if (!updatesEnabled(config)) return base
  try {
    const raw = readFileSync(statusFile(config), 'utf8')
    if (raw.length > 64 * 1024) return base
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base
    const source = parsed as Record<string, unknown>
    const phase = typeof source.phase === 'string' && (
      [
        'idle',
        'checking',
        'available',
        'downloading',
        'preflight',
        'backing_up',
        'stopping',
        'migrating',
        'starting',
        'done',
        'failed',
        'rolled_back',
      ] as string[]
    ).includes(source.phase)
      ? (source.phase as UpdatePhase)
      : base.phase
    return {
      ...base,
      phase,
      currentVersion: version(source.currentVersion) || base.currentVersion,
      available: available(source.available),
      targetVersion: version(source.targetVersion) || null,
      message: text(source.message, 1000),
      progress: num(source.progress, 0, 100),
      checkedAt: iso(source.checkedAt),
      startedAt: iso(source.startedAt),
      finishedAt: iso(source.finishedAt),
      error: text(source.error, 1000),
      lastRequest: lastRequest(source.lastRequest),
    }
  } catch {
    // Нет файла, нет прав или битый JSON — для интерфейса это просто
    // «обновлений пока нет», а не ошибка всего приложения.
    return base
  }
}

function assertFreeSpace(config: ServerConfig): void {
  if (!config.updateMinFreeMb || config.updateMinFreeMb <= 0) return
  try {
    const stats = statfsSync(config.dataDir)
    const freeMb = (Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024)
    if (Number.isFinite(freeMb) && freeMb < config.updateMinFreeMb) {
      throw new HttpError(
        409,
        `Недостаточно свободного места для обновления: ${Math.floor(freeMb)} МБ, нужно не меньше ${config.updateMinFreeMb} МБ.`,
      )
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    // statfs может быть недоступен на экзотической ФС — не блокируем из-за
    // самой проверки, updater повторит её на хосте.
  }
}

function assertCanStart(db: DatabaseSync, config: ServerConfig, status: UpdateStatus): void {
  if (!updatesEnabled(config)) {
    throw forbidden(
      'Автообновление выключено. Включите SELCRM_ALLOW_UPDATES=1 после установки host-updater.',
    )
  }
  if (ACTIVE_PHASES.includes(status.phase)) {
    throw new HttpError(409, 'Обновление уже выполняется. Дождитесь завершения.')
  }
  const shift = db.prepare("SELECT COUNT(*) AS count FROM cash_shifts WHERE status = 'open'").get() as
    | { count: number }
    | undefined
  if (Number(shift?.count ?? 0) > 0) {
    throw new HttpError(
      409,
      'Есть открытая кассовая смена. Закройте смены на всех точках — обновление перезапустит сервер.',
    )
  }
  const receipts = db
    .prepare("SELECT COUNT(*) AS count FROM fiscal_receipts WHERE status IN ('queued', 'retry')")
    .get() as { count: number } | undefined
  if (Number(receipts?.count ?? 0) > 0) {
    throw new HttpError(
      409,
      'В очереди ККТ есть непроведённые чеки. Дождитесь их печати или закройте вручную.',
    )
  }
  assertFreeSpace(config)
}

function writeRequest(config: ServerConfig, payload: RequestPayload): void {
  const dir = requestDirectory(config)
  mkdirSync(dir, { recursive: true })
  const name = `${payload.id}.json`
  const target = join(dir, name)
  const temporary = join(dir, `.${name}.tmp`)
  writeFileSync(temporary, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
  renameSync(temporary, target)
}

function recordEvent(
  db: DatabaseSync,
  user: UpdateUser,
  action: UpdateAction,
  targetVersion: string,
  result: string,
  message: string,
): void {
  db.prepare(
    'INSERT INTO update_events (id, user_id, action, version, result, message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(uid(), user.id, action, targetVersion, result, message, nowIso())
}

export function requestUpdateCheck(
  db: DatabaseSync,
  config: ServerConfig,
  user: UpdateUser,
): UpdateStatus {
  if (!updatesEnabled(config)) {
    throw forbidden('Автообновление выключено на этом сервере.')
  }
  const status = readUpdateStatus(config)
  if (ACTIVE_PHASES.includes(status.phase)) {
    throw new HttpError(409, 'Обновление уже выполняется. Дождитесь завершения.')
  }
  const payload: RequestPayload = {
    id: uid(),
    action: 'check',
    version: '',
    requestedBy: user.login,
    requestedAt: nowIso(),
    appVersion: APP_VERSION,
  }
  writeRequest(config, payload)
  recordEvent(db, user, 'check', '', 'requested', 'Запрошена проверка обновлений')
  return {
    ...status,
    phase: 'checking',
    message: 'Запрос на проверку обновлений отправлен.',
    lastRequest: {
      action: 'check',
      version: '',
      requestedBy: payload.requestedBy,
      requestedAt: payload.requestedAt,
    },
  }
}

export function startUpdate(
  db: DatabaseSync,
  config: ServerConfig,
  user: UpdateUser,
  requestedVersion: unknown,
): UpdateStatus {
  const status = readUpdateStatus(config)
  assertCanStart(db, config, status)
  const target = version(requestedVersion)
  if (requestedVersion !== undefined && requestedVersion !== null && String(requestedVersion).trim() && !target) {
    throw badRequest('Версия обновления должна быть в формате 1.2.3')
  }
  if (target && target === APP_VERSION) {
    throw badRequest('Эта версия уже установлена')
  }
  const payload: RequestPayload = {
    id: uid(),
    action: 'update',
    version: target,
    requestedBy: user.login,
    requestedAt: nowIso(),
    appVersion: APP_VERSION,
  }
  writeRequest(config, payload)
  recordEvent(
    db,
    user,
    'update',
    target || 'latest',
    'requested',
    'Администратор запустил обновление',
  )
  return {
    ...status,
    phase: 'downloading',
    targetVersion: target || null,
    message: 'Запрос на обновление отправлен. Сервер перезапустится автоматически.',
    progress: 0,
    lastRequest: {
      action: 'update',
      version: target,
      requestedBy: payload.requestedBy,
      requestedAt: payload.requestedAt,
    },
  }
}

export function listUpdateEvents(db: DatabaseSync, limit = 50): UpdateHistoryItem[] {
  const rows = db
    .prepare(
      `SELECT e.id, e.action, e.version, e.result, e.message, e.created_at AS createdAt,
              COALESCE(u.name, '') AS userName
         FROM update_events e
         LEFT JOIN users u ON u.id = e.user_id
        ORDER BY e.created_at DESC
        LIMIT ?`,
    )
    .all(Math.min(Math.max(Math.trunc(limit), 1), 200)) as Array<{
    id: string
    action: string
    version: string
    result: string
    message: string
    createdAt: string
    userName: string
  }>
  return rows.map((row) => ({
    id: row.id,
    action: row.action === 'update' ? 'update' : 'check',
    version: row.version,
    result: row.result,
    message: row.message,
    userName: row.userName,
    createdAt: row.createdAt,
  }))
}

// Проверка для health/version: каталог может быть смонтирован, но статус
// ещё не создан. Наружу отдаём только версию и сам факт включённости.
export function versionInfo(config: ServerConfig): {
  version: string
  schemaVersion: number
  updateEnabled: boolean
} {
  return {
    version: APP_VERSION,
    schemaVersion: SCHEMA_VERSION,
    updateEnabled: updatesEnabled(config) && existsSync(updatesDirectory(config)),
  }
}
