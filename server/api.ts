import express, { Router, type NextFunction, type Request, type Response } from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isDocumentType } from '../shared/documents.js'
import {
  ADMIN_PERMISSIONS,
  DEFAULT_USER_PERMISSIONS,
  allowedPointIds,
  hasPermission,
  normalizePermissions,
} from '../shared/permissions.js'
import { emptyCompany } from '../shared/types.js'
import type {
  Bootstrap,
  CashJournalKind,
  CompanyInfo,
  DocumentType,
  ImportType,
  PermissionKey,
  Point,
  PointStats,
  Product,
  SaleStatus,
  UserPermissions,
} from '../shared/types.js'
import {
  SESSION_COOKIE,
  LoginLimiter,
  createSession,
  deleteSession,
  deleteUserSessions,
  findSessionUserId,
  hashPassword,
  parseCookies,
  sessionCookie,
  clearSessionCookie,
  tokensEqual,
  validateLogin,
  validatePassword,
  verifyPassword,
  verifyPasswordForMissingUser,
  MAX_IP_ATTEMPTS,
} from './auth.js'
import type { ServerConfig } from './env.js'
import { transaction } from './db.js'
import { auditMiddleware, auditOptions, queryAudit } from './audit.js'
import { isInitialized, runSetup, validateSetupInput } from './setup.js'
import {
  listUpdateEvents,
  readUpdateStatus,
  requestUpdateCheck,
  startUpdate,
  versionInfo,
} from './updates.js'
import { createDocument, type DocumentItemInput } from './stock.js'
import {
  IMPORT_TYPES,
  applyImport,
  createImportPreview,
  getImportJob,
  importTemplate,
  isImportType,
  listImportJobs,
} from './imports.js'
import {
  cancelTransfer,
  confirmTransfer,
  createTransfer,
  shipTransfer,
} from './transfers.js'
import {
  buildCashJournal,
  buildPeriodReport,
  normalizeReportDate,
  reportRange,
} from './reports.js'
import { createBackupArchive } from './backup.js'
import { receiveArchiveUpload, restoreDatabaseArchive } from './restore.js'
import {
  buildCashJournalTable,
  buildCustomersTable,
  buildDocumentsTable,
  buildOrdersTable,
  buildPeriodTable,
  buildProductsTable,
  buildSalesTable,
  buildStatsTable,
  buildStockTable,
  buildXls,
  exportFileName,
  isExportResource,
  type ExportTable,
} from './export.js'
import {
  addCashOperation,
  closeShift,
  currentShiftState,
  getCashShift,
  getOpenShiftForPoint,
  getOpenShiftForUser,
  openShift,
  previewCloseShift,
} from './cash.js'
import {
  convertSaleToPreorder,
  countCustomers,
  createCustomer,
  createOrder,
  deleteOrder,
  deletePayment,
  fulfillOrder,
  getCustomer,
  getCustomerDetail,
  getCustomerPurchases,
  getSale,
  listCustomers,
  listPreorders,
  listSales,
  listSalesPage,
  payOrder,
  returnSale,
  salesToday as salesTodayFor,
  updateCustomer,
  updateOrder,
  type SaleItemInput,
  type SalePaymentInput,
} from './sales.js'
import {
  createPromoCode,
  deletePromoCode,
  findPromoCode,
  listPromoCodes,
  updatePromoCode,
} from './promo.js'
import {
  assertFiscalEnabled,
  createFiscalDevice,
  deleteFiscalDevice,
  fiscalAlerts,
  flushFiscalQueue,
  getFiscalDevice,
  getFiscalReceipt,
  listFiscalDevices,
  listFiscalReceipts,
  markQueuedReceiptsSkipped,
  markReceiptPrinted,
  printTestFiscalReceipt,
  queueReceiptCopy,
  receiptPrintData,
  retryFiscalReceipt,
  skipFiscalReceipt,
  updateFiscalDevice,
} from './fiscal.js'
import {
  countDocuments,
  createPoint,
  createProduct,
  getAppSettings,
  getCompany,
  getDocument,
  getPoint,
  getProduct,
  listDocuments,
  listMovements,
  listPoints,
  listProducts,
  listStockRows,
  setAppSettings,
  setCompany,
  updatePoint,
  updateProduct,
  warehouseIdsForPoints,
} from './store.js'
import {
  countOtherAdmins,
  deleteUser,
  getUserByLogin,
  getUserById,
  insertUser,
  listUsers,
  toPublicUser,
  updateUser,
  type UserRecord,
} from './users.js'
import {
  HttpError,
  asBool,
  badRequest,
  forbidden,
  normalizeLogin,
  notFound,
  optionalString,
  requireMoney,
  requireNonNegativeInt,
  requireString,
} from './util.js'

// HTTP-слой. Всё, что меняет данные, проверяет право на сервере — интерфейс
// только прячет недоступные кнопки, но не является защитой.

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: UserRecord
      sessionToken?: string
    }
  }
}

export interface ApiDeps {
  db: DatabaseSync
  config: ServerConfig
  limiter: LoginLimiter
  // Необязателен для тестов и отдельных монтирований. В рабочем сервере
  // подставляет новое соединение в общий handle после восстановления.
  replaceDatabase?: (next: DatabaseSync) => void
}

const SESSION_DAYS = 7

// Какое право нужно для каждого вида складского документа.
const DOCUMENT_PERMISSION: Record<DocumentType, PermissionKey> = {
  receipt: 'stockReceive',
  writeoff: 'stockWriteOff',
  adjustment: 'stockAdjust',
  transfer: 'transferCreate',
  // Документ продажи создаётся только вместе с чеком на кассе.
  sale: 'salesCreate',
  // Возврат и отчёт смены тоже создаются кассой, вручную их не оформить.
  return: 'salesCreate',
  shift: 'salesCreate',
}

// Импорт каждого справочника требует того же права, что и ручная правка.
const IMPORT_PERMISSION: Record<ImportType, PermissionKey> = {
  products: 'catalogManage',
  customers: 'customersManage',
  stock: 'stockAdjust',
}


