import type { PermissionKey, PointScope, PublicUser, Role, UserPermissions } from './types.js'

// Правила прав живут в общем модуле: сервер проверяет доступ по ним же,
// по которым клиент решает, что показывать. Одна реализация — одно поведение.

export const PERMISSION_KEYS: PermissionKey[] = [
  'catalogView',
  'catalogManage',
  'stockView',
  'stockReceive',
  'stockWriteOff',
  'stockAdjust',
  'transferCreate',
  'documentsView',
  'documentsPrint',
  'salesView',
  'salesCreate',
  'customersView',
  'customersManage',
  'reportsView',
  'pointsManage',
  'canSwitchPoints',
  'fiscalManage',
  'auditView',
]

export interface PermissionInfo {
  label: string
  hint: string
  group:
    | 'Каталог'
    | 'Склад'
    | 'Документы'
    | 'Продажи'
    | 'Клиенты'
    | 'Точки'
    | 'Оборудование'
    | 'Безопасность'
}

export const PERMISSION_INFO: Record<PermissionKey, PermissionInfo> = {
  catalogView: {
    label: 'Смотреть товары',
    hint: 'Каталог и склад: товары, цены, остатки на складе точки',
    group: 'Каталог',
  },
  catalogManage: {
    label: 'Изменять товары',
    hint: 'Создание и правка карточек, цен и минимальных остатков',
    group: 'Каталог',
  },
  stockView: {
    label: 'Смотреть склад',
    hint: 'Остатки и история движения товара в разделе «Каталог и склад»',
    group: 'Склад',
  },
  stockReceive: {
    label: 'Приход',
    hint: 'Оприходование товара на склад своей точки',
    group: 'Склад',
  },
  stockWriteOff: {
    label: 'Списание',
    hint: 'Расход товара со склада: продажа, порча, недостача',
    group: 'Склад',
  },
  stockAdjust: {
    label: 'Корректировка',
    hint: 'Инвентаризация: указать фактический остаток по товару',
    group: 'Склад',
  },
  transferCreate: {
    label: 'Перемещения',
    hint: 'Перемещение товара между торговыми точками',
    group: 'Склад',
  },
  documentsView: {
    label: 'Смотреть документы',
    hint: 'Список накладных и актов по доступным точкам',
    group: 'Документы',
  },
  documentsPrint: {
    label: 'Печать документов',
    hint: 'Кнопка «Печать»: накладная, акт, сохранение в PDF из браузера',
    group: 'Документы',
  },
  salesView: {
    label: 'Смотреть продажи',
    hint: 'Журнал продаж точки, чеки и суммы за смену',
    group: 'Продажи',
  },
  salesCreate: {
    label: 'Оформлять продажи',
    hint: 'Касса: новая продажа, подбор товара и клиента, печать чека',
    group: 'Продажи',
  },
  customersView: {
    label: 'Смотреть клиентов',
    hint: 'Справочник клиентов и история их заказов',
    group: 'Клиенты',
  },
  customersManage: {
    label: 'Изменять клиентов',
    hint: 'Создание карточек, контакты, заметки и архив клиентов',
    group: 'Клиенты',
  },
  reportsView: {
    label: 'Сводка по точке',
    hint: 'Главный экран: остатки, стоимость склада, документы за месяц',
    group: 'Документы',
  },
  pointsManage: {
    label: 'Управление точками',
    hint: 'Создание и изменение торговых точек и их складов',
    group: 'Точки',
  },
  canSwitchPoints: {
    label: 'Переключение точек',
    hint: 'Если выключено — пользователь работает в первой доступной точке',
    group: 'Точки',
  },
  fiscalManage: {
    label: 'Управление ККТ',
    hint: 'Подключение фискальных регистраторов, тест печати и повтор чеков',
    group: 'Оборудование',
  },
  auditView: {
    label: 'Журнал действий',
    hint: 'Просмотр истории изменений, входов и критичных операций',
    group: 'Безопасность',
  },
}

// Полный набор прав администратора. Администратор не зависит от полей
// вроде stockReceive: их проверка для роли admin всегда даёт «можно»,
// поэтому такой объект — только заготовка для формы.
export const ADMIN_PERMISSIONS: UserPermissions = {
  points: 'all',
  canSwitchPoints: true,
  catalogView: true,
  catalogManage: true,
  stockView: true,
  stockReceive: true,
  stockWriteOff: true,
  stockAdjust: true,
  transferCreate: true,
  documentsView: true,
  documentsPrint: true,
  salesView: true,
  salesCreate: true,
  customersView: true,
  customersManage: true,
  reportsView: true,
  pointsManage: true,
  fiscalManage: true,
  auditView: true,
}

// Что получает новый пользователь, которого администратор создал «с нуля».
// По умолчанию — продавец: видит свой склад, оформляет продажи и печатает.
export const DEFAULT_USER_PERMISSIONS: UserPermissions = {
  points: [],
  canSwitchPoints: false,
  catalogView: true,
  catalogManage: false,
  stockView: true,
  stockReceive: false,
  stockWriteOff: true,
  stockAdjust: false,
  transferCreate: false,
  documentsView: true,
  documentsPrint: true,
  salesView: true,
  salesCreate: true,
  customersView: true,
  customersManage: true,
  reportsView: false,
  pointsManage: false,
  fiscalManage: false,
  auditView: false,
}

