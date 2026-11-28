import { describe, expect, it } from 'vitest'
import {
  PERMISSION_KEYS,
  PERMISSION_PRESETS,
  normalizePermissions,
  allowedPointIds,
  canAccessPoint,
  hasPermission,
} from '../shared/permissions.js'
import type { PublicUser, UserPermissions } from '../shared/types.js'

// Проверки прав — самое чувствительное место: от них зависит, увидит ли
// продавец чужой склад. Тесты фиксируют правила, а не их реализацию.

const seller = (permissions: Partial<UserPermissions>): PublicUser => ({
  id: 'u1',
  login: 'seller',
  name: 'Продавец',
  role: 'user',
  active: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  permissions: normalizePermissions(permissions, []),
})

describe('hasPermission', () => {
  it('администратору разрешено всё, даже если в правах стоит false', () => {
    const admin: PublicUser = {
      ...seller({ stockReceive: false }),
      role: 'admin',
    }
    expect(hasPermission(admin, 'stockReceive')).toBe(true)
    expect(hasPermission(admin, 'pointsManage')).toBe(true)
  })

  it('пользователю разрешено только отмеченное', () => {
    const user = seller({ stockWriteOff: true, stockReceive: false })
    expect(hasPermission(user, 'stockWriteOff')).toBe(true)
    expect(hasPermission(user, 'stockReceive')).toBe(false)
    expect(hasPermission(null, 'stockWriteOff')).toBe(false)
  })
})

describe('allowedPointIds', () => {
  const all = ['p1', 'p2', 'p3']

  it('область «все» даёт все точки', () => {
    expect(allowedPointIds(seller({ points: 'all' }), all)).toEqual(all)
  })

  it('перечисление отбрасывает удалённые точки', () => {
    expect(allowedPointIds(seller({ points: ['p1', 'p9'] }), all)).toEqual(['p1'])
    expect(canAccessPoint(seller({ points: ['p1'] }), 'p2', all)).toBe(false)
  })

  it('пустой список не даёт доступа ни к чему', () => {
    expect(allowedPointIds(seller({ points: [] }), all)).toEqual([])
  })
})

describe('normalizePermissions', () => {
  it('заполняет пропущенные ключи значениями по умолчанию', () => {
    const result = normalizePermissions({ stockReceive: true }, [])
    expect(result.stockReceive).toBe(true)
    expect(result.pointsManage).toBe(false)
    for (const key of PERMISSION_KEYS) expect(typeof result[key]).toBe('boolean')
  })

  it('частичное обновление сохраняет текущие права (fallback)', () => {
    const current = normalizePermissions({ stockAdjust: true, catalogManage: true }, ['p1'])
    const updated = normalizePermissions({ stockAdjust: false }, current.points, current)
    expect(updated.catalogManage).toBe(true)
    expect(updated.stockAdjust).toBe(false)
    expect(updated.points).toEqual(['p1'])
  })

  it('мусор в данных не ломает объект прав', () => {
    const result = normalizePermissions({ points: 42, stockView: 'yes' }, 'all')
    expect(result.points).toBe('all')
    expect(result.stockView).toBe(true)
  })
})

describe('готовые наборы прав', () => {
  it('в каждом наборе есть все ключи прав', () => {
    for (const preset of PERMISSION_PRESETS) {
      for (const key of PERMISSION_KEYS) {
        expect(typeof preset.permissions[key]).toBe('boolean')
      }
    }
  })

  it('продавец не может принимать товар и перемещать его', () => {
    const preset = PERMISSION_PRESETS.find((item) => item.id === 'seller')
    expect(preset).toBeDefined()
    expect(preset?.permissions.stockReceive).toBe(false)
    expect(preset?.permissions.transferCreate).toBe(false)
    expect(preset?.permissions.stockWriteOff).toBe(true)
    expect(preset?.permissions.salesCreate).toBe(true)
    expect(preset?.permissions.salesView).toBe(true)
    expect(preset?.permissions.customersView).toBe(true)
    expect(preset?.permissions.customersManage).toBe(true)
  })
})
