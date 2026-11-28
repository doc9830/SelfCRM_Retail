// Тонкая обёртка над fetch: cookie сессии уходит автоматически (same-origin),
// а заголовок X-Point-Id сообщает серверу, в какой точке работает пользователь.
// Сервер всё равно проверяет доступ сам — заголовок лишь выбор из разрешённых.

export class ApiError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

// Событие «сессия кончилась»: App по нему показывает форму входа.
export const UNAUTHORIZED_EVENT = 'selfcrm:unauthorized'

let currentPointId: string | null = null

export function setApiPointId(id: string | null): void {
  currentPointId = id
}

type Query = Record<string, string | number | boolean | undefined | null>

interface RequestOptions {
  body?: unknown
  query?: Query
  // Явная точка: нужна, например, при печати документа чужой точки.
  pointId?: string | null
}

function buildUrl(path: string, query?: Query): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const suffix = params.toString()
  return `/api${path}${suffix ? `?${suffix}` : ''}`
}

async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {}
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  const pointId = options.pointId === undefined ? currentPointId : options.pointId
  if (pointId) headers['X-Point-Id'] = pointId

  let response: Response
  try {
    response = await fetch(buildUrl(path, options.query), {
      method,
      headers,
      credentials: 'same-origin',
      // Ответ зависит от X-Point-Id. Явный no-store не даёт браузеру
      // переиспользовать данные предыдущей точки после переключения.
      cache: 'no-store',
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
  } catch {
    throw new ApiError(0, 'Сервер недоступен: проверьте подключение')
  }

  if (response.status === 401) {
    // Сессия истекла или пользователя заблокировали — возвращаемся к входу.
    if (!path.startsWith('/auth/login') && !path.startsWith('/bootstrap')) {
      window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
    }
  }

  const text = await response.text()
  const data = text ? safeJson(text) : null
  if (!response.ok) {
    const message =
      data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `Ошибка ${response.status}`
    throw new ApiError(response.status, message)
  }
  return data as T
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function dispositionFileName(value: string | null): string | null {
  if (!value) return null
  // RFC 5987: filename*=UTF-8''... — приоритетный вариант для не-ASCII имён.
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(value)
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1].trim())
    } catch {
      // Ниже попробуем обычный filename.
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(value)
  return plain?.[1]?.trim() || null
}

// Скачивание файла с теми же cookie и X-Point-Id, что у обычных запросов.
// Ответ читается как blob, поэтому ошибку сервера можно показать в интерфейсе,
// а не оставлять пользователя с пустой вкладкой.
export async function download(
  path: string,
  options: RequestOptions = {},
  fallbackName = 'download',
): Promise<string> {
  const headers: Record<string, string> = {}
  const pointId = options.pointId === undefined ? currentPointId : options.pointId
  if (pointId) headers['X-Point-Id'] = pointId

  let response: Response
  try {
    response = await fetch(buildUrl(path, options.query), {
      method: 'GET',
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } catch {
    throw new ApiError(0, 'Сервер недоступен: проверьте подключение')
  }

  if (response.status === 401) {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
  }

  if (!response.ok) {
    const text = await response.text()
    const data = text ? safeJson(text) : null
    const message =
      data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `Ошибка ${response.status}`
    throw new ApiError(response.status, message)
  }

  const name = dispositionFileName(response.headers.get('Content-Disposition')) || fallbackName
  const blob = await response.blob()
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  // Даём браузеру начать скачивание перед освобождением blob URL.
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  return name
}

// Загрузка файла сырым телом запроса. Content-Type выставляет браузер по
// расширению File, а сервер дополнительно проверяет ZIP по сигнатуре, поэтому
// доверять MIME-типу не нужно.
export async function upload<T>(
  path: string,
  file: File,
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = {
    // Не даём express.json() попытаться разобрать бинарный архив как JSON.
    // Сервер всё равно проверяет ZIP по сигнатуре, а не по MIME-типу.
    'Content-Type': 'application/octet-stream',
  }
  const pointId = options.pointId === undefined ? currentPointId : options.pointId
  if (pointId) headers['X-Point-Id'] = pointId

  let response: Response
  try {
    response = await fetch(buildUrl(path, options.query), {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: file,
    })
  } catch {
    throw new ApiError(0, 'Сервер недоступен: проверьте подключение')
  }

  if (response.status === 401) {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
  }

  const text = await response.text()
  const data = text ? safeJson(text) : null
  if (!response.ok) {
    const message =
      data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `Ошибка ${response.status}`
    throw new ApiError(response.status, message)
  }
  return data as T
}

export const api = {
  get: <T>(path: string, options?: RequestOptions) => request<T>('GET', path, options),
  post: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    request<T>('POST', path, { ...options, body }),
  patch: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    request<T>('PATCH', path, { ...options, body }),
  delete: <T>(path: string, options?: RequestOptions) => request<T>('DELETE', path, options),
  download,
  upload,
}

// Текст ошибки для показа пользователю: сервер присылает русские сообщения.
export function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error) return error.message
  return 'Неизвестная ошибка'
}
