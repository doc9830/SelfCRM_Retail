import { networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'

// Настройки читаются из окружения, чтобы один и тот же образ работал
// и в docker compose, и при локальном запуске без контейнера.

export interface ServerConfig {
  port: number
  host: string
  // Каталог с файлом базы: в Docker это том, снаружи — обычная папка data.
  dataDir: string
  dbFile: string
  // Флаг Secure для cookie включают, когда сайт открывают по HTTPS
  // (например, за обратным прокси). По http он сломал бы вход.
  secureCookie: boolean
  // HTTPS включается, когда заданы сертификат и ключ. Он нужен не «для
  // красоты»: Chrome 142+ (Local Network Access) разрешает запросы со
  // страницы к 127.0.0.1 только из защищённого контекста, поэтому без HTTPS
  // печать на ККТ из браузера не работает. Порт остаётся один (PORT): с TLS
  // он становится HTTPS, без TLS — обычным HTTP.
  tls: TlsConfig | null
  // Дополнительный HTTP-порт только для healthcheck контейнера: по HTTPS
  // проверить живость изнутри нельзя (сертификат выписан на домен, а не на
  // 127.0.0.1). 0 — слушатель выключен.
  healthPort: number
  // Автоматические резервные копии: каталог, период и сколько архивов хранить.
  backupDir: string
  backupIntervalHours: number
  backupKeep: number
  // Код первичной установки. Если не задан, сервер генерирует его при первом
  // запуске и печатает в лог: так открытый в интернет экземпляр нельзя
  // «занять» первым же посетителем мастера настройки.
  setupToken?: string | null
  // Обновления разрешены только явно. По умолчанию приложение ничего не
  // пишет в каталог запросов и не показывает кнопку установки.
  allowUpdates?: boolean
  // Каталог обмена с host-updater: request/ пишет приложение, status/ читает.
  // В Docker сюда монтируется отдельный том, не /data.
  updatesDir?: string
  // Минимум свободного места (МБ) для запуска обновления. Проверяется и в
  // приложении, и в updater перед остановкой контейнера.
  updateMinFreeMb?: number
}

export interface TlsConfig {
  certFile: string
  keyFile: string
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

function portNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 && parsed < 65536 ? Math.trunc(parsed) : fallback
}

// HTTPS только при наличии обоих файлов: половинчатая настройка опаснее
// выключенной, поэтому без ключа или без сертификата режим не включается.
function readTls(env: NodeJS.ProcessEnv): TlsConfig | null {
  const certFile = env.TLS_CERT_FILE?.trim()
  const keyFile = env.TLS_KEY_FILE?.trim()
  if (!certFile || !keyFile) return null
  return {
    certFile: resolve(certFile),
    keyFile: resolve(keyFile),
  }
}

function readHealthPort(env: NodeJS.ProcessEnv, mainPort: number): number {
  const parsed = Number(env.SELCRM_HEALTH_PORT ?? 0)
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 65536) return 0
  const port = Math.trunc(parsed)
  return port === mainPort ? 0 : port
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const dataDir = resolve(env.SELCRM_DATA_DIR?.trim() || 'data')
  const port = portNumber(env.PORT, 3000)
  const tls = readTls(env)
  const dbFile = env.SELCRM_DB_FILE?.trim()
    ? resolve(env.SELCRM_DB_FILE.trim())
    : join(dataDir, 'selfcrm-retail.db')
  // При включённом HTTPS cookie по умолчанию помечается Secure: иначе браузер
  // отправит её и по открытому http, а это лишний риск. Явное значение
  // SELCRM_SECURE_COOKIE по-прежнему главнее — на случай нестандартных схем.
  const secureCookie = env.SELCRM_SECURE_COOKIE === undefined || env.SELCRM_SECURE_COOKIE === ''
    ? tls !== null
    : ['1', 'true', 'yes'].includes(env.SELCRM_SECURE_COOKIE.toLowerCase())
  return {
    port,
    host: env.HOST?.trim() || '0.0.0.0',
    dataDir,
    dbFile,
    secureCookie,
    tls,
    healthPort: readHealthPort(env, port),
    backupDir: env.SELCRM_BACKUP_DIR?.trim()
      ? resolve(env.SELCRM_BACKUP_DIR.trim())
      : join(dataDir, 'backups'),
    backupIntervalHours: positiveNumber(env.SELCRM_BACKUP_INTERVAL_HOURS, 24),
    backupKeep: Math.trunc(positiveNumber(env.SELCRM_BACKUP_KEEP, 7)),
    setupToken: env.SELCRM_SETUP_TOKEN?.trim() || null,
    allowUpdates: ['1', 'true', 'yes'].includes(
      (env.SELCRM_ALLOW_UPDATES ?? '').trim().toLowerCase(),
    ),
    updatesDir: env.SELCRM_UPDATES_DIR?.trim() ? resolve(env.SELCRM_UPDATES_DIR.trim()) : undefined,
    updateMinFreeMb: Math.trunc(positiveNumber(env.SELCRM_UPDATE_MIN_FREE_MB, 512)),
  }
}

// Адреса в локальной сети: их показывает сервер при запуске, чтобы
// администратор сразу открыл интерфейс с другого компьютера.
export function lanAddresses(): string[] {
  const result: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) result.push(item.address)
    }
  }
  return result
}