export function createApiRouter({
  db,
  config,
  limiter,
  replaceDatabase,
}: ApiDeps): Router {
  const router = Router()

  router.use(express.json({ limit: '1mb' }))

  // Ответы API зависят от точки в X-Point-Id, поэтому кешировать их нельзя.
  // Проверка живёт в роутере, чтобы работать и при отдельном монтировании.
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
    res.setHeader('Pragma', 'no-cache')
    next()
  })

  // ----- общие помощники -----
  // Обработчики синхронные: node:sqlite работает синхронно, поэтому ошибки
  // выбрасываются как исключения и попадают в error-middleware Express.

  function requireUser(req: Request): UserRecord {
    if (!req.user) throw new HttpError(401, 'Нужно войти в систему')
    return req.user
  }

  function requireAdmin(req: Request): UserRecord {
    const user = requireUser(req)
    if (user.role !== 'admin') throw forbidden('Раздел доступен только администратору')
    return user
  }

  function requirePermission(req: Request, key: PermissionKey): UserRecord {
    const user = requireUser(req)
    if (!hasPermission(user, key)) throw forbidden()
    return user
  }

  // Экран чека открывается сразу после продажи, поэтому ему достаточно
  // любого из двух прав: смотреть журнал или оформлять продажи.
  function requireAnyPermission(req: Request, keys: PermissionKey[]): UserRecord {
    const user = requireUser(req)
    if (!keys.some((key) => hasPermission(user, key))) throw forbidden()
    return user
  }

  function allPointIds(): string[] {
    return listPoints(db, true).map((point) => point.id)
  }

  function visiblePoints(user: UserRecord): Point[] {
    const ids = new Set(allowedPointIds(user, allPointIds()))
    return listPoints(db, true).filter((point) => point.active && ids.has(point.id))
  }

  // Точка, в которой выполняется запрос. Браузер присылает её в заголовке
  // X-Point-Id, но сервер сам решает, можно ли её использовать: подменить
  // заголовок и попасть в чужую точку нельзя.
  function resolvePoint(req: Request): Point {
    const user = requireUser(req)
    const allowed = visiblePoints(user)
    if (allowed.length === 0) {
      throw new HttpError(400, 'Нет доступных торговых точек — обратитесь к администратору')
    }
    if (!hasPermission(user, 'canSwitchPoints')) {
      // Без права переключения рабочей остаётся первая точка, но открытая
      // смена важнее: иначе после её открытия на другой доступной точке
      // запросы уходили бы не в ту кассу.
      const shift = getOpenShiftForUser(db, user.id)
      const shiftPoint = shift ? allowed.find((point) => point.id === shift.pointId) : undefined
      return shiftPoint ?? allowed[0]
    }
    const requested = requestedPointId(req)
    if (!requested) {
      const shift = getOpenShiftForUser(db, user.id)
      const shiftPoint = shift ? allowed.find((point) => point.id === shift.pointId) : undefined
      return shiftPoint ?? allowed[0]
    }
    const found = allowed.find((point) => point.id === requested)
    if (!found) throw forbidden('Нет доступа к этой торговой точке')
    return found
  }

  function requestedPointId(req: Request): string {
    const header = req.header('X-Point-Id')
    if (header) return header
    const query = req.query.pointId
    return typeof query === 'string' ? query : ''
  }

  function ensurePointAccess(user: UserRecord, pointId: string): Point {
    const point = getPoint(db, pointId)
    if (!point) throw notFound('Торговая точка не найдена')
    if (!allowedPointIds(user, allPointIds()).includes(point.id)) {
      throw forbidden('Нет доступа к этой торговой точке')
    }
    return point
  }

  // Открытая смена сотрудника — единственный «рабочий контекст» для записи.
  // Точки без смены можно смотреть, но оформлять там заказы и двигать склад
  // нельзя: иначе продажа и деньги окажутся в разных кассовых днях.
  function requireUserShift(user: UserRecord, pointId: string, action: string) {
    const shift = getOpenShiftForUser(db, user.id)
    if (!shift) {
      throw badRequest(`${action}: сначала откройте кассовую смену в разделе «Касса».`)
    }
    if (shift.pointId !== pointId) {
      throw badRequest(
        `${action} возможно только на точке открытой смены «${shift.pointName}». ` +
          'Закройте смену, чтобы перейти на другую точку.',
      )
    }
    return shift
  }

  function requireSaleShift(user: UserRecord, sale: { pointId: string | null }, action: string) {
    if (!sale.pointId) throw badRequest('У заказа нет торговой точки — операция недоступна')
    return requireUserShift(user, sale.pointId, action)
  }

  // Склад без открытой смены доступен (например, приход до начала дня), но
  // если смена уже открыта, двигать остатки можно только на её точке.
  function assertStockShift(user: UserRecord, pointIds: Array<string | null>, action: string) {
    const shift = getOpenShiftForUser(db, user.id)
    if (!shift) return null
    if (pointIds.some((pointId) => pointId !== null && pointId !== shift.pointId)) {
      throw badRequest(
        `${action} возможно только на точке открытой смены «${shift.pointName}». ` +
          'Закройте смену, чтобы работать со складом другой точки.',
      )
    }
    return shift
  }

  function bootstrapFor(user: UserRecord): Bootstrap {
    const points = visiblePoints(user)
    const shift = getOpenShiftForUser(db, user.id)
    const shiftPointId =
      shift && points.some((point) => point.id === shift.pointId) ? shift.pointId : null
    return {
      initialized: true,
      user: toPublicUser(user),
      points,
      currentPointId: shiftPointId ?? points[0]?.id ?? null,
      openShiftPointId: shiftPointId,
      company: getCompany(db),
      settings: getAppSettings(db),
    }
  }

  // ----- защита от запросов с чужих сайтов -----
  // Cookie сессии отправляется браузером автоматически, поэтому изменяющие
  // запросы принимаем только с того же хоста, с которого открыт интерфейс.
  // Sec-Fetch-Site ловит cross-site даже там, где Origin не пришёл; Referer
  // остаётся запасным вариантом для старых браузеров.
  router.use((req, _res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()

    const fetchSite = req.header('Sec-Fetch-Site')
    if (fetchSite === 'cross-site') throw forbidden('Запрос с другого сайта отклонён')

    const source = req.header('Origin') || req.header('Referer')
    if (!source) return next()

    let host = ''
    try {
      host = new URL(source).host
    } catch {
      throw forbidden('Некорректный источник запроса')
    }
    const requestHost = req.header('Host') ?? ''
    if (!requestHost || host.toLowerCase() !== requestHost.toLowerCase()) {
      throw forbidden('Запрос с другого сайта отклонён')
    }
    next()
  })

  // Пользователь подставляется в запрос по cookie сессии. Права берутся
  // из базы, а не из ответа клиента: снятие галочки действует сразу.
  router.use((req, _res, next) => {
    const token = parseCookies(req.header('Cookie'))[SESSION_COOKIE]
    if (token) {
      const userId = findSessionUserId(db, token)
      const user = userId ? getUserById(db, userId) : null
      if (user && user.active) {
        req.user = user
        req.sessionToken = token
      }
    }
    next()
  })

  // Аудит ставится после cookie-auth: в запись попадают пользователь и
  // точка, а неудачные попытки входа всё равно фиксируются по логину.
  router.use(auditMiddleware(db))

  // ----- служебное и вход -----

  router.get('/health', (_req, res) => {
    res.json({ ok: true, initialized: isInitialized(db) })
  })

  // Версия доступна без входа: по ней updater и диагностика понимают, что
  // контейнер действительно поднялся на ожидаемом образе. Секретов здесь нет.
  router.get('/version', (_req, res) => {
    res.json(versionInfo(config))
  })

  // Состояние обновления видит только администратор: в нём есть версии,
  // текст ошибки и имя того, кто запустил установку.
  router.get('/update/status', (req, res) => {
    requireAdmin(req)
    res.json(readUpdateStatus(config))
  })

  router.get('/update/history', (req, res) => {
    requireAdmin(req)
    res.json(listUpdateEvents(db))
  })

  // Проверка не перезапускает сервер, поэтому пароль не требуется. Запрос
  // лишь просит host-updater сходить в GitHub и обновить status.json.
  router.post('/update/check', (req, res) => {
    const admin = requireAdmin(req)
    res.status(202).json(requestUpdateCheck(db, config, admin))
  })

  // Установка требует повторного пароля: cookie могли оставить на чужом
  // компьютере, а обновление останавливает кассу. Ограничитель не даёт
  // подбирать пароль через этот эндпоинт.
  router.post('/update/start', (req, res) => {
    const admin = requireAdmin(req)
    const data = body(req)
    const password = typeof data.password === 'string' ? data.password : ''
    const key = `update|${admin.id}`
    limiter.check(key, 5)
    if (password.length > 200 || !verifyPassword(password, admin.password)) {
      limiter.fail(key)
      throw badRequest('Пароль указан неверно')
    }
    limiter.reset(key)
    res.status(202).json(startUpdate(db, config, admin, data.version))
  })

  // Мастер установки: показывает, нужна ли первичная настройка и защищён ли
  // он кодом (в рабочем сервере код есть всегда, пока нет администратора).
  router.get('/setup/status', (_req, res) => {
    const initialized = isInitialized(db)
    res.json({
      initialized,
      setupTokenRequired: !initialized && Boolean(config.setupToken),
    })
  })

  router.post('/setup', (req, res) => {
    if (isInitialized(db)) {
      throw new HttpError(409, 'Система уже настроена: войдите под администратором')
    }
    // Установка — единственный неаутентифицированный способ создать
    // администратора. Ограничиваем перебор кода и не даём занять открытый
    // в интернет экземпляр первым же запросом.
    const setupKey = `setup|${req.ip ?? 'local'}`
    limiter.check(setupKey, 5)
    const data = body(req)
    if (config.setupToken && !tokensEqual(String(data.setupToken ?? ''), config.setupToken)) {
      limiter.fail(setupKey)
      throw forbidden('Неверный код первичной установки')
    }
    limiter.reset(setupKey)
    const input = validateSetupInput(data)
    const admin = runSetup(db, input)
    const session = createSession(db, admin.id, SESSION_DAYS)
    res.locals.audit = {
      action: 'setup',
      entity: 'user',
      entityId: admin.id,
      userId: admin.id,
      userLogin: admin.login,
      result: 'success',
    }
    res.setHeader(
      'Set-Cookie',
      sessionCookie(session.token, SESSION_DAYS * 86400, config.secureCookie),
    )
    res.status(201).json(bootstrapFor(admin))
  })

  router.post('/auth/login', (req, res) => {
    const data = body(req)
    const login = typeof data.login === 'string' ? normalizeLogin(data.login) : ''
    const password = typeof data.password === 'string' ? data.password : ''
    if (!login || !password) throw badRequest('Введите логин и пароль')

    const ip = req.ip ?? 'local'
    const key = `${ip}|${login}`
    // Два предела: 10 попыток на конкретный логин и 50 на весь IP. Второй
    // не даёт обойти первый перебором разных логинов с одного адреса.
    const ipKey = `${ip}|*`
    limiter.check(ipKey, MAX_IP_ATTEMPTS)
    limiter.check(key)

    const user = getUserByLogin(db, login)
    // Пароль длиннее 200 символов не может быть верным: validatePassword
    // такие не принимает, а scrypt на мегабайтной строке зря тратит время.
    const passwordOk =
      user !== null && password.length <= 200 && verifyPassword(password, user.password)
    if (!user) verifyPasswordForMissingUser(password)
    if (!passwordOk) {
      limiter.fail(ipKey)
      limiter.fail(key)
      throw new HttpError(401, 'Неверный логин или пароль')
    }
    if (!user.active) {
      limiter.fail(ipKey)
      limiter.fail(key)
      throw forbidden('Пользователь заблокирован — обратитесь к администратору')
    }
    // Успешный вход сбрасывает счётчик конкретного логина, но не общий
    // счётчик IP: иначе валидной учёткой можно обнулять защиту от перебора.
    limiter.reset(key)

    const session = createSession(db, user.id, SESSION_DAYS)
    res.locals.audit = {
      action: 'auth.login',
      entity: 'session',
      entityId: user.id,
      userId: user.id,
      userLogin: user.login,
      result: 'success',
    }
    res.setHeader(
      'Set-Cookie',
      sessionCookie(session.token, SESSION_DAYS * 86400, config.secureCookie),
    )
    res.json(bootstrapFor(user))
  })

  router.post('/auth/logout', (req, res) => {
    if (req.sessionToken) deleteSession(db, req.sessionToken)
    res.setHeader('Set-Cookie', clearSessionCookie(config.secureCookie))
    res.json({ ok: true })
  })

  // Смена собственного пароля: после неё остальные сессии закрываются,
  // текущая остаётся, чтобы не выкидывать пользователя из интерфейса.
  router.post('/auth/password', (req, res) => {
    const user = requireUser(req)
    const data = body(req)
    const current = typeof data.currentPassword === 'string' ? data.currentPassword : ''
    if (current.length > 200 || !verifyPassword(current, user.password)) {
      throw badRequest('Текущий пароль указан неверно')
    }
    const next = validatePassword(data.newPassword)
    const hash = hashPassword(next)
    updateUser(db, user.id, { passwordHash: hash })
    deleteUserSessions(db, user.id, req.sessionToken)
    res.json({ ok: true })
  })


  function statsFor(point: Point): PointStats {
    const rows = listStockRows(db, point.warehouseId)
    const monthStart = new Date()
    monthStart.setDate(1)
    monthStart.setHours(0, 0, 0, 0)
    // Считаем весь месяц запросом COUNT, а не по последним 500 документам:
    // иначе в активной точке счётчик занижался.
    const documentsThisMonth = countDocuments(db, {
      warehouseIds: [point.warehouseId],
      dateFrom: monthStart.toISOString(),
    })
    const withStock = rows.filter((row) => row.qty !== 0)
    const today = salesTodayFor(db, point.warehouseId)
    return {
      products: rows.filter((row) => row.kind !== 'service').length,
      totalQty: withStock.reduce((sum, row) => sum + row.qty, 0),
      stockValueCost: Math.round(withStock.reduce((sum, row) => sum + row.qty * row.cost, 0) * 100) / 100,
      stockValuePrice: Math.round(withStock.reduce((sum, row) => sum + row.qty * row.price, 0) * 100) / 100,
      lowStock: rows.filter((row) => row.kind !== 'service' && row.available <= row.minStock).length,
      documentsThisMonth,
      salesToday: today.count,
      salesTodayTotal: today.total,
    }
  }

  // Каталог отдаёт физический остаток, резерв и свободное количество.
  // excludeSaleId используется при правке заказа: его собственный резерв не
  // должен уменьшать остаток, который продавец видит в подборе товара.
  function productsWithStock(
    products: Product[],
    warehouseId: string,
    excludeSaleId = '',
  ): Product[] {
    const stock = new Map(
      listStockRows(db, warehouseId, excludeSaleId).map((row) => [row.productId, row]),
    )
    return products.map((product) => {
      const row = stock.get(product.id)
      return {
        ...product,
        stock: row?.qty ?? 0,
        reserved: row?.reserved ?? 0,
        available: row?.available ?? 0,
      }
    })
  }

  function body(req: Request): Record<string, unknown> {
    const value = req.body
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw badRequest('Ожидается JSON-объект')
    }
    return value as Record<string, unknown>
  }

  // Параметры страницы включаются только если клиент их прислал. Старые
  // запросы без page/pageSize продолжают получать массив, как раньше:
  // подсказки кассы и сводка не должны ломаться из-за нового формата.
  function pageRequest(
    req: Request,
    defaultSize: number,
    maxSize = 100,
  ): { page: number; pageSize: number; offset: number } | null {
    if (req.query.page === undefined && req.query.pageSize === undefined) return null
    const rawPage = Number(req.query.page ?? 1)
    const page =
      Number.isFinite(rawPage) && rawPage >= 1
        ? Math.min(Math.trunc(rawPage), 1_000_000)
        : 1
    const rawSize = Number(req.query.pageSize ?? defaultSize)
    const pageSize =
      Number.isFinite(rawSize) && rawSize >= 1
        ? Math.min(Math.trunc(rawSize), maxSize)
        : defaultSize
    return { page, pageSize, offset: (page - 1) * pageSize }
  }

  // Старые запросы без page/pageSize принимают limit; он тоже должен иметь
  // верхнюю границу, иначе один запрос может попросить у SQLite весь журнал.
  function legacyLimit(req: Request, fallback = 200, max = 5000): number {
    const raw = Number(req.query.limit)
    return Number.isFinite(raw) && raw >= 1 ? Math.min(Math.trunc(raw), max) : fallback
  }

  function pageResponse<T, Extra extends Record<string, unknown>>(
    items: T[],
    total: number,
    paging: { page: number; pageSize: number },
    extra?: Extra,
  ) {
    return {
      items,
      total,
      page: paging.page,
      pageSize: paging.pageSize,
      pageCount: Math.max(1, Math.ceil(total / paging.pageSize)),
      ...(extra ?? {}),
    }
  }

  // ----- состояние клиента -----

  router.get('/bootstrap', (req, res) => {
    if (!isInitialized(db)) {
      res.json({
        initialized: false,
        user: null,
        points: [],
        currentPointId: null,
        openShiftPointId: null,
        company: emptyCompany(),
        setupTokenRequired: Boolean(config.setupToken),
      })
      return
    }
    // Форма входа должна открываться и без сессии. Отвечаем публичным
    // состоянием, а не 401: иначе клиент показывает аварию вместо входа.
    if (!req.user) {
      res.json({
        initialized: true,
        user: null,
        points: [],
        currentPointId: null,
        openShiftPointId: null,
        company: emptyCompany(),
      })
      return
    }
    res.json(bootstrapFor(req.user))
  })

  // ----- торговые точки -----

  router.get('/points', (req, res) => {
    const user = requireUser(req)
    const ids = new Set(allowedPointIds(user, allPointIds()))
    // Архивные точки нужны только экрану управления точками.
    const withArchived = asBool(req.query.archived) && hasPermission(user, 'pointsManage')
    res.json(listPoints(db, withArchived).filter((point) => ids.has(point.id)))
  })

  function companyInput(value: unknown): CompanyInfo {
    const data =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {}
    return {
      name: optionalString(data.name, 200),
      inn: optionalString(data.inn, 20),
      kpp: optionalString(data.kpp, 20),
      ogrn: optionalString(data.ogrn, 20),
      address: optionalString(data.address, 300),
      phone: optionalString(data.phone, 40),
      email: optionalString(data.email, 100),
    }
  }

  function pointInput(data: Record<string, unknown>) {
    return {
      name: requireString(data.name, 'Название точки', 100),
      code: optionalString(data.code, 30),
      address: optionalString(data.address, 300),
      phone: optionalString(data.phone, 40),
      company: companyInput(data.company),
    }
  }

  router.post('/points', (req, res) => {
    requirePermission(req, 'pointsManage')
    const point = createPoint(db, pointInput(body(req)))
    res.status(201).json(point)
  })

  router.patch('/points/:id', (req, res) => {
    const user = requirePermission(req, 'pointsManage')
    ensurePointAccess(user, req.params.id)
    const data = body(req)
    const current = getPoint(db, req.params.id)
    if (!current) throw notFound('Торговая точка не найдена')
    const input = pointInput({ ...current, ...data })
    const active = typeof data.active === 'boolean' ? data.active : current.active

    if (!active && current.active) {
      const activeOthers = listPoints(db, false).filter((point) => point.id !== current.id)
      if (activeOthers.length === 0) {
        throw badRequest('Нельзя убрать в архив последнюю действующую точку')
      }
      if (getOpenShiftForPoint(db, current.id)) {
        throw badRequest('На точке открыта кассовая смена — закройте её перед архивацией')
      }
      const stock = listStockRows(db, current.warehouseId).filter((row) => row.qty !== 0)
      if (stock.length > 0) {
        throw badRequest('На складе точки есть товар: переместите или спишите его перед архивацией')
      }
    }

    const updated = updatePoint(db, current.id, { ...input, active })
    if (!updated) throw notFound('Торговая точка не найдена')
    res.json(updated)
  })

  // ----- товары -----

  function productInput(data: Record<string, unknown>) {
    const kind = data.kind === 'service' ? 'service' : 'product'
    return {
      name: requireString(data.name, 'Название товара', 200),
      sku: optionalString(data.sku, 60),
      barcode: optionalString(data.barcode, 64),
      unit: optionalString(data.unit, 20) || 'шт',
      price: requireMoney(data.price, 'Цена'),
      cost: requireMoney(data.cost, 'Закупка'),
      minStock: requireNonNegativeInt(data.minStock ?? 0, 'Минимальный остаток'),
      kind: kind as 'product' | 'service',
    }
  }

  // Два товара с одним штрихкодом сделали бы сканер на кассе неоднозначным.
  // Пустые штрихкоды не сравниваем: у услуг и старых карточек их нет.
  function assertBarcodeUnique(barcode: string, exceptId = ''): void {
    if (!barcode) return
    const row = db
      .prepare('SELECT id, name FROM products WHERE barcode = ? AND id <> ?')
      .get(barcode, exceptId) as { id?: string; name?: string } | undefined
    if (row) {
      throw badRequest(
        `Штрихкод ${barcode} уже используется товаром «${row.name || 'без названия'}»`,
      )
    }
  }

  router.get('/products', (req, res) => {
    const user = requirePermission(req, 'catalogView')
    const withArchived = asBool(req.query.archived) && hasPermission(user, 'catalogManage')
    const products = listProducts(db, withArchived)
    const points = visiblePoints(user)
    if (points.length === 0) {
      res.json(products)
      return
    }
    const point = resolvePoint(req)
    res.json(productsWithStock(products, point.warehouseId))
  })

  router.post('/products', (req, res) => {
    requirePermission(req, 'catalogManage')
    const input = productInput(body(req))
    assertBarcodeUnique(input.barcode)
    res.status(201).json(createProduct(db, input))
  })

  // Переоценка выбранных товаров одной операцией. Маршрут объявлен до
  // `/products/:id`, иначе Express примет «revaluation» за идентификатор.
  // Транзакция нужна, чтобы при ошибке в середине списка не осталось
  // наполовину обновлённых цен.
  router.patch('/products/revaluation', (req, res) => {
    requirePermission(req, 'catalogManage')
    const rawItems = body(req).items
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw badRequest('Выберите товары для переоценки')
    }
    if (rawItems.length > 500) {
      throw badRequest('За один раз можно переоценить не больше 500 товаров')
    }

    const seen = new Set<string>()
    const changes = rawItems.map((rawItem) => {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        throw badRequest('Некорректный список товаров')
      }
      const item = rawItem as Record<string, unknown>
      const id = requireString(item.id, 'Товар', 100)
      if (seen.has(id)) throw badRequest('Товар указан в списке дважды')
      seen.add(id)
      return { id, price: requireMoney(item.price, 'Новая цена') }
    })

    const products = transaction(db, () =>
      changes.map((change) => {
        const current = getProduct(db, change.id)
        if (!current) throw notFound('Товар не найден')
        const updated = updateProduct(db, current.id, { ...current, price: change.price })
        if (!updated) throw notFound('Товар не найден')
        return updated
      }),
    )
    res.json({ products })
  })

  router.patch('/products/:id', (req, res) => {
    requirePermission(req, 'catalogManage')
    const current = getProduct(db, req.params.id)
    if (!current) throw notFound('Товар не найден')
    const data = body(req)
    const input = productInput({ ...current, ...data })
    assertBarcodeUnique(input.barcode, current.id)
    const archived = typeof data.archived === 'boolean' ? data.archived : current.archived
    const updated = updateProduct(db, current.id, { ...input, archived })
    if (!updated) throw notFound('Товар не найден')
    res.json(updated)
  })

  // ----- импорт CSV/XLSX -----

  function importTypeFromQuery(value: unknown): ImportType {
    if (!isImportType(value)) throw badRequest('Укажите тип импорта: products, customers или stock')
    return value
  }

  // Шаблон отдаётся CSV с BOM: Excel открывает русские заголовки без
  // перекодировки. Файл не содержит данных магазина, только пример строки.
  router.get('/imports/template', (req, res) => {
    const type = importTypeFromQuery(req.query.type)
    requirePermission(req, IMPORT_PERMISSION[type])
    const template = importTemplate(type)
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${template.filename}"; filename*=UTF-8''${encodeURIComponent(template.filename)}`,
    )
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
    res.end(template.csv)
  })

  // Предпросмотр принимает файл сырым телом: так CSV и XLSX не раздуваются
  // JSON-кодированием. Лимит 10 МБ проверяет и body-parser, и парсер.
  router.post(
    '/imports/preview',
    express.raw({ type: 'application/octet-stream', limit: '10mb' }),
    async (req, res, next) => {
      try {
        const type = importTypeFromQuery(req.query.type)
        const user = requirePermission(req, IMPORT_PERMISSION[type])
        const filename =
          typeof req.query.filename === 'string' ? req.query.filename : 'import.csv'
        res.locals.audit = {
          action: 'import.preview',
          entity: 'import',
          details: { type, filename, result: 'preview' },
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          throw badRequest('Файл не получен')
        }
        const job = await createImportPreview(db, {
          type,
          filename,
          buffer: req.body,
          userId: user.id,
        })
        res.locals.audit.entityId = job.id
        res.locals.audit.details = {
          type: job.type,
          filename: job.filename,
          jobId: job.id,
          total: job.total,
          valid: job.valid,
          errors: job.errors,
          result: 'preview',
        }
        res.status(201).json(job)
      } catch (error) {
        next(error)
      }
    },
  )

  router.post('/imports/:id/apply', (req, res) => {
    const job = getImportJob(db, req.params.id, false)
    if (!job) throw notFound('Импорт не найден')
    const user = requirePermission(req, IMPORT_PERMISSION[job.type])
    res.locals.audit = {
      action: 'import.apply',
      entity: 'import',
      entityId: job.id,
      details: {
        type: job.type,
        filename: job.filename,
        jobId: job.id,
        total: job.total,
        valid: job.valid,
        errors: job.errors,
      },
    }
    // Остатки всегда относятся к текущей точке. Для товаров и клиентов
    // точка не нужна, поэтому её не запрашиваем зря.
    const point = job.type === 'stock' ? resolvePoint(req) : undefined
    const applied = applyImport(db, job.id, { authorId: user.id, point })
    res.locals.audit.details = {
      type: applied.type,
      filename: applied.filename,
      jobId: applied.id,
      total: applied.total,
      valid: applied.valid,
      errors: applied.errors,
      result: applied.summary,
      pointId: point?.id,
    }
    res.json(applied)
  })

  router.get('/imports', (req, res) => {
    const user = requireAnyPermission(req, [
      'catalogManage',
      'customersManage',
      'stockAdjust',
    ])
    const types = IMPORT_TYPES.filter((type) => hasPermission(user, IMPORT_PERMISSION[type]))
    const raw = Number(req.query.limit)
    const limit = Number.isFinite(raw) && raw > 0 ? Math.min(Math.trunc(raw), 50) : 50
    res.json(listImportJobs(db, { limit, types }))
  })

  router.get('/imports/:id', (req, res) => {
    const job = getImportJob(db, req.params.id)
    if (!job) throw notFound('Импорт не найден')
    requirePermission(req, IMPORT_PERMISSION[job.type])
    res.json(job)
  })

  // ----- склад -----

  router.get('/stock', (req, res) => {
    requirePermission(req, 'stockView')
    const point = resolvePoint(req)
    res.json({ point, rows: listStockRows(db, point.warehouseId) })
  })

  // Первый приход товара: карточку можно завести прямо из складского
  // документа. Отдельный маршрут, чтобы не требовать права «Изменять
  // товары» у кладовщика, который умеет только принимать поставку.
  router.post('/stock/products', (req, res) => {
    requirePermission(req, 'stockReceive')
    const data = body(req)
    // Из прихода создаётся только товар: услуги склад не двигают.
    const input = productInput({ ...data, kind: 'product' })
    assertBarcodeUnique(input.barcode)
    res.status(201).json(createProduct(db, input))
  })

  router.get('/stock/movements', (req, res) => {
    requirePermission(req, 'stockView')
    const point = resolvePoint(req)
    const productId = typeof req.query.productId === 'string' ? req.query.productId : undefined
    res.json(listMovements(db, point.warehouseId, productId))
  })

  router.get('/stats', (req, res) => {
    requirePermission(req, 'reportsView')
    res.json(statsFor(resolvePoint(req)))
  })

  // ----- выгрузки и резервная копия -----

  // Экспорт отдаёт один файл в формате, который открывает Excel. Права
  // проверяются по виду данных: сводка — reportsView, продажи — salesView,
  // склад — stockView и так далее. Точку можно расширить на все доступные
  // тем же флагом all, что и в журналах интерфейса.
  router.get('/export/:resource', (req, res) => {
    const resource = req.params.resource
    if (!isExportResource(resource)) throw notFound('Неизвестный вид экспорта')

    const user = requireUser(req)
    const point = resolvePoint(req)
    let warehouseIds = [point.warehouseId]
    if (asBool(req.query.all) && hasPermission(user, 'canSwitchPoints')) {
      warehouseIds = warehouseIdsForPoints(db, allowedPointIds(user, allPointIds()))
    }
    const scope =
      warehouseIds.length > 1 ? `Все доступные точки (${warehouseIds.length})` : point.name
    const query = typeof req.query.query === 'string' ? req.query.query : ''

    let table: ExportTable
    let suffix = ''

    if (resource === 'sales' || resource === 'orders') {
      requireAnyPermission(req, ['salesView', 'salesCreate'])
      const rawStatus = typeof req.query.status === 'string' ? req.query.status : ''
      const status = ['new', 'preorder', 'paid', 'cancelled'].includes(rawStatus)
        ? (rawStatus as SaleStatus)
        : undefined
      const saleId = typeof req.query.id === 'string' ? req.query.id : ''
      if (saleId) {
        // Карточка заказа выгружается отдельно, чтобы можно было отправить
        // клиенту или бухгалтеру один документ с составом и оплатами.
        const sale = ensureSaleAccess(user, saleId)
        suffix = sale.id.slice(0, 8)
        table = buildOrdersTable(db, [sale.id], scope, `Заказ ${sale.number}`)
      } else if (resource === 'sales') {
        const sales = listSales(db, { warehouseIds, query, status, limit: 5000 })
        table = buildSalesTable(sales, scope)
      } else {
        const sales = listSales(db, { warehouseIds, query, status, limit: 5000 })
        table = buildOrdersTable(
          db,
          sales.map((sale) => sale.id),
          scope,
        )
      }
    } else if (resource === 'stats') {
      requirePermission(req, 'reportsView')
      table = buildStatsTable(statsFor(point), point.name)
      suffix = 'point'
    } else if (resource === 'period') {
      requirePermission(req, 'reportsView')
      const pointIds =
        asBool(req.query.all) && hasPermission(user, 'canSwitchPoints')
          ? allowedPointIds(user, allPointIds())
          : [point.id]
      const today = normalizeReportDate(undefined)
      const from = normalizeReportDate(
        req.query.from,
        new Date(`${today.slice(0, 8)}01T00:00:00`),
      )
      const to = normalizeReportDate(req.query.to)
      if (from > to) throw badRequest('Начало периода больше конца')
      table = buildPeriodTable(
        buildPeriodReport(db, { pointIds, from, to }),
        `${from} — ${to} · ${scope}`,
      )
      suffix = `${from}_${to}`
    } else if (resource === 'cash-journal') {
      requireAnyPermission(req, ['reportsView', 'salesView'])
      const pointIds =
        asBool(req.query.all) && hasPermission(user, 'canSwitchPoints')
          ? allowedPointIds(user, allPointIds())
          : [point.id]
      const today = normalizeReportDate(undefined)
      const from = normalizeReportDate(
        req.query.from,
        new Date(`${today.slice(0, 8)}01T00:00:00`),
      )
      const to = normalizeReportDate(req.query.to)
      if (from > to) throw badRequest('Начало периода больше конца')
      const rawKind = typeof req.query.kind === 'string' ? req.query.kind : ''
      const kinds: CashJournalKind[] = [
        'sale',
        'prepayment',
        'refund',
        'cash_in',
        'cash_out',
        'opening',
      ]
      const kind = kinds.includes(rawKind as CashJournalKind)
        ? (rawKind as CashJournalKind)
        : undefined
      const rawDirection = typeof req.query.direction === 'string' ? req.query.direction : ''
      const direction =
        rawDirection === 'in' || rawDirection === 'out' ? rawDirection : undefined
      const journal = buildCashJournal(db, {
        pointIds,
        from,
        to,
        kind,
        direction,
        query,
        limit: 5000,
        offset: 0,
      })
      table = buildCashJournalTable(
        journal.entries,
        journal.summary,
        `${from} — ${to} · ${scope}`,
      )
      suffix = `${from}_${to}`
    } else if (resource === 'stock') {
      requirePermission(req, 'stockView')
      let rows = listStockRows(db, point.warehouseId)
      const term = query.trim().toLowerCase()
      if (term) {
        rows = rows.filter(
          (row) =>
            row.name.toLowerCase().includes(term) || row.sku.toLowerCase().includes(term),
        )
      }
      if (asBool(req.query.low)) {
        rows = rows.filter((row) => row.kind !== 'service' && row.available <= row.minStock)
      }
      table = buildStockTable(rows, point.name)
    } else if (resource === 'documents') {
      requirePermission(req, 'documentsView')
      const rawType = typeof req.query.type === 'string' ? req.query.type : ''
      const type = isDocumentType(rawType) ? rawType : undefined
      table = buildDocumentsTable(
        listDocuments(db, { warehouseIds, type, limit: 5000, includeSales: true }),
        scope,
      )
    } else if (resource === 'products') {
      requirePermission(req, 'catalogView')
      let products = productsWithStock(
        listProducts(db, asBool(req.query.archived)),
        point.warehouseId,
      )
      const term = query.trim().toLowerCase()
      if (term) {
        products = products.filter(
          (product) =>
            product.name.toLowerCase().includes(term) ||
            product.sku.toLowerCase().includes(term) ||
            product.unit.toLowerCase().includes(term),
        )
      }
      if (asBool(req.query.low)) {
        products = products.filter(
          (product) =>
            product.kind !== 'service' && (product.available ?? 0) <= product.minStock,
        )
      }
      table = buildProductsTable(products, point.name)
    } else {
      requirePermission(req, 'customersView')
      table = buildCustomersTable(
        listCustomers(db, query, 5000, asBool(req.query.archived)),
        scope,
      )
    }

    const body = Buffer.from(buildXls(table), 'utf8')
    res.setHeader('Content-Type', 'application/vnd.ms-excel; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="${exportFileName(resource, suffix)}"`)
    res.setHeader('Content-Length', String(body.length))
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
    res.end(body)
  })

  // Полная резервная копия доступна только администратору: в базе есть
  // пароли, контакты клиентов и кассовые итоги. VACUUM INTO делает
  // согласованный снимок без остановки сервера, а ZIP собирается в памяти.
  router.get('/backup', (req, res) => {
    requireAdmin(req)
    const archive = createBackupArchive(db)
    res.setHeader('Content-Type', 'application/zip')
    res.setHeader('Content-Disposition', `attachment; filename="${archive.filename}"`)
    res.setHeader('Content-Length', String(archive.buffer.length))
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
    res.end(archive.buffer)
  })

  // Восстановление из копии. Архив приходит сырым телом запроса, чтобы не
  // раздувать JSON и не кодировать бинарные данные. До закрытия рабочей базы
  // проверяются ZIP, CRC, SQLite, схема и наличие администратора. Текущая
  // база сохраняется в backups/restore-backups, после чего файл заменяется,
  // а API продолжает работать через новое соединение.
  router.post('/backup/restore', async (req, res, next) => {
    let workDir = ''
    try {
      const user = requireAdmin(req)
      if (!replaceDatabase) {
        throw new HttpError(500, 'Восстановление не подключено к серверу')
      }

      workDir = mkdtempSync(join(tmpdir(), 'selfcrm-upload-'))
      const archiveFile = join(workDir, 'backup.zip')
      await receiveArchiveUpload(req, archiveFile)

      const backupDir = config.backupDir
        ? join(config.backupDir, 'restore-backups')
        : join(config.dataDir || dirname(config.dbFile), 'restore-backups')
      const result = restoreDatabaseArchive({
        database: db,
        databaseFile: config.dbFile,
        archiveFile,
        backupDir,
        currentUser: user,
        replaceDatabase,
      })

      // Старые сессии удалены вместе с прежней базой. Новая cookie
      // сохраняет вход текущего администратора в восстановленной базе.
      const { session, ...summary } = result
      res.setHeader('Set-Cookie', sessionCookie(session.token, SESSION_DAYS * 86400, config.secureCookie))
      res.json({ ok: true, ...summary })
    } catch (error) {
      next(error)
    } finally {
      if (workDir) rmSync(workDir, { recursive: true, force: true })
    }
  })

  // ----- документы -----

  router.get('/documents', (req, res) => {
    const user = requirePermission(req, 'documentsView')
    const point = resolvePoint(req)
    // По умолчанию — документы текущей точки. «Все точки» доступно тем,
    // кто и так может переключаться между ними.
    let warehouseIds = [point.warehouseId]
    if (asBool(req.query.all) && hasPermission(user, 'canSwitchPoints')) {
      warehouseIds = warehouseIdsForPoints(db, allowedPointIds(user, allPointIds()))
    }
    const type =
      typeof req.query.type === 'string' && isDocumentType(req.query.type) ? req.query.type : undefined
    const query = typeof req.query.query === 'string' ? req.query.query : ''
    // Журнал «Документы» показывает и чеки. Остальные экраны (сводка,
    // история склада) запрашивают только накладные и акты.
    const filter = {
      warehouseIds,
      type,
      query,
      includeSales: asBool(req.query.includeSales),
    }
    const paging = pageRequest(req, 25, 100)
    if (!paging) {
      res.json(listDocuments(db, { ...filter, limit: legacyLimit(req) }))
      return
    }
    const total = countDocuments(db, filter)
    res.json(
      pageResponse(
        listDocuments(db, { ...filter, limit: paging.pageSize, offset: paging.offset }),
        total,
        paging,
      ),
    )
  })

  router.get('/documents/:id', (req, res) => {
    const user = requireUser(req)
    const document = getDocument(db, req.params.id)
    if (!document) throw notFound('Документ не найден')
    // Перемещение открывает и тот, кто его создаёт: отдельного права на
    // журнал документов у кладовщика может не быть, а доступ к точкам
    // проверяется ниже.
    const canView =
      hasPermission(user, 'documentsView') ||
      (document.type === 'transfer' && hasPermission(user, 'transferCreate'))
    if (!canView) throw forbidden('Нет доступа к документам')
    const allowed = new Set(allowedPointIds(user, allPointIds()))
    const visible =
      (document.fromPointId !== null && allowed.has(document.fromPointId)) ||
      (document.toPointId !== null && allowed.has(document.toPointId))
    if (!visible) throw forbidden('Нет доступа к этому документу')
    if (asBool(req.query.print) && !hasPermission(user, 'documentsPrint')) {
      throw forbidden('Печать документов недоступна')
    }
    res.json(document)
  })

  router.post('/documents', (req, res) => {
    const data = body(req)
    if (!isDocumentType(data.type)) throw badRequest('Неизвестный вид документа')
    const type: DocumentType = data.type
    if (type === 'sale') {
      throw badRequest('Продажа оформляется на кассе — раздел «Новая продажа»')
    }
    if (type === 'return') {
      throw badRequest('Возврат оформляется из карточки проведённого заказа')
    }
    if (type === 'shift') {
      throw badRequest('Отчёт смены создаётся автоматически при закрытии кассы')
    }
    const user = requirePermission(req, DOCUMENT_PERMISSION[type])

    // Точку можно указать явно (например, при перемещении из другой точки),
    // но только из списка доступных пользователю.
    const pointId =
      typeof data.pointId === 'string' && data.pointId ? data.pointId : resolvePoint(req).id
    ensurePointAccess(user, pointId)

    let toPointId: string | null = null
    if (type === 'transfer') {
      if (typeof data.toPointId !== 'string' || !data.toPointId) {
        throw badRequest('Выберите точку, куда перемещается товар')
      }
      ensurePointAccess(user, data.toPointId)
      toPointId = data.toPointId
    }

    // Перемещение доступно и при открытой смене: товар обычно возят именно
    // во время работы точек. Оно не двигает остатки сразу, поэтому не может
    // рассинхронизировать кассовый день. Остальные документы проводятся
    // только на точке открытой смены, как и раньше.
    if (type !== 'transfer') {
      assertStockShift(user, [pointId], 'Проведение складского документа')
    }

    const created =
      type === 'transfer'
        ? createTransfer(db, {
            fromPointId: pointId,
            toPointId,
            comment: typeof data.comment === 'string' ? data.comment : '',
            authorId: user.id,
            items: Array.isArray(data.items) ? (data.items as DocumentItemInput[]) : [],
          })
        : createDocument(db, {
            type,
            fromPointId: pointId,
            toPointId,
            comment: typeof data.comment === 'string' ? data.comment : '',
            authorId: user.id,
            items: Array.isArray(data.items) ? (data.items as DocumentItemInput[]) : [],
          })
    res.status(201).json(created)
  })

  // ----- касса: продажи и клиенты -----

  // Каталог для кассы. Те же товары с остатком, но доступны по праву
  // «Оформлять продажи»: продавцу не обязателен доступ к справочнику.
  router.get('/sales/catalog', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const point = resolvePoint(req)
    // При редактировании заказа его собственный резерв не должен уменьшать
    // доступный остаток: продавец видит, сколько ещё можно добавить.
    const rawExcludeSaleId =
      typeof req.query.excludeSaleId === 'string' ? req.query.excludeSaleId : ''
    const excludeSale = rawExcludeSaleId ? ensureSaleAccess(user, rawExcludeSaleId) : null
    res.json(
      productsWithStock(
        listProducts(db),
        point.warehouseId,
        excludeSale?.id ?? '',
      ),
    )
  })

  function ensureSaleAccess(user: UserRecord, saleId: string) {
    const sale = getSale(db, saleId)
    if (!sale) throw notFound('Заказ не найден')
    const allowed = new Set(allowedPointIds(user, allPointIds()))
    if (!sale.pointId || !allowed.has(sale.pointId)) {
      throw forbidden('Нет доступа к этому заказу')
    }
    return sale
  }

  router.get('/sales', (req, res) => {
    const user = requirePermission(req, 'salesView')
    const point = resolvePoint(req)
    let warehouseIds = [point.warehouseId]
    if (asBool(req.query.all) && hasPermission(user, 'canSwitchPoints')) {
      warehouseIds = warehouseIdsForPoints(db, allowedPointIds(user, allPointIds()))
    }
    const query = typeof req.query.query === 'string' ? req.query.query : ''
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : ''
    const status = ['new', 'preorder', 'paid', 'cancelled'].includes(rawStatus)
      ? (rawStatus as SaleStatus)
      : undefined
    const customerId = typeof req.query.customerId === 'string' ? req.query.customerId : ''
    const paging = pageRequest(req, 20, 100)
    if (!paging) {
      res.json(
        listSales(db, {
          warehouseIds,
          query,
          limit: legacyLimit(req),
          status,
          customerId,
        }),
      )
      return
    }
    const page = listSalesPage(db, {
      warehouseIds,
      query,
      status,
      customerId,
      limit: paging.pageSize,
      offset: paging.offset,
    })
    res.json(pageResponse(page.items, page.total, paging, { summary: page.summary }))
  })

  // Предзаказы — тот же заказ, но с фильтром по состоянию. Доступен и тем,
  // кто только оформляет продажи: кассир должен видеть отложенные заказы.
  router.get('/preorders', (req, res) => {
    const user = requireAnyPermission(req, ['salesView', 'salesCreate'])
    const point = resolvePoint(req)
    let warehouseIds = [point.warehouseId]
    if (asBool(req.query.all) && hasPermission(user, 'canSwitchPoints')) {
      warehouseIds = warehouseIdsForPoints(db, allowedPointIds(user, allPointIds()))
    }
    const query = typeof req.query.query === 'string' ? req.query.query : ''
    const paging = pageRequest(req, 25, 100)
    if (!paging) {
      res.json(listPreorders(db, { warehouseIds, query, limit: legacyLimit(req) }))
      return
    }
    const page = listSalesPage(db, {
      warehouseIds,
      query,
      status: 'preorder',
      limit: paging.pageSize,
      offset: paging.offset,
    })
    res.json(pageResponse(page.items, page.total, paging, { summary: page.summary }))
  })

  router.get('/sales/:id', (req, res) => {
    const user = requireAnyPermission(req, ['salesView', 'salesCreate'])
    res.json(ensureSaleAccess(user, req.params.id))
  })

  router.post('/sales', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const data = body(req)
    const pointId =
      typeof data.pointId === 'string' && data.pointId ? data.pointId : resolvePoint(req).id
    const point = ensurePointAccess(user, pointId)
    requireUserShift(user, point.id, 'Создание заказа')
    const items = Array.isArray(data.items) ? (data.items as SaleItemInput[]) : []
    const customer =
      data.customer && typeof data.customer === 'object' && !Array.isArray(data.customer)
        ? (data.customer as Record<string, unknown>)
        : null
    const created = createOrder(db, {
      pointId,
      authorId: user.id,
      customer,
      comment: data.comment,
      items,
      discountPercent: data.discountPercent,
      discountAmount: data.discountAmount,
      promoCode: data.promoCode,
      // Заказ можно сразу создать предзаказом. Уже созданный непроведённый
      // заказ переводится отдельным действием из карточки.
      preorder: data.preorder === true,
    })
    res.status(201).json(created)
  })

  // Правка заказа до проведения. Состав, покупатель, скидка и комментарий
  // пересчитываются на сервере; статус, платежи и склад не меняются.
  router.patch('/sales/:id', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const sale = ensureSaleAccess(user, req.params.id)
    requireSaleShift(user, sale, 'Редактирование заказа')
    const data = body(req)
    const items = Array.isArray(data.items) ? (data.items as SaleItemInput[]) : []
    const customer =
      data.customer && typeof data.customer === 'object' && !Array.isArray(data.customer)
        ? (data.customer as Record<string, unknown>)
        : null
    res.json(
      updateOrder(db, {
        saleId: sale.id,
        authorId: user.id,
        customer,
        comment: data.comment,
        items,
        discountPercent: data.discountPercent,
        discountAmount: data.discountAmount,
        promoCode: data.promoCode,
      }),
    )
  })

  // Удаление непроведённого заказа. Проверки статуса, склада и оплат делает
  // deleteOrder; API дополнительно требует смену на точке заказа.
  router.delete('/sales/:id', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const sale = ensureSaleAccess(user, req.params.id)
    requireSaleShift(user, sale, 'Удаление заказа')
    deleteOrder(db, { saleId: sale.id, authorId: user.id })
    res.json({ ok: true })
  })

  // Платёж сохраняется сразу: незавершённый заказ хранит принятые деньги как
  // предоплату, поэтому оплату можно вносить частями. Переплату сервер
  // отклоняет, а проведение заказа (списание склада) включается только
  // флагом fulfill, когда оплачено всё.
  router.post('/sales/:id/payments', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const sale = ensureSaleAccess(user, req.params.id)
    const data = body(req)
    const rows = Array.isArray(data.payments)
      ? data.payments
      : data.method !== undefined
        ? [{ method: data.method, amount: data.amount }]
        : []
    const updated = payOrder(db, {
      saleId: sale.id,
      authorId: user.id,
      payments: rows as SalePaymentInput[],
      fulfill: data.fulfill === true,
    })
    res.json(updated)
  })

  // Удаление ошибочно принятой оплаты до проведения заказа. Суммы заказа
  // пересчитывает deletePayment; API проверяет доступ и открытую смену точки.
  router.delete('/sales/:id/payments/:paymentId', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const sale = ensureSaleAccess(user, req.params.id)
    requireSaleShift(user, sale, 'Удаление оплаты')
    res.json(
      deletePayment(db, {
        saleId: sale.id,
        paymentId: req.params.paymentId,
        authorId: user.id,
      }),
    )
  })

  // Перевод уже созданного заказа в предзаказ. Доступен только тому, кто
  // оформляет продажи, и только в открытой смене точки заказа. Оплаты и
  // склад не меняются: заказ просто переходит в раздел «Предзаказы».
  router.post('/sales/:id/preorder', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const sale = ensureSaleAccess(user, req.params.id)
    res.json(convertSaleToPreorder(db, sale.id, user.id))
  })

  router.post('/sales/:id/returns', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const sale = ensureSaleAccess(user, req.params.id)
    const data = body(req)
    const items = Array.isArray(data.items) ? data.items : []
    res.status(201).json(
      returnSale(db, {
        saleId: sale.id,
        authorId: user.id,
        items: items as Array<{ productId: unknown; qty: unknown }>,
        refundMethod: data.refundMethod,
        comment: data.comment,
      }),
    )
  })

  router.post('/sales/:id/fulfill', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const sale = ensureSaleAccess(user, req.params.id)
    requireSaleShift(user, sale, 'Проведение заказа')
    res.json(fulfillOrder(db, sale.id, user.id))
  })

  // ----- фискальные регистраторы (ККТ) -----

  // Доступ к устройству проверяется по его точке: подменить id устройства
  // и увидеть чужую кассу нельзя.
  function ensureDeviceAccess(user: UserRecord, deviceId: string) {
    const device = getFiscalDevice(db, deviceId)
    if (!device) throw notFound('Фискальное устройство не найдено')
    ensurePointAccess(user, device.pointId)
    return device
  }

  // Доступ к чеку: по продаже — через её точку (кассир печатает свои чеки),
  // по смене — через точку смены (Z-отчёт печатает тот, кто закрыл смену),
  // служебные документы — через точку устройства.
  function ensureReceiptAccess(user: UserRecord, receiptId: string) {
    const receipt = getFiscalReceipt(db, receiptId)
    if (!receipt) throw notFound('Фискальный чек не найден')
    if (receipt.saleId) {
      ensureSaleAccess(user, receipt.saleId)
    } else if (receipt.shiftId) {
      const shift = getCashShift(db, receipt.shiftId)
      if (!shift) throw notFound('Кассовая смена не найдена')
      ensurePointAccess(user, shift.pointId)
    } else {
      ensureDeviceAccess(user, receipt.deviceId)
    }
    return receipt
  }

  // Список оборудования. Без ?all=1 отдаёт устройства текущей точки, с ним —
  // все доступные: экран «Оборудование» показывает кассы по всем точкам.
  router.get('/fiscal/devices', (req, res) => {
    const user = requirePermission(req, 'fiscalManage')
    const pointIds = asBool(req.query.all)
      ? allowedPointIds(user, allPointIds())
      : [resolvePoint(req).id]
    res.json(listFiscalDevices(db, pointIds))
  })

  router.post('/fiscal/devices', (req, res) => {
    const user = requirePermission(req, 'fiscalManage')
    const data = body(req)
    const pointId =
      typeof data.pointId === 'string' && data.pointId ? data.pointId : resolvePoint(req).id
    ensurePointAccess(user, pointId)
    res.status(201).json(createFiscalDevice(db, { ...data, pointId }))
  })

  // Правка реквизитов и включение/отключение. Точка устройства не меняется.
  router.patch('/fiscal/devices/:id', (req, res) => {
    const user = requirePermission(req, 'fiscalManage')
    const device = ensureDeviceAccess(user, req.params.id)
    res.json(updateFiscalDevice(db, device.id, { ...body(req), pointId: device.pointId }))
  })

  router.delete('/fiscal/devices/:id', (req, res) => {
    const user = requirePermission(req, 'fiscalManage')
    const device = ensureDeviceAccess(user, req.params.id)
    deleteFiscalDevice(db, device.id)
    res.json({ ok: true })
  })

  // Тестовая печать не требует открытой смены: это проверка связи, а не
  // расчёт. Деньги и склад не затрагиваются.
  router.post('/fiscal/devices/:id/test', (req, res) => {
    const user = requirePermission(req, 'fiscalManage')
    const device = ensureDeviceAccess(user, req.params.id)
    res.status(201).json(printTestFiscalReceipt(db, device.id))
  })

  // Журнал чеков для экрана оборудования. ?all=1 — по всем точкам,
  // иначе — по текущей. Фильтры по устройству и заказу необязательны.
  // Чеки конкретной смены доступны кассиру: после закрытия смены он печатает
  // Z-отчёт из браузера и должен видеть его статус.
  router.get('/fiscal/receipts', (req, res) => {
    const shiftId = typeof req.query.shiftId === 'string' ? req.query.shiftId : ''
    const user = shiftId
      ? requireAnyPermission(req, ['fiscalManage', 'salesCreate', 'reportsView'])
      : requirePermission(req, 'fiscalManage')
    const shift = shiftId ? getCashShift(db, shiftId) : null
    if (shiftId && !shift) throw notFound('Кассовая смена не найдена')
    if (shift) ensurePointAccess(user, shift.pointId)
    const pointIds = shift
      ? [shift.pointId]
      : asBool(req.query.all)
        ? allowedPointIds(user, allPointIds())
        : [resolvePoint(req).id]
    const saleId = typeof req.query.saleId === 'string' ? req.query.saleId : ''
    if (saleId) ensureSaleAccess(user, saleId)
    const limit = Number(req.query.limit)
    res.json(
      listFiscalReceipts(db, {
        pointIds,
        deviceId: typeof req.query.deviceId === 'string' ? req.query.deviceId : undefined,
        saleId: saleId || undefined,
        shiftId: shiftId || undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
      }),
    )
  })

  // Повтор несостоявшегося чека. Уже напечатанный чек не повторяется:
  // второй фискальный документ на тот же расчёт недопустим.
  router.post('/fiscal/receipts/:id/retry', (req, res) => {
    const user = requireAnyPermission(req, ['fiscalManage', 'salesCreate'])
    const receipt = ensureReceiptAccess(user, req.params.id)
    assertFiscalEnabled(db)
    res.json(retryFiscalReceipt(db, receipt.id))
  })

  // Копия зарегистрированного чека: новый ФД на тот же расчёт. Нужна, если
  // покупатель потерял бумажный чек, — но только по уже пробитому документу.
  router.post('/fiscal/receipts/:id/copy', (req, res) => {
    const user = requirePermission(req, 'fiscalManage')
    const receipt = getFiscalReceipt(db, req.params.id)
    if (!receipt) throw notFound('Фискальный чек не найден')
    ensureDeviceAccess(user, receipt.deviceId)
    res.status(201).json(queueReceiptCopy(db, receipt.id))
  })

  // Данные для печати из браузера. Кассир получает снимок чека и адрес
  // локального веб-сервера АТОЛ: изменить суммы он не может — печатается
  // ровно то, что сохранено при расчёте.
  router.get('/fiscal/receipts/:id/print', (req, res) => {
    const user = requireAnyPermission(req, ['fiscalManage', 'salesCreate'])
    const receipt = ensureReceiptAccess(user, req.params.id)
    assertFiscalEnabled(db)
    res.json(receiptPrintData(db, receipt.id))
  })

  // ККТ напечатала чек: браузер вернул ФД и ФПД. Только эти реквизиты
  // переводят чек в printed — «напечатано» без номера документа не бывает.
  router.post('/fiscal/receipts/:id/printed', (req, res) => {
    const user = requireAnyPermission(req, ['fiscalManage', 'salesCreate'])
    const receipt = ensureReceiptAccess(user, req.params.id)
    const data = body(req)
    res.json(
      markReceiptPrinted(db, receipt.id, {
        fdNumber: data.fdNumber,
        fiscalSign: data.fiscalSign,
        shiftNumber: data.shiftNumber,
        printedAt: data.printedAt,
      }),
    )
  })

  // Чек сознательно не выдан: очередь не должна висеть, а расхождение
  // остаётся видимым в журнале как «без чека».
  router.post('/fiscal/receipts/:id/skip', (req, res) => {
    const user = requireAnyPermission(req, ['fiscalManage', 'salesCreate'])
    const receipt = ensureReceiptAccess(user, req.params.id)
    res.json(skipFiscalReceipt(db, receipt.id, body(req).reason))
  })

  // Ручная обработка очереди: нужна сетевому провайдеру после обрыва связи,
  // когда чек остался в статусе queued. Клиент дожидается ответа.
  router.post('/fiscal/queue/process', async (req, res, next) => {
    try {
      const user = requirePermission(req, 'fiscalManage')
      assertFiscalEnabled(db)
      await flushFiscalQueue(db)
      const pointIds = asBool(req.query.all)
        ? allowedPointIds(user, allPointIds())
        : [resolvePoint(req).id]
      res.json(listFiscalReceipts(db, { pointIds, limit: 50 }))
    } catch (error) {
      next(error)
    }
  })

  // Предупреждения по оборудованию: очередь, ошибки печати, срок ФН.
  router.get('/fiscal/alerts', (req, res) => {
    const user = requirePermission(req, 'fiscalManage')
    const pointIds = asBool(req.query.all)
      ? allowedPointIds(user, allPointIds())
      : [resolvePoint(req).id]
    res.json(fiscalAlerts(db, pointIds))
  })

  // ----- перемещения между складами -----

  // Доступ к перемещению есть у обеих сторон: отправитель видит, что уехало,
  // получатель — что едет к нему. Этого достаточно и для истории, и для
  // подтверждения приёмки.
  function ensureTransferAccess(user: UserRecord, documentId: string) {
    const document = getDocument(db, documentId)
    if (!document || document.type !== 'transfer') throw notFound('Перемещение не найдено')
    const allowed = new Set(allowedPointIds(user, allPointIds()))
    const visible =
      (document.fromPointId !== null && allowed.has(document.fromPointId)) ||
      (document.toPointId !== null && allowed.has(document.toPointId))
    if (!visible) throw forbidden('Нет доступа к этому перемещению')
    return document
  }

  // История и текущие перемещения. По умолчанию — выбранная точка, «все
  // точки» доступно тем, кто и так может переключаться. Фильтры: статус,
  // период и поиск по номеру, комментарию или автору.
  router.get('/transfers', (req, res) => {
    const user = requireAnyPermission(req, ['transferCreate', 'stockView', 'documentsView'])
    const point = resolvePoint(req)
    let warehouseIds = [point.warehouseId]
    if (asBool(req.query.all) && hasPermission(user, 'canSwitchPoints')) {
      warehouseIds = warehouseIdsForPoints(db, allowedPointIds(user, allPointIds()))
    }
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : ''
    const transferStatus = (
      ['draft', 'in_transit', 'done', 'cancelled', 'pending'] as const
    ).includes(rawStatus as 'draft')
      ? (rawStatus as 'draft' | 'in_transit' | 'done' | 'cancelled' | 'pending')
      : undefined
    const today = normalizeReportDate(undefined)
    const monthStart = `${today.slice(0, 8)}01`
    const from = normalizeReportDate(req.query.from, new Date(`${monthStart}T00:00:00`))
    const to = normalizeReportDate(req.query.to)
    if (from > to) throw badRequest('Начало периода больше конца')
    const range = reportRange(from, to)
    const filter = {
      warehouseIds,
      type: 'transfer' as DocumentType,
      query: typeof req.query.query === 'string' ? req.query.query : '',
      transferStatus,
      dateFrom: range.fromIso,
      dateTo: range.toIso,
    }
    const paging = pageRequest(req, 25, 100)
    if (!paging) {
      res.json(listDocuments(db, { ...filter, limit: legacyLimit(req) }))
      return
    }
    const total = countDocuments(db, filter)
    res.json(
      pageResponse(
        listDocuments(db, { ...filter, limit: paging.pageSize, offset: paging.offset }),
        total,
        paging,
      ),
    )
  })

  // Остатки склада-отправителя для формы перемещения. Отдельный маршрут:
  // кладовщику с правом «Перемещения» не нужен доступ ко всему каталогу,
  // но остатки своей точки он видеть должен.
  router.get('/transfers/stock', (req, res) => {
    const user = requirePermission(req, 'transferCreate')
    const pointId =
      typeof req.query.pointId === 'string' && req.query.pointId
        ? req.query.pointId
        : resolvePoint(req).id
    const point = ensurePointAccess(user, pointId)
    res.json({ point, rows: listStockRows(db, point.warehouseId) })
  })

  router.get('/transfers/:id', (req, res) => {
    const user = requirePermission(req, 'transferCreate')
    res.json(ensureTransferAccess(user, req.params.id))
  })

  // Создание черновика: остатки не меняются до подтверждения приёмки.
  router.post('/transfers', (req, res) => {
    const user = requirePermission(req, 'transferCreate')
    const data = body(req)
    const fromPointId =
      typeof data.fromPointId === 'string' && data.fromPointId
        ? data.fromPointId
        : resolvePoint(req).id
    ensurePointAccess(user, fromPointId)
    if (typeof data.toPointId !== 'string' || !data.toPointId) {
      throw badRequest('Выберите точку, куда перемещается товар')
    }
    ensurePointAccess(user, data.toPointId)
    res.status(201).json(
      createTransfer(db, {
        fromPointId,
        toPointId: data.toPointId,
        comment: typeof data.comment === 'string' ? data.comment : '',
        authorId: user.id,
        items: Array.isArray(data.items) ? (data.items as DocumentItemInput[]) : [],
      }),
    )
  })

  // Отправка: документ переходит в «в пути», товар закрепляется за ним.
  router.post('/transfers/:id/ship', (req, res) => {
    const user = requirePermission(req, 'transferCreate')
    const document = ensureTransferAccess(user, req.params.id)
    if (!document.fromPointId) throw badRequest('У перемещения нет склада-отправителя')
    ensurePointAccess(user, document.fromPointId)
    res.json(shipTransfer(db, document.id, user.id))
  })

  // Подтверждение приёмки: остатки меняются на обоих складах. Подтверждает
  // получатель — у него есть доступ к точке назначения.
  router.post('/transfers/:id/confirm', (req, res) => {
    const user = requirePermission(req, 'transferCreate')
    const document = ensureTransferAccess(user, req.params.id)
    if (!document.toPointId) throw badRequest('У перемещения нет склада-получателя')
    ensurePointAccess(user, document.toPointId)
    res.json(confirmTransfer(db, document.id, user.id))
  })

  router.post('/transfers/:id/cancel', (req, res) => {
    const user = requirePermission(req, 'transferCreate')
    const document = ensureTransferAccess(user, req.params.id)
    res.json(cancelTransfer(db, document.id, user.id))
  })

  // ----- отчёты за период и журнал кассы -----

  router.get('/reports/period', (req, res) => {
    const user = requirePermission(req, 'reportsView')
    const point = resolvePoint(req)
    let pointIds = [point.id]
    if (asBool(req.query.all) && hasPermission(user, 'canSwitchPoints')) {
      pointIds = allowedPointIds(user, allPointIds())
    }
    const today = normalizeReportDate(undefined)
    const from = normalizeReportDate(req.query.from, new Date(`${today.slice(0, 8)}01T00:00:00`))
    const to = normalizeReportDate(req.query.to)
    if (from > to) throw badRequest('Начало периода больше конца')
    res.json(buildPeriodReport(db, { pointIds, from, to }))
  })

  // Журнал денег доступен всегда — и при открытой смене, и после закрытия.
  // Показывает продажи, предоплаты, возвраты, внесения и расходы; ссылка на
  // заказ есть у каждой продажи и возврата.
  router.get('/cash/journal', (req, res) => {
    const user = requireAnyPermission(req, ['reportsView', 'salesView'])
    const point = resolvePoint(req)
    let pointIds = [point.id]
    if (asBool(req.query.all) && hasPermission(user, 'canSwitchPoints')) {
      pointIds = allowedPointIds(user, allPointIds())
    }
    const today = normalizeReportDate(undefined)
    const from = normalizeReportDate(req.query.from, new Date(`${today.slice(0, 8)}01T00:00:00`))
    const to = normalizeReportDate(req.query.to)
    if (from > to) throw badRequest('Начало периода больше конца')
    const rawKind = typeof req.query.kind === 'string' ? req.query.kind : ''
    const kinds: CashJournalKind[] = [
      'sale',
      'prepayment',
      'refund',
      'cash_in',
      'cash_out',
      'opening',
    ]
    const kind = kinds.includes(rawKind as CashJournalKind)
      ? (rawKind as CashJournalKind)
      : undefined
    const rawDirection = typeof req.query.direction === 'string' ? req.query.direction : ''
    const direction = rawDirection === 'in' || rawDirection === 'out' ? rawDirection : undefined
    const paging = pageRequest(req, 50, 200)
    const limit = paging
      ? paging.pageSize
      : Math.min(Math.max(legacyLimit(req), 1), 500)
    const offset = paging ? paging.offset : 0
    const journal = buildCashJournal(db, {
      pointIds,
      from,
      to,
      kind,
      direction,
      query: typeof req.query.query === 'string' ? req.query.query : '',
      limit,
      offset,
    })
    res.json({
      ...journal,
      page: paging?.page ?? 1,
      pageSize: limit,
      pageCount: Math.max(1, Math.ceil(journal.total / limit)),
    })
  })

  // ----- кассовые смены -----

  router.get('/cash/shift/current', (req, res) => {
    const user = requireAnyPermission(req, ['salesView', 'salesCreate', 'reportsView'])
    const point = resolvePoint(req)
    res.json(currentShiftState(db, point.id, user.id))
  })

  router.get('/cash/shifts', (req, res) => {
    const user = requireAnyPermission(req, ['salesView', 'salesCreate', 'reportsView'])
    const point = resolvePoint(req)
    const state = currentShiftState(db, point.id, user.id)
    // История строится по точке, доступ к которой уже проверен resolvePoint.
    res.json(state.history)
  })

  router.get('/cash/shifts/:id', (req, res) => {
    const user = requireAnyPermission(req, ['salesView', 'salesCreate', 'reportsView'])
    const shift = getCashShift(db, req.params.id)
    if (!shift) throw notFound('Смена не найдена')
    ensurePointAccess(user, shift.pointId)
    res.json(shift)
  })

  router.post('/cash/shifts/open', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const data = body(req)
    // Точку можно выбрать в модалке открытия смены. Без явного выбора
    // работает текущая точка, но сервер всё равно проверяет доступ.
    const current = resolvePoint(req)
    const pointId =
      typeof data.pointId === 'string' && data.pointId ? data.pointId : current.id
    const point = ensurePointAccess(user, pointId)
    if (point.id !== current.id && !hasPermission(user, 'canSwitchPoints')) {
      throw forbidden('Переключение торговых точек недоступно')
    }
    res.status(201).json(
      openShift(db, {
        pointId: point.id,
        authorId: user.id,
        openingCash: data.openingCash,
        comment: data.comment,
      }),
    )
  })

  router.post('/cash/shifts/current/operations', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const point = resolvePoint(req)
    const data = body(req)
    res.status(201).json(
      addCashOperation(db, {
        pointId: point.id,
        authorId: user.id,
        type: data.type,
        amount: data.amount,
        comment: data.comment,
      }),
    )
  })

  router.post('/cash/shifts/current/preview-close', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const point = resolvePoint(req)
    const data = body(req)
    res.json(previewCloseShift(db, point.id, data.actualCash, data.actualCard, user.id))
  })

  router.post('/cash/shifts/current/close', (req, res) => {
    const user = requirePermission(req, 'salesCreate')
    const point = resolvePoint(req)
    const data = body(req)
    res.json(
      closeShift(db, {
        pointId: point.id,
        authorId: user.id,
        actualCash: data.actualCash,
        actualCard: data.actualCard,
        closeWithDiscrepancy: data.closeWithDiscrepancy === true,
        note: data.note,
      }),
    )
  })

  // ----- промокоды -----

  // Кассе нужен только действующий процент по коду. Список и правку
  // промокодов видит и делает администратор.
  router.get('/promo-codes/lookup', (req, res) => {
    requirePermission(req, 'salesCreate')
    const code = typeof req.query.code === 'string' ? req.query.code : ''
    const promo = findPromoCode(db, code, true)
    if (!promo) throw notFound('Промокод не найден или отключён')
    res.json(promo)
  })

  router.get('/promo-codes', (req, res) => {
    requireAdmin(req)
    res.json(listPromoCodes(db))
  })

  router.post('/promo-codes', (req, res) => {
    requireAdmin(req)
    const data = body(req)
    res
      .status(201)
      .json(createPromoCode(db, { code: data.code, percent: data.percent, active: data.active }))
  })

  router.patch('/promo-codes/:id', (req, res) => {
    requireAdmin(req)
    const data = body(req)
    res.json(
      updatePromoCode(db, req.params.id, {
        code: data.code,
        percent: data.percent,
        active: data.active,
      }),
    )
  })

  router.delete('/promo-codes/:id', (req, res) => {
    requireAdmin(req)
    deletePromoCode(db, req.params.id)
    res.json({ ok: true })
  })

  // Клиенты: справочник, карточка и история заказов. Поиск на кассе тоже
  // ходит сюда — активные карточки приходят без архива. Карточка создаётся
  // вручную здесь либо автоматически при первой продаже покупателю.
  router.get('/customers', (req, res) => {
    requireAnyPermission(req, ['customersView', 'customersManage', 'salesCreate', 'salesView'])
    const query = typeof req.query.query === 'string' ? req.query.query : ''
    const archivedOnly = asBool(req.query.archived)
    const paging = pageRequest(req, 24, 100)
    if (!paging) {
      const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 500)
      res.json(listCustomers(db, query, limit, archivedOnly))
      return
    }
    const total = countCustomers(db, query, archivedOnly)
    res.json(
      pageResponse(
        listCustomers(db, query, paging.pageSize, archivedOnly, paging.offset),
        total,
        paging,
      ),
    )
  })

  router.get('/customers/:id', (req, res) => {
    const user = requireAnyPermission(req, [
      'customersView',
      'customersManage',
      'salesCreate',
      'salesView',
    ])
    const warehouseIds = warehouseIdsForPoints(db, allowedPointIds(user, allPointIds()))
    const customer = getCustomerDetail(db, req.params.id, warehouseIds)
    if (!customer) throw notFound('Клиент не найден')
    res.json(customer)
  })

  // Сводка «Купленные товары» для карточки клиента. Загружается отдельно:
  // история заказов уже пришла вместе с карточкой, а позиции нужны только
  // при открытии модального окна.
  router.get('/customers/:id/purchases', (req, res) => {
    const user = requireAnyPermission(req, [
      'customersView',
      'customersManage',
      'salesCreate',
      'salesView',
    ])
    if (!getCustomer(db, req.params.id)) throw notFound('Клиент не найден')
    const warehouseIds = warehouseIdsForPoints(db, allowedPointIds(user, allPointIds()))
    res.json(getCustomerPurchases(db, req.params.id, warehouseIds))
  })

  router.post('/customers', (req, res) => {
    requireAnyPermission(req, ['customersManage', 'salesCreate'])
    const data = body(req)
    res.status(201).json(
      createCustomer(db, {
        name: data.name,
        phone: data.phone,
        email: data.email,
        address: data.address,
        note: data.note,
      }),
    )
  })

  router.patch('/customers/:id', (req, res) => {
    requirePermission(req, 'customersManage')
    const data = body(req)
    res.json(
      updateCustomer(db, req.params.id, {
        name: data.name,
        phone: data.phone,
        email: data.email,
        address: data.address,
        note: data.note,
        archived: data.archived,
      }),
    )
  })

  // ----- пользователи (только администратор) -----

  // Права из формы: неизвестные точки отбрасываются, отсутствующие поля
  // сохраняют текущее значение — частичное обновление не сбрасывает галочки.
  function permissionsInput(
    data: Record<string, unknown>,
    fallback: UserPermissions,
  ): UserPermissions {
    const raw =
      data.permissions && typeof data.permissions === 'object' && !Array.isArray(data.permissions)
        ? (data.permissions as Record<string, unknown>)
        : {}
    const validIds = allPointIds()
    if (Array.isArray(raw.points)) {
      const unknown = raw.points.filter(
        (id) => typeof id !== 'string' || !validIds.includes(id),
      )
      if (unknown.length > 0) throw badRequest('Выбрана недоступная торговая точка')
    }
    if (raw.points !== undefined && raw.points !== 'all' && !Array.isArray(raw.points)) {
      throw badRequest('Список торговых точек указан неверно')
    }
    return normalizePermissions({ ...fallback, ...raw }, fallback.points, fallback)
  }

  function ensurePointsAssigned(permissions: UserPermissions): void {
    if (permissions.points !== 'all' && permissions.points.length === 0) {
      throw badRequest('Выберите хотя бы одну торговую точку для пользователя')
    }
  }

  router.get('/users', (req, res) => {
    requireAdmin(req)
    res.json(listUsers(db).map(toPublicUser))
  })

  router.post('/users', (req, res) => {
    requireAdmin(req)
    const data = body(req)
    const login = validateLogin(data.login)
    if (getUserByLogin(db, login)) throw new HttpError(409, 'Такой логин уже занят')
    const role = data.role === 'admin' ? 'admin' : 'user'
    const password = validatePassword(data.password)
    const permissions =
      role === 'admin' ? ADMIN_PERMISSIONS : permissionsInput(data, DEFAULT_USER_PERMISSIONS)
    if (role !== 'admin') ensurePointsAssigned(permissions)

    const created = insertUser(db, {
      login,
      name: requireString(data.name, 'Имя', 100),
      passwordHash: hashPassword(password),
      role,
      permissions,
    })
    res.status(201).json(toPublicUser(created))
  })

  router.patch('/users/:id', (req, res) => {
    const admin = requireAdmin(req)
    const target = getUserById(db, req.params.id)
    if (!target) throw notFound('Пользователь не найден')
    const data = body(req)

    const role = data.role === 'admin' || data.role === 'user' ? data.role : target.role
    const active = typeof data.active === 'boolean' ? data.active : target.active

    if (target.id === admin.id && (role !== target.role || active !== target.active)) {
      throw badRequest('Нельзя изменить свою роль или заблокировать себя')
    }
    if (
      target.role === 'admin' &&
      (role !== 'admin' || !active) &&
      countOtherAdmins(db, target.id) === 0
    ) {
      throw badRequest('Это последний администратор: сначала назначьте другого')
    }

    let login = target.login
    if (data.login !== undefined) {
      login = validateLogin(data.login)
      const existing = getUserByLogin(db, login)
      if (existing && existing.id !== target.id) throw new HttpError(409, 'Такой логин уже занят')
    }

    const permissions =
      role === 'admin'
        ? ADMIN_PERMISSIONS
        : permissionsInput(data, target.permissions)
    if (role !== 'admin') ensurePointsAssigned(permissions)

    const passwordHash =
      data.password === undefined || data.password === ''
        ? undefined
        : hashPassword(validatePassword(data.password))

    const updated = updateUser(db, target.id, {
      login,
      name: data.name === undefined ? undefined : requireString(data.name, 'Имя', 100),
      role,
      active,
      permissions,
      passwordHash,
    })
    if (!updated) throw notFound('Пользователь не найден')
    // Новый пароль или блокировка закрывают прежние сессии пользователя.
    if (passwordHash || !active) deleteUserSessions(db, target.id)
    res.json(toPublicUser(updated))
  })

  router.delete('/users/:id', (req, res) => {
    const admin = requireAdmin(req)
    if (req.params.id === admin.id) throw badRequest('Нельзя удалить свою учётную запись')
    const target = getUserById(db, req.params.id)
    if (!target) throw notFound('Пользователь не найден')
    if (target.role === 'admin' && countOtherAdmins(db, target.id) === 0) {
      throw badRequest('Это последний администратор: сначала назначьте другого')
    }
    deleteUserSessions(db, target.id)
    deleteUser(db, target.id)
    res.json({ ok: true })
  })

  // ----- реквизиты организации (для печати документов) -----

  router.get('/company', (req, res) => {
    requireUser(req)
    res.json(getCompany(db))
  })

  router.patch('/company', (req, res) => {
    requireAdmin(req)
    const data = body(req)
    const company: CompanyInfo = {
      name: optionalString(data.name, 200),
      inn: optionalString(data.inn, 20),
      kpp: optionalString(data.kpp, 20),
      ogrn: optionalString(data.ogrn, 20),
      address: optionalString(data.address, 300),
      phone: optionalString(data.phone, 40),
      email: optionalString(data.email, 100),
    }
    res.json(setCompany(db, company))
  })

  // ----- режим работы CRM -----

  // Режим читают все: от него зависит, какие кнопки показывать кассиру.
  // Меняет его только администратор — это переключатель между учётной CRM и
  // CRM с фискальными чеками.
  router.get('/settings', (req, res) => {
    requireUser(req)
    res.json(getAppSettings(db))
  })

  router.patch('/settings', (req, res) => {
    requireAdmin(req)
    const data = body(req)
    if (typeof data.fiscalEnabled !== 'boolean') {
      throw badRequest('Поле fiscalEnabled должно быть true или false')
    }
    const before = getAppSettings(db)
    const settings = setAppSettings(db, { fiscalEnabled: data.fiscalEnabled })
    // Выключение режима не оставляет «висящих» чеков: они закрываются как
    // «без чека», чтобы журнал оборудования не показывал вечную очередь.
    let skipped = 0
    if (before.fiscalEnabled && !settings.fiscalEnabled) {
      skipped = markQueuedReceiptsSkipped(db, 'Фискализация выключена в настройках CRM')
    }
    res.json({ ...settings, skippedReceipts: skipped })
  })

  // ----- журнал действий -----

  router.get('/audit/options', (req, res) => {
    requirePermission(req, 'auditView')
    res.json(auditOptions(db))
  })

  router.get('/audit', (req, res) => {
    requirePermission(req, 'auditView')
    const paging = pageRequest(req, 50, 200) ?? { page: 1, pageSize: 50, offset: 0 }
    const query = {
      ...paging,
      action: typeof req.query.action === 'string' ? req.query.action.slice(0, 120) : undefined,
      entity: typeof req.query.entity === 'string' ? req.query.entity.slice(0, 80) : undefined,
      result: typeof req.query.result === 'string' ? req.query.result : undefined,
      userId: typeof req.query.userId === 'string' ? req.query.userId : undefined,
      pointId: typeof req.query.pointId === 'string' ? req.query.pointId : undefined,
      search: typeof req.query.search === 'string' ? req.query.search.slice(0, 200) : undefined,
      from: typeof req.query.from === 'string' ? req.query.from : undefined,
      to: typeof req.query.to === 'string' ? req.query.to : undefined,
    }
    const { items, total } = queryAudit(db, query)
    res.json(pageResponse(items, total, paging))
  })

  router.get('/audit/export', (req, res) => {
    requirePermission(req, 'auditView')
    const { items } = queryAudit(db, {
      page: 1,
      pageSize: 5000,
      action: typeof req.query.action === 'string' ? req.query.action.slice(0, 120) : undefined,
      entity: typeof req.query.entity === 'string' ? req.query.entity.slice(0, 80) : undefined,
      result: typeof req.query.result === 'string' ? req.query.result : undefined,
      userId: typeof req.query.userId === 'string' ? req.query.userId : undefined,
      pointId: typeof req.query.pointId === 'string' ? req.query.pointId : undefined,
      search: typeof req.query.search === 'string' ? req.query.search.slice(0, 200) : undefined,
      from: typeof req.query.from === 'string' ? req.query.from : undefined,
      to: typeof req.query.to === 'string' ? req.query.to : undefined,
    })
    const table: ExportTable = {
      title: 'Журнал действий',
      subtitle: `Записей: ${items.length}. Хранение: 365 дней.`,
      summary: [
        { label: 'Всего', value: items.length, format: 'int' },
        { label: 'Успешных', value: items.filter((item) => item.result === 'success').length, format: 'int' },
        { label: 'Ошибок', value: items.filter((item) => item.result === 'failure').length, tone: 'danger', format: 'int' },
      ],
      columns: [
        { label: 'Дата и время', width: 150 },
        { label: 'Пользователь', width: 120 },
        { label: 'Действие', width: 170 },
        { label: 'Объект', width: 100 },
        { label: 'ID объекта', width: 120 },
        { label: 'Точка', width: 120 },
        { label: 'Результат', width: 90, align: 'center' },
        { label: 'IP', width: 110 },
        { label: 'Детали', width: 360 },
      ],
      rows: items.map((item) => [
        item.createdAt.replace('T', ' ').slice(0, 19),
        item.userLogin || '—',
        item.action,
        item.entity || '—',
        item.entityId || '—',
        item.pointName || '—',
        item.result === 'success' ? 'Успешно' : 'Ошибка',
        item.ip || '—',
        item.details,
      ]),
    }
    const file = Buffer.from(buildXls(table), 'utf8')
    res.setHeader('Content-Type', 'application/vnd.ms-excel; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="zhurnal-deystviy.xls"`)
    res.end(file)
  })

  // Ошибки в одном месте: пользователю — текст, в консоль — подробности.
  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const parserStatus = bodyParserStatus(error)
    const status = error instanceof HttpError ? error.status : parserStatus
    if (status >= 500) console.error('[api]', error)
    const message =
      error instanceof HttpError
        ? error.message
        : status === 413
          ? 'Запрос слишком большой'
          : status === 400
            ? 'Некорректный запрос'
            : 'Внутренняя ошибка сервера'
    res.locals.auditMessage = message
    res.status(status).json({ error: message })
  })

  return router
}


// body-parser помечает свои ошибки статусом (413 на превышение лимита,
// 400 на битый JSON). Без этого клиент получал 500 вместо понятной причины.
function bodyParserStatus(error: unknown): number {
  if (typeof error !== 'object' || error === null) return 500
  const candidate = error as { status?: unknown; statusCode?: unknown }
  const raw = typeof candidate.status === 'number' ? candidate.status : candidate.statusCode
  if (typeof raw !== 'number' || raw < 400 || raw >= 500) return 500
  return raw
}
