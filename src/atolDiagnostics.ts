// Диагностика доступа браузера к веб-серверу АТОЛ (по умолчанию
// http://127.0.0.1:16732).
//
// Зачем это нужно. Браузер отдаёт одну и ту же ошибку `TypeError: Failed to
// fetch` для разных причин, и по ней невозможно понять, что случилось:
//  1. CSP страницы CRM запрещает запрос (директива `connect-src`);
//  2. страница открыта по HTTP, а Chrome 142+ блокирует из незащищённого
//     контекста любые обращения к локальной сети (Local Network Access);
//  3. сайту запрещён доступ к локальной сети в настройках самого Chrome;
//  4. веб-сервер АТОЛ не отвечает (не запущен или другой порт);
//  5. веб-сервер отвечает, но не отдаёт `Access-Control-Allow-Origin`.
//
// Отличить их можно: запрос в режиме `no-cors` не требует CORS, поэтому его
// успех означает «сервер доступен, дело в CORS». Нарушение CSP ловится
// событием `securitypolicyviolation`, а состояние разрешения — через
// `navigator.permissions`. Всё это собрано здесь, чтобы экран «Оборудование»
// показывал кассиру понятную причину, а не «Failed to fetch».

export type AtolAccessReason =
  | 'ok'
  | 'csp'
  | 'insecure-context'
  | 'lna-denied'
  | 'cors'
  | 'unreachable'

export type AtolLnaPermission = 'granted' | 'denied' | 'prompt' | 'unknown'

export interface AtolDiagnostics {
  // Адрес, который проверяли (без /api/v2 и без слэша на конце).
  url: string
  reason: AtolAccessReason
  // Страница открыта по HTTPS (или с localhost)? Chrome требует этого для
  // обращений к локальной сети.
  secureContext: boolean
  chromeVersion: number | null
  lnaPermission: AtolLnaPermission
  // Нарушенная директива CSP, если запрос заблокировала политика страницы.
  cspDirective: string
  // Запрос в режиме no-cors дошёл до сервера: сервер жив, блокирует CORS.
  reachable: boolean
  // Текст ошибки браузера (для журнала и техподдержки).
  error: string
  summary: string
  hint: string
  details: string[]
}

export interface AtolDiagnosticsDeps {
  fetchImpl?: typeof fetch
  secureContext?: boolean
  userAgent?: string
  queryPermission?: (name: string) => Promise<string>
  // Подписка на securitypolicyviolation; возвращает функцию отписки.
  watchCsp?: (handler: (directive: string, blockedUri: string) => void) => () => void
  timeoutMs?: number
}

// Имена разрешения в разных сборках Chrome: сначала актуальное, затем
// прежние названия эксперимента Private Network Access.
const LNA_PERMISSIONS = ['local-network-access', 'local-network', 'private-network-access']

function chromeMajor(userAgent: string): number | null {
  const match = /Chrome\/(\d+)/.exec(userAgent)
  if (!match) return null
  const version = Number(match[1])
  return Number.isFinite(version) ? version : null
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '').replace(/\/api\/v\d+$/i, '')
  return trimmed || 'http://127.0.0.1:16732'
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

async function queryPermission(
  query: ((name: string) => Promise<string>) | undefined,
): Promise<AtolLnaPermission> {
  if (!query) return 'unknown'
  for (const name of LNA_PERMISSIONS) {
    try {
      const state = await query(name)
      if (state === 'granted' || state === 'denied' || state === 'prompt') return state
    } catch {
      // Браузер не знает такое разрешение — пробуем следующее имя.
    }
  }
  return 'unknown'
}

// Одиночный запрос с таймаутом. Возвращает ошибку вместо исключения: для
// диагностики важен сам факт «дошло / не дошло».
async function probe(
  fetchImpl: typeof fetch,
  url: string,
  mode: RequestMode,
  timeoutMs: number,
): Promise<{ ok: boolean; error: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    await fetchImpl(url, {
      method: 'GET',
      mode,
      cache: 'no-store',
      signal: controller.signal,
      // Учётные данные не нужны: веб-сервер АТОЛ локальный и без авторизации.
      credentials: 'omit',
    })
    return { ok: true, error: '' }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  } finally {
    clearTimeout(timer)
  }
}


