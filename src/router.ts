import { useEffect, useState } from 'react'

// Адрес экрана живёт в hash: страницу можно обновить и дать ссылку коллеге,
// а серверу не нужен отдельный маршрут на каждый раздел.

export type RouteName =
  | 'dashboard'
  | 'products'
  | 'priceTags'
  | 'documents'
  | 'sales'
  | 'saleNew'
  | 'saleEdit'
  | 'salePay'
  | 'saleCard'
  | 'saleReceipt'
  | 'saleInvoice'
  | 'cash'
  | 'cashJournal'
  | 'shiftReport'
  | 'transfers'
  | 'reports'
  | 'preorders'
  | 'promoCodes'
  | 'clients'
  | 'client'
  | 'import'
  | 'points'
  | 'equipment'
  | 'users'
  | 'settings'
  | 'audit'
  | 'print'

export interface Route {
  name: RouteName
  // Идентификатор документа или продажи для экранов печати и чека.
  id: string | null
}

export function parseRoute(hash: string): Route {
  const clean = hash.replace(/^#\/?/, '')
  const parts = clean.split('/')
  const [first = '', second = ''] = parts
  switch (first) {
    case 'products':
      // #/products — каталог, #/products/price-tags — отдельный печатный экран.
      if (second === 'price-tags') return { name: 'priceTags', id: null }
      return { name: 'products', id: null }
    case 'stock':
      // Отдельного экрана склада больше нет: остатки и операции живут
      // в каталоге. Старые ссылки и закладки ведут на объединённый раздел.
      return { name: 'products', id: null }
    case 'documents':
      // #/documents/print/<id> — отдельная страница под печать.
      if (second === 'print') return { name: 'print', id: parts[2] ?? null }
      return { name: 'documents', id: null }
    case 'sales':
      // #/sales — журнал, #/sales/new — касса, #/sales/<id> — карточка заказа,
      // #/sales/<id>/edit — правка до проведения, #/sales/<id>/pay — оплата,
      // #/sales/<id>/receipt — чек, #/sales/<id>/invoice — товарный чек.
      if (second === 'new') return { name: 'saleNew', id: null }
      if (second && parts[2] === 'edit') return { name: 'saleEdit', id: second }
      if (second && parts[2] === 'pay') return { name: 'salePay', id: second }
      if (second && parts[2] === 'receipt') return { name: 'saleReceipt', id: second }
      if (second && parts[2] === 'invoice') return { name: 'saleInvoice', id: second }
      if (second) return { name: 'saleCard', id: second }
      return { name: 'sales', id: null }
    case 'cash':
      // #/cash/journal — журнал денег, #/cash/report/<id> — отчёт по смене.
      if (second === 'journal') return { name: 'cashJournal', id: null }
      if (second === 'report') return { name: 'shiftReport', id: parts[2] ?? null }
      return { name: 'cash', id: null }
    case 'transfers':
      return { name: 'transfers', id: null }
    case 'reports':
      return { name: 'reports', id: null }
    case 'preorders':
      return { name: 'preorders', id: null }
    case 'promo-codes':
      return { name: 'promoCodes', id: null }
    case 'clients':
      // #/clients — список, #/clients/new — форма, #/clients/<id> — карточка.
      if (second) return { name: 'client', id: second }
      return { name: 'clients', id: null }
    case 'import':
      return { name: 'import', id: null }
    case 'points':
      return { name: 'points', id: null }
    case 'equipment':
      return { name: 'equipment', id: null }
    case 'users':
      return { name: 'users', id: null }
    case 'settings':
      return { name: 'settings', id: null }
    case 'audit':
      return { name: 'audit', id: null }
    default:
      return { name: 'dashboard', id: null }
  }
}

export function routeHref(route: Route): string {
  if (route.name === 'dashboard') return '#/'
  if (route.name === 'print') return `#/documents/print/${route.id ?? ''}`
  if (route.name === 'priceTags') return '#/products/price-tags'
  if (route.name === 'saleNew') return '#/sales/new'
  if (route.name === 'saleEdit') return `#/sales/${route.id ?? ''}/edit`
  if (route.name === 'salePay') return `#/sales/${route.id ?? ''}/pay`
  if (route.name === 'saleCard') return `#/sales/${route.id ?? ''}`
  if (route.name === 'saleReceipt') return `#/sales/${route.id ?? ''}/receipt`
  if (route.name === 'saleInvoice') return `#/sales/${route.id ?? ''}/invoice`
  if (route.name === 'shiftReport') return `#/cash/report/${route.id ?? ''}`
  if (route.name === 'cash') return '#/cash'
  if (route.name === 'cashJournal') return '#/cash/journal'
  if (route.name === 'promoCodes') return '#/promo-codes'
  if (route.name === 'client') return `#/clients/${route.id ?? ''}`
  return `#/${route.name}`
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash))

  useEffect(() => {
    const onChange = () => setRoute(parseRoute(window.location.hash))
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])

  return route
}

export function navigate(route: Route): void {
  window.location.hash = routeHref(route)
}