export interface PermissionPreset {
  id: string
  title: string
  description: string
  permissions: Omit<UserPermissions, 'points'>
}

// Готовые наборы для формы пользователя: администратору обычно не нужно
// выставлять десяток галочек вручную.
export const PERMISSION_PRESETS: PermissionPreset[] = [
  {
    id: 'seller',
    title: 'Продавец',
    description: 'Работает на кассе: продажи и чеки, смотрит склад, печатает документы',
    permissions: {
      canSwitchPoints: false,
      catalogView: true,
      catalogManage: false,
      stockView: true,
      stockReceive: false,
      stockWriteOff: true,
      stockAdjust: false,
      transferCreate: false,
      documentsView: true,
      documentsPrint: true,
      salesView: true,
      salesCreate: true,
      customersView: true,
      customersManage: true,
      reportsView: false,
      pointsManage: false,
      fiscalManage: false,
      auditView: false,
    },
  },
  {
    id: 'storekeeper',
    title: 'Кладовщик',
    description: 'Принимает товар, списывает, делает корректировки и перемещения',
    permissions: {
      canSwitchPoints: true,
      catalogView: true,
      catalogManage: false,
      stockView: true,
      stockReceive: true,
      stockWriteOff: true,
      stockAdjust: true,
      transferCreate: true,
      documentsView: true,
      documentsPrint: true,
      salesView: true,
      salesCreate: false,
      customersView: true,
      customersManage: false,
      reportsView: true,
      pointsManage: false,
      fiscalManage: false,
      auditView: false,
    },
  },
  {
    id: 'manager',
    title: 'Управляющий',
    description: 'Всё по продажам, товарам, складу и перемещениям на своих точках',
    permissions: {
      canSwitchPoints: true,
      catalogView: true,
      catalogManage: true,
      stockView: true,
      stockReceive: true,
      stockWriteOff: true,
      stockAdjust: true,
      transferCreate: true,
      documentsView: true,
      documentsPrint: true,
      salesView: true,
      salesCreate: true,
      customersView: true,
      customersManage: true,
      reportsView: true,
      pointsManage: false,
      fiscalManage: false,
      auditView: true,
    },
  },
]

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

// Приведение прав из базы/формы к полному объекту: старые записи и данные
// из формы могут быть неполными, а проверки должны получать все поля.
// fallback задаёт значения отсутствующих ключей: при частичном обновлении
// это текущие права пользователя, при создании — набор «продавца».
export function normalizePermissions(
  raw: unknown,
  fallbackPoints: PointScope = [],
  fallback: UserPermissions = DEFAULT_USER_PERMISSIONS,
): UserPermissions {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const points = normalizePointScope(source.points, fallbackPoints)
  const result: UserPermissions = { ...fallback, points }
  for (const key of PERMISSION_KEYS) {
    result[key] = bool(source[key], fallback[key])
  }
  // Если точек несколько и переключение запрещено — пользователь останется
  // в первой; противоречия в данных не ломают интерфейс.
  return result
}

export function normalizePointScope(raw: unknown, fallback: PointScope): PointScope {
  if (raw === 'all') return 'all'
  if (Array.isArray(raw)) {
    const ids = raw.filter((item): item is string => typeof item === 'string' && item.length > 0)
    return Array.from(new Set(ids))
  }
  return fallback
}

export function isAdmin(user: Pick<PublicUser, 'role'> | null | undefined): boolean {
  return user?.role === 'admin'
}

// Единственная функция проверки права. Администратору можно всё.
export function hasPermission(
  user: Pick<PublicUser, 'role' | 'permissions'> | null | undefined,
  key: PermissionKey,
): boolean {
  if (!user) return false
  if (user.role === 'admin') return true
  return user.permissions[key] === true
}

// Идентификаторы точек, которые пользователь вправе видеть. Для роли admin
// и области «all» вызывающая сторона подставляет полный список точек.
export function allowedPointIds(
  user: Pick<PublicUser, 'role' | 'permissions'>,
  allPointIds: string[],
): string[] {
  if (user.role === 'admin') return [...allPointIds]
  if (user.permissions.points === 'all') return [...allPointIds]
  return user.permissions.points.filter((id) => allPointIds.includes(id))
}

export function canAccessPoint(
  user: Pick<PublicUser, 'role' | 'permissions'>,
  pointId: string,
  allPointIds: string[],
): boolean {
  return allowedPointIds(user, allPointIds).includes(pointId)
}

// Точка, с которой пользователь начинает работу: первая доступная.
// Переключение разрешено только при праве canSwitchPoints.
export function defaultPointId(
  user: Pick<PublicUser, 'role' | 'permissions'>,
  points: Array<{ id: string; createdAt?: string }>,
): string | null {
  const sorted = [...points].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))
  return sorted[0]?.id ?? null
}

export function hasRole(user: Pick<PublicUser, 'role'> | null | undefined, role: Role): boolean {
  return user?.role === role
}

