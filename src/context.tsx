import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react'
import type { ReactNode } from 'react'
import { api, setApiPointId } from './api'
import { hasPermission } from '../shared/permissions.js'
import type { Bootstrap, CompanyInfo, AppSettings, PermissionKey, Point, PublicUser } from '../shared/types.js'

// Состояние приложения: кто вошёл, какие точки доступны и в какой из них
// идёт работа. Точка хранится в localStorage, чтобы после обновления страницы
// пользователь остался там же, где работал.

interface AppState {
  user: PublicUser
  points: Point[]
  currentPoint: Point | null
  // Точка открытой смены. Если она не совпадает с currentPoint, запись
  // (заказы, оплата, склад) заблокирована до переключения или закрытия смены.
  openShiftPointId: string | null
  company: CompanyInfo
  // Режим работы: с фискальными чеками или без. Когда фискализация выключена,
  // интерфейс прячет печать чеков, но оставляет журнал и оборудование.
  settings: AppSettings
  setCurrentPoint: (id: string) => void
  setCompany: (company: CompanyInfo) => void
  setSettings: (settings: AppSettings) => void
  can: (key: PermissionKey) => boolean
  // Перезагрузка данных о пользователе (например, после правки прав).
  reload: () => Promise<void>
  logout: () => Promise<void>
}

const AppContext = createContext<AppState | null>(null)

const POINT_STORAGE_KEY = 'selfcrm-retail:point'

export function readStoredPointId(): string | null {
  try {
    return localStorage.getItem(POINT_STORAGE_KEY)
  } catch {
    return null
  }
}

export function AppProvider({
  bootstrap,
  onLogout,
  children,
}: {
  bootstrap: Bootstrap
  onLogout: () => void
  children: ReactNode
}) {
  const [data, setData] = useState<Bootstrap>(bootstrap)
  const [pointId, setPointId] = useState<string | null>(() => {
    const stored = readStoredPointId()
    const availableStored = bootstrap.points.some((point) => point.id === stored)
    // Открытая смена важнее запомненной точки: после входа и обновления
    // страницы касса должна открыться там, где реально идёт работа.
    if (
      bootstrap.openShiftPointId &&
      bootstrap.points.some((point) => point.id === bootstrap.openShiftPointId)
    ) {
      return bootstrap.openShiftPointId
    }
    return availableStored ? stored : (bootstrap.points[0]?.id ?? null)
  })

  // Заголовок X-Point-Id читается из модуля api, поэтому держим их вместе.
  // Именно layout-эффект: дочерние экраны запускают загрузку в useEffect,
  // и при обычном useEffect они успевали уйти на старую точку.
  useLayoutEffect(() => {
    setApiPointId(pointId)
  }, [pointId])

  const setCurrentPoint = useCallback((id: string) => {
    // Синхронно, чтобы запрос, отправленный сразу после переключения, уже
    // содержал новую точку.
    setApiPointId(id)
    setPointId(id)
    try {
      localStorage.setItem(POINT_STORAGE_KEY, id)
    } catch {
      // Приватный режим браузера: обойдёмся без запоминания.
    }
  }, [])

  const reload = useCallback(async () => {
    const next = await api.get<Bootstrap>('/bootstrap')
    if (!next.user) {
      onLogout()
      return
    }
    setData(next)
  }, [onLogout])

  // Смена открывается/закрывается на экране кассы. Подтягиваем bootstrap,
  // чтобы баннер и блокировки записи обновились без перезагрузки страницы.
  useEffect(() => {
    const sync = () => {
      void reload().catch(() => undefined)
    }
    window.addEventListener('selfcrm:cash-shift-changed', sync)
    return () => window.removeEventListener('selfcrm:cash-shift-changed', sync)
  }, [reload])

  // Если смена открыта в другой вкладке/после перезагрузки, рабочая точка
  // должна следовать за ней. Реагируем только на смену самой точки смены:
  // ручной выбор другой точки для просмотра не должен «отпрыгивать» обратно.
  useEffect(() => {
    const shiftPointId = data.openShiftPointId
    if (!shiftPointId || shiftPointId === pointId) return
    if (data.points.some((point) => point.id === shiftPointId)) {
      setCurrentPoint(shiftPointId)
    }
  }, [data.openShiftPointId])

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout')
    } finally {
      onLogout()
    }
  }, [onLogout])

  const value = useMemo<AppState>(() => {
    const currentPoint = data.points.find((point) => point.id === pointId) ?? data.points[0] ?? null
    return {
      user: data.user ?? bootstrap.user!,
      points: data.points,
      currentPoint,
      openShiftPointId: data.openShiftPointId,
      company: data.company,
      settings: data.settings,
      setCurrentPoint,
      setCompany: (company) => setData((prev) => ({ ...prev, company })),
      setSettings: (settings) => setData((prev) => ({ ...prev, settings })),
      can: (key) => hasPermission(data.user, key),
      reload,
      logout,
    }
  }, [data, pointId, setCurrentPoint, reload, logout, bootstrap.user])

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

export function useApp(): AppState {
  const value = useContext(AppContext)
  if (!value) throw new Error('useApp вызван вне AppProvider')
  return value
}
