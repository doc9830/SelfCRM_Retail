import { describe, expect, it } from 'vitest'
import { parseRoute, routeHref } from './router'

// Объединённый раздел «Каталог и склад» живёт на #/products. Старые ссылки
// на #/stock должны открывать его же, иначе закладки сотрудников сломаются.
describe('маршруты каталога и склада', () => {
  it('ведёт старые ссылки склада в объединённый каталог', () => {
    expect(parseRoute('#/stock')).toEqual({ name: 'products', id: null })
    expect(parseRoute('#/stock/')).toEqual({ name: 'products', id: null })
    expect(parseRoute('#/stock/anything')).toEqual({ name: 'products', id: null })
  })

  it('различает каталог и печать ценников', () => {
    expect(parseRoute('#/products')).toEqual({ name: 'products', id: null })
    expect(parseRoute('#/products/price-tags')).toEqual({ name: 'priceTags', id: null })
    expect(routeHref({ name: 'products', id: null })).toBe('#/products')
    expect(routeHref({ name: 'priceTags', id: null })).toBe('#/products/price-tags')
  })

  it('не ломает остальные вложенные маршруты и возвращает сводку по умолчанию', () => {
    expect(parseRoute('#/documents/print/doc-42')).toEqual({ name: 'print', id: 'doc-42' })
    expect(parseRoute('#/unknown')).toEqual({ name: 'dashboard', id: null })
  })

  it('открывает экран оборудования по #/equipment', () => {
    expect(parseRoute('#/equipment')).toEqual({ name: 'equipment', id: null })
    expect(routeHref({ name: 'equipment', id: null })).toBe('#/equipment')
  })
})