// Главная функция: проверяет адрес и объясняет причину отказа.
export async function diagnoseAtolAccess(
  rawUrl: string,
  deps: AtolDiagnosticsDeps = {},
): Promise<AtolDiagnostics> {
  const url = normalizeUrl(rawUrl)
  const target = `${url}/stat/requests`
  const fetchImpl = deps.fetchImpl ?? fetch
  const secureContext =
    deps.secureContext ??
    (typeof window !== 'undefined' ? window.isSecureContext !== false : false)
  const userAgent = deps.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')
  const query =
    deps.queryPermission ??
    (typeof navigator !== 'undefined' && navigator.permissions
      ? (name: string) =>
          navigator.permissions.query({ name: name as PermissionName }).then((status) => status.state)
      : undefined)
  const watchCsp =
    deps.watchCsp ??
    (typeof document !== 'undefined'
      ? (handler: (directive: string, blockedUri: string) => void) => {
          const listener = (event: SecurityPolicyViolationEvent) => {
            const blocked = event.blockedURI || ''
            if (!blocked.includes(url.replace(/^https?:/, ''))) return
            handler(
              event.violatedDirective || event.effectiveDirective || 'connect-src',
              blocked,
            )
          }
          document.addEventListener('securitypolicyviolation', listener)
          return () => document.removeEventListener('securitypolicyviolation', listener)
        }
      : undefined)
  const timeoutMs = deps.timeoutMs ?? 4_000

  let cspDirective = ''
  const stopWatch = watchCsp?.((directive) => {
    cspDirective = directive
  })

  let corsError = ''
  let reachable = false
  try {
    // 1. Обычный CORS-запрос — так работает и печать. Успех: всё в порядке.
    const cors = await probe(fetchImpl, target, 'cors', timeoutMs)
    if (cors.ok) {
      return finish({
        url,
        secureContext,
        chromeVersion: chromeMajor(userAgent),
        lnaPermission: await queryPermission(query),
        cspDirective,
        reachable: true,
        error: '',
        reason: 'ok',
        summary: 'Веб-сервер АТОЛ доступен из браузера CRM.',
        hint: '',
      })
    }
    corsError = cors.error

    // 2. Запрос без CORS. Если он проходит, сервер жив и отвечает, а мешает
    //    именно отсутствие Access-Control-Allow-Origin.
    const opaque = await probe(fetchImpl, target, 'no-cors', timeoutMs)
    reachable = opaque.ok
  } finally {
    stopWatch?.()
  }

  const permission = await queryPermission(query)
  const base = {
    url,
    secureContext,
    chromeVersion: chromeMajor(userAgent),
    lnaPermission: permission,
    cspDirective,
    reachable,
    error: corsError,
  }

  if (cspDirective) {
    return finish({
      ...base,
      reason: 'csp',
      summary: `Запрос заблокирован политикой безопасности страницы (CSP, ${cspDirective}).`,
      hint:
        'Обновите страницу сочетанием Ctrl+F5: в актуальной версии CRM CSP разрешает ' +
        'запросы к http и https. Если ошибка осталась — передайте администратору ' +
        'директиву из сообщения.',
    })
  }

  if (reachable) {
    return finish({
      ...base,
      reason: 'cors',
      summary:
        'Веб-сервер АТОЛ отвечает, но не разрешает запросы с адреса CRM ' +
        '(в ответе нет заголовка Access-Control-Allow-Origin).',
      hint:
        'Это ограничение самого веб-сервера АТОЛ: браузер обязан его соблюдать, и обойти ' +
        'его из CRM нельзя. Проверьте в настройках веб-сервера список разрешённых ' +
        'источников (origin) и добавьте адрес CRM.',
    })
  }

  if (!secureContext) {
    return finish({
      ...base,
      reason: 'insecure-context',
      summary:
        'CRM открыта по HTTP, а Chrome 142+ блокирует из незащищённых страниц любые ' +
        'обращения к локальной сети, в том числе к 127.0.0.1.',
      hint:
        'Веб-сервер АТОЛ и CORS здесь ни при чём — запрос даже не уходит. Откройте CRM ' +
        'по HTTPS (адрес вида https://…) и повторите проверку: браузер спросит ' +
        '«Доступ к локальной сети», нажмите «Разрешить».',
    })
  }

  if (permission === 'denied') {
    return finish({
      ...base,
      reason: 'lna-denied',
      summary: 'Браузеру запрещён доступ к локальной сети для этого сайта.',
      hint:
        'Нажмите значок слева от адреса → «Доступ к локальной сети» → «Разрешить» (или ' +
        'Настройки → Конфиденциальность и безопасность → Доступ к локальной сети) и ' +
        'повторите проверку.',
    })
  }

  return finish({
    ...base,
    reason: 'unreachable',
    summary: `Веб-сервер АТОЛ не отвечает на ${target}.`,
    hint:
      'Проверьте, что на компьютере кассы запущен «Веб-сервер АТОЛ» (ДТО 10), он слушает ' +
      'порт 16732 и в нём выбрана подключённая ККТ. Адрес ' +
      `${url}/stat/requests должен открываться в новой вкладке этого же браузера.`,
  })
}

function finish(
  value: Omit<AtolDiagnostics, 'details'> & { details?: string[] },
): AtolDiagnostics {
  const details = value.details ?? []
  if (!details.length) {
    details.push(`адрес ${value.url}`)
    details.push(`HTTPS: ${value.secureContext ? 'да' : 'нет'}`)
    if (value.chromeVersion) details.push(`Chrome ${value.chromeVersion}`)
    details.push(`разрешение «локальная сеть»: ${value.lnaPermission}`)
    details.push(`запрос без CORS дошёл: ${value.reachable ? 'да' : 'нет'}`)
    if (value.cspDirective) details.push(`нарушена CSP: ${value.cspDirective}`)
    if (value.error) details.push(`ошибка браузера: ${value.error}`)
  }
  return { ...value, details }
}

// Текст для экрана: причина, что делать и технические подробности. Подробности
// нужны, чтобы по одному скриншоту было понятно, что именно проверено.
export function atolDiagnosticsText(diagnostics: AtolDiagnostics): string {
  const lines = [`Причина: ${diagnostics.summary}`]
  if (diagnostics.hint) lines.push(`Что делать: ${diagnostics.hint}`)
  lines.push(`Проверено — ${diagnostics.details.join(', ')}.`)
  return lines.join('\n')
}

// Сообщение об ошибке вместе с разбором причины: одинаково используется в
// журнале оборудования и в диалоге печати чека.
export async function describeAtolFailure(url: string, caught: unknown): Promise<string> {
  const message =
    caught instanceof Error && caught.message ? caught.message : 'Не удалось напечатать чек'
  const diagnostics = await diagnoseAtolAccess(url).catch(() => null)
  return diagnostics ? `${message}\n\n${atolDiagnosticsText(diagnostics)}` : message
}


