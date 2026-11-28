import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { Server as HttpServer } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createApiRouter } from './api.js'
import { LoginLimiter, pruneExpiredSessions } from './auth.js'
import { startBackupScheduler } from './backup.js'
import { pruneAudit } from './audit.js'
import { openDatabaseHandle } from './db.js'
import { pruneImports } from './imports.js'
import { lanAddresses, loadConfig } from './env.js'
import { securityHeaders } from './security.js'
import { isInitialized, setupFromEnv } from './setup.js'

// Точка входа сервера: один процесс отдаёт и API, и собранный клиент.
// Никакого отдельного веб-сервера и обратного прокси для установки не нужно.

const here = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(here, '../..')
const clientDir = resolve(process.env.SELCRM_CLIENT_DIR?.trim() || join(projectRoot, 'dist'))

const config = loadConfig()
const dbHandle = openDatabaseHandle(config.dbFile)
const db = dbHandle.db
pruneExpiredSessions(db)
pruneAudit(db)
pruneImports(db)
setInterval(() => pruneAudit(db), 24 * 60 * 60 * 1000).unref()
setInterval(() => pruneImports(db), 24 * 60 * 60 * 1000).unref()

// Установку можно пройти и без веб-мастера: docker run -e SELCRM_ADMIN_LOGIN ... 
try {
  const created = setupFromEnv(db, process.env)
  if (created) {
    console.log(`[setup] создан администратор «${created.login}» из переменных окружения`)
  }
} catch (error) {
  console.error('[setup] не удалось выполнить установку из окружения:', error)
}

// Пока администратора нет, мастер настройки защищён одноразовым кодом.
// Если код не задан в SELCRM_SETUP_TOKEN, генерируем его сами и печатаем
// в лог: открытый в интернет экземпляр нельзя занять первым запросом.
if (!isInitialized(db) && !config.setupToken) {
  config.setupToken = randomBytes(16).toString('hex')
  console.log('')
  console.log('  ⚠  Первичная установка ещё не выполнена.')
  console.log(`  Код установки: ${config.setupToken}`)
  console.log('  Введите его в мастере настройки. Код действует до создания администратора.')
  console.log('')
}

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', 'loopback')
// Только строковые query-параметры: вложенные объекты в query приложению
// не нужны, а лишний парсер — лишняя поверхность атаки.
app.set('query parser', 'simple')
// JSON экранирует <, > и &: даже если ответ попадёт в HTML-контекст,
// это не превратится в исполняемый тег.
app.set('json escape', true)

app.use(securityHeaders(config))

// API зависит от X-Point-Id: остатки, заказы и смена меняются при
// переключении точки. Без запрета кеша браузер может вернуть ответ старой
// точки на тот же URL, поэтому данные «не обновляются».
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
  res.setHeader('Pragma', 'no-cache')
  next()
})

app.use(
  '/api',
  createApiRouter({
    db,
    config,
    limiter: new LoginLimiter(),
    replaceDatabase: (next) => {
      dbHandle.swap(next)
    },
  }),
)

if (existsSync(join(clientDir, 'index.html'))) {
  // Собранный клиент: файлы с хешем в имени кешируются надолго,
  // index.html — нет, иначе после обновления останется старая версия.
  app.use(
    express.static(clientDir, {
      index: false,
      setHeaders: (res, path) => {
        if (path.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache')
      },
    }),
  )
  app.get('*', (req, res, next) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) return next()
    // SPA-вход всегда должен быть свежим: иначе после обновления приложения
    // браузер может открыть старый index.html и старые JS-файлы.
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
    res.setHeader('Pragma', 'no-cache')
    res.sendFile(join(clientDir, 'index.html'))
  })
} else {
  app.get('/', (_req, res) => {
    res
      .status(503)
      .type('text/plain; charset=utf-8')
      .send('Клиент не собран: выполните npm run build или используйте образ из docker compose.')
  })
}

app.use((_req, res) => {
  res.status(404).json({ error: 'Не найдено' })
})

const stopBackupScheduler = startBackupScheduler(db, {
  dir: config.backupDir,
  intervalHours: config.backupIntervalHours,
  keep: config.backupKeep,
})

// Основной слушатель. Если задан сертификат, тот же порт отдаёт HTTPS: для
// браузерной печати это обязательно, потому что Chrome 142+ (Local Network
// Access) пускает запросы со страницы к 127.0.0.1 только из защищённого
// контекста. Без сертификата поведение прежнее — обычный HTTP.
let server: HttpsServer | HttpServer
if (config.tls) {
  const { certFile, keyFile } = config.tls
  server = createHttpsServer(
    { cert: readFileSync(certFile), key: readFileSync(keyFile) },
    app,
  )
  server.listen(config.port, config.host, () => {
    console.log('')
    console.log('  SelfCRM Retail запущен (HTTPS)')
    console.log(`  локально:  https://localhost:${config.port}`)
    for (const address of lanAddresses()) {
      console.log(`  в сети:    https://${address}:${config.port}`)
    }
    console.log(`  сертификат: ${certFile}`)
    console.log(`  база:      ${config.dbFile}`)
    console.log(`  бэкапы:    ${config.backupDir} (каждые ${config.backupIntervalHours} ч, хранить ${config.backupKeep})`)
    console.log('')
  })
} else {
  server = app.listen(config.port, config.host, () => {
    const addresses = lanAddresses()
    console.log('')
    console.log('  SelfCRM Retail запущен')
    console.log(`  локально:  http://localhost:${config.port}`)
    for (const address of addresses) {
      console.log(`  в сети:    http://${address}:${config.port}`)
    }
    console.log(`  база:      ${config.dbFile}`)
    console.log(`  бэкапы:    ${config.backupDir} (каждые ${config.backupIntervalHours} ч, хранить ${config.backupKeep})`)
    console.log('')
  })
}

// Таймауты против медленных клиентов и slowloris. Заголовки должны прийти
// за 20 секунд, тело запроса — за 5 минут (этого хватает даже на 128-МБ
// архив восстановления), простаивающее keep-alive соединение закрывается
// через 5 секунд.
server.headersTimeout = 20_000
server.requestTimeout = 300_000
server.keepAliveTimeout = 5_000
server.maxHeadersCount = 100

// HTTP-слушатель только для healthcheck: сертификат выписан на домен, поэтому
// проверка живости по https://127.0.0.1 внутри контейнера не проходит. Порт
// слушает только петлевой интерфейс.
const healthServer = config.healthPort
  ? app.listen(config.healthPort, '127.0.0.1', () => {
      console.log(`  healthcheck: http://127.0.0.1:${config.healthPort}/api/health`)
    })
  : null

function shutdown(signal: string): void {
  console.log(`\n[server] ${signal}: закрываю соединения`)
  stopBackupScheduler()
  healthServer?.close()
  server.close(() => {
    try {
      db.close()
    } catch (error) {
      console.error('[server] ошибка при закрытии базы:', error)
    }
    process.exit(0)
  })
  // Если клиент держит соединение, ждём не дольше 5 секунд.
  setTimeout(() => process.exit(0), 5000).unref()
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
