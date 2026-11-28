import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, errorText } from './api'
import type { PageResult } from '../shared/types.js'

type ListParams = Record<string, string | number | boolean | undefined | null>
type Extra = Record<string, unknown>

export function useDebouncedValue<T>(value: T, delay = 250): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay)
    return () => window.clearTimeout(timer)
  }, [value, delay])
  return debounced
}

// Один запрос списка на страницу. Фильтры и поиск уходят на сервер, поэтому
// журнал не зависит от того, сколько строк успел загрузить браузер.
// Extra — дополнительные поля ответа (например, summary продаж).
export function usePagedList<T, E extends Extra = Record<string, never>>({
  path,
  params,
  pageSize = 20,
  enabled = true,
  reloadKey,
}: {
  path: string
  params?: ListParams
  pageSize?: number
  enabled?: boolean
  reloadKey?: unknown
}) {
  const paramsKey = JSON.stringify(params ?? {})
  const requestParams = useMemo(() => JSON.parse(paramsKey) as ListParams, [paramsKey])
  const [page, setPage] = useState(1)
  const [refresh, setRefresh] = useState(0)
  const [response, setResponse] = useState<PageResult<T> & Partial<E>>(
    () =>
      ({
        items: [],
        total: 0,
        page: 1,
        pageSize,
        pageCount: 1,
      }) as unknown as PageResult<T> & Partial<E>,
  )
  const [loading, setLoading] = useState(enabled)
  const [error, setError] = useState('')
  const requestRef = useRef(0)

  // Новый поиск, точка или фильтр начинают список с первой страницы.
  useEffect(() => {
    setPage(1)
  }, [paramsKey, reloadKey])

  const load = useCallback(async () => {
    if (!enabled) {
      setLoading(false)
      return
    }
    const request = ++requestRef.current
    setLoading(true)
    setError('')
    try {
      const data = await api.get<PageResult<T> & E>(path, {
        query: { ...requestParams, page, pageSize },
      })
      if (request !== requestRef.current) return
      setResponse(data)
    } catch (caught) {
      if (request === requestRef.current) setError(errorText(caught))
    } finally {
      if (request === requestRef.current) setLoading(false)
    }
  }, [enabled, path, requestParams, page, pageSize, refresh])

  useEffect(() => {
    void load()
  }, [load])

  // После удаления или смены фильтра запрошенная страница может исчезнуть.
  useEffect(() => {
    if (page > response.pageCount) setPage(response.pageCount)
  }, [page, response.pageCount])

  return {
    ...response,
    loading,
    error,
    page,
    setPage,
    from: response.total > 0 ? (page - 1) * pageSize + 1 : 0,
    to: Math.min(page * pageSize, response.total),
    reload: () => setRefresh((value) => value + 1),
  }
}
