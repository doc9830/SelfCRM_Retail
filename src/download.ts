import { useCallback, useState } from 'react'
import { api, errorText } from './api'

type DownloadQuery = Record<string, string | number | boolean | undefined | null>

// Общее состояние для кнопок «Скачать XLS» и «Резервная копия». Ключ
// показывает, какая именно кнопка готовит файл: остальные на это время
// блокируются, а пользователь видит «Готовим…» только на нажатой.
export function useDownload() {
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState('')

  const run = useCallback(
    async (
      key: string,
      path: string,
      query?: DownloadQuery,
      fallbackName?: string,
    ): Promise<void> => {
      setBusyKey(key)
      setError('')
      try {
        await api.download(path, { query }, fallbackName)
      } catch (caught) {
        setError(errorText(caught))
      } finally {
        setBusyKey(null)
      }
    },
    [],
  )

  return { busyKey, error, run, clearError: () => setError('') }
}
