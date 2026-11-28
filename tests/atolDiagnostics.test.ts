import { describe, expect, it } from 'vitest'
import {
  atolDiagnosticsText,
  diagnoseAtolAccess,
  type AtolDiagnosticsDeps,
} from '../src/atolDiagnostics'

// Chrome 142 — первая версия с обязательным разрешением на доступ к локальной
// сети; в тестах проверяем и разбор версии, и текст сообщений.
const CHROME_142 =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/142.0.7444.60 Safari/537.36'

function fakeFetch(behaviour: {
  cors?: 'ok' | 'fail'
  noCors?: 'ok' | 'fail'
  calls?: Array<{ url: string; mode: string }>
}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String(input)
    const mode = init?.mode ?? 'cors'
    behaviour.calls?.push({ url, mode })
    if (mode === 'no-cors') {
      if (behaviour.noCors === 'fail') throw new TypeError('Failed to fetch')
      return new Response('', { status: 200 })
    }
    if (behaviour.cors === 'fail') throw new TypeError('Failed to fetch')
    return new Response('{}', { status: 200 })
  }) as typeof fetch
}

function deps(overrides: AtolDiagnosticsDeps = {}): AtolDiagnosticsDeps {
  return {
    secureContext: true,
    userAgent: CHROME_142,
    queryPermission: async () => 'granted',
    fetchImpl: fakeFetch({ cors: 'fail', noCors: 'fail' }),
    timeoutMs: 50,
    ...overrides,
  }
}

describe('диагностика доступа к веб-серверу АТОЛ', () => {
  it('сервер доступен: причин для ошибки нет', async () => {
    const diagnostics = await diagnoseAtolAccess(
      'http://127.0.0.1:16732/',
      deps({ fetchImpl: fakeFetch({ cors: 'ok', noCors: 'ok' }) }),
    )
    expect(diagnostics.reason).toBe('ok')
    expect(diagnostics.reachable).toBe(true)
    expect(diagnostics.chromeVersion).toBe(142)
    expect(diagnostics.details.join(' ')).toContain('http://127.0.0.1:16732')
  })

  it('проверяет адрес без /api/v2 и без слэша на конце', async () => {
    const calls: Array<{ url: string; mode: string }> = []
    await diagnoseAtolAccess(
      'http://127.0.0.1:16732/api/v2/',
      deps({ fetchImpl: fakeFetch({ cors: 'ok', noCors: 'ok', calls }) }),
    )
    expect(calls[0]?.url).toBe('http://127.0.0.1:16732/stat/requests')
  })

  it('CSP: запрос заблокирован политикой страницы', async () => {
    const diagnostics = await diagnoseAtolAccess(
      'http://127.0.0.1:16732',
      deps({
        watchCsp: (handler) => {
          handler('connect-src', 'http://127.0.0.1:16732/stat/requests')
          return () => {}
        },
      }),
    )
    expect(diagnostics.reason).toBe('csp')
    expect(diagnostics.summary).toContain('CSP')
    expect(diagnostics.hint).toContain('Ctrl+F5')
  })

  it('CORS: сервер отвечает, но запрещает запросы с адреса CRM', async () => {
    const diagnostics = await diagnoseAtolAccess(
      'http://127.0.0.1:16732',
      deps({ fetchImpl: fakeFetch({ cors: 'fail', noCors: 'ok' }) }),
    )
    expect(diagnostics.reason).toBe('cors')
    expect(diagnostics.reachable).toBe(true)
    expect(diagnostics.summary).toContain('Access-Control-Allow-Origin')
  })

  it('HTTP-страница: Chrome 142+ блокирует локальную сеть до запроса', async () => {
    const diagnostics = await diagnoseAtolAccess(
      'http://127.0.0.1:16732',
      deps({ secureContext: false }),
    )
    expect(diagnostics.reason).toBe('insecure-context')
    expect(diagnostics.secureContext).toBe(false)
    expect(diagnostics.hint).toContain('HTTPS')
  })

  it('разрешение на локальную сеть запрещено пользователем', async () => {
    const diagnostics = await diagnoseAtolAccess(
      'http://127.0.0.1:16732',
      deps({ queryPermission: async () => 'denied' }),
    )
    expect(diagnostics.reason).toBe('lna-denied')
    expect(diagnostics.lnaPermission).toBe('denied')
  })

  it('веб-сервер молчит: подсказывает проверить запуск и порт', async () => {
    const diagnostics = await diagnoseAtolAccess('http://127.0.0.1:16732', deps())
    expect(diagnostics.reason).toBe('unreachable')
    expect(diagnostics.summary).toContain('http://127.0.0.1:16732/stat/requests')
    expect(diagnostics.hint).toContain('16732')
    expect(diagnostics.error).toContain('Failed to fetch')
  })

  it('неизвестное разрешение не мешает поставить диагноз', async () => {
    const diagnostics = await diagnoseAtolAccess(
      'http://127.0.0.1:16732',
      deps({
        queryPermission: async () => {
          throw new Error('Not supported')
        },
      }),
    )
    expect(diagnostics.lnaPermission).toBe('unknown')
    expect(diagnostics.reason).toBe('unreachable')
  })

  it('текст для экрана содержит причину, действие и подробности', async () => {
    const diagnostics = await diagnoseAtolAccess(
      'http://127.0.0.1:16732',
      deps({ fetchImpl: fakeFetch({ cors: 'fail', noCors: 'ok' }) }),
    )
    const text = atolDiagnosticsText(diagnostics)
    expect(text).toContain('Причина:')
    expect(text).toContain('Что делать:')
    expect(text).toContain('Проверено')
    expect(text).toContain('запрос без CORS дошёл: да')
  })
})
