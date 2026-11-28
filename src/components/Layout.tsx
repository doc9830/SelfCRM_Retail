import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { api } from '../api'
import { useApp } from '../context'
import type { UpdateStatus } from '../../shared/types.js'
import { navigate, routeHref, type Route, type RouteName } from '../router'
import { Icon, type IconName } from './Icons'
import { Select, cx } from './ui'
import { ShiftBanner } from './ShiftBanner'

// Каркас интерфейса: боковое меню на широком экране, «бургер» на узком.
// В шапке — текущая точка, пользователь и переключатель темы.

interface NavItem {
  name: RouteName
  label: string
  icon: IconName
}

export function Layout({ route, title, children }: { route: Route; title: string; children: ReactNode }) {
  const { user, points, currentPoint, setCurrentPoint, can, logout } = useApp()
  const [menuOpen, setMenuOpen] = useState(false)
  const [theme, setTheme] = useState<'light' | 'dark'>(() => readTheme())

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    try {
      localStorage.setItem('selfcrm-retail:theme', theme)
    } catch {
      // Тему просто не запомним.
    }
  }, [theme])

  // Меню закрывается при переходе: на телефоне оно перекрывает экран.
  useEffect(() => {
    setMenuOpen(false)
  }, [route.name])

  const items: NavItem[] = [
    ...(can('salesView') ? [{ name: 'sales' as RouteName, label: 'Продажи', icon: 'receipt' as IconName }] : []),
    ...(can('salesView') || can('salesCreate')
      ? [{ name: 'preorders' as RouteName, label: 'Предзаказы', icon: 'clock' as IconName }]
      : []),
    // Касса объединяет смену и журнал денег: журнал доступен всегда и не
    // зависит от открытой смены, поэтому раздел видят и продавцы, и
    // руководители. Вкладки внутри раздела переключаются на месте.
    ...(can('salesCreate') || can('salesView') || can('reportsView')
      ? [{ name: 'cash' as RouteName, label: 'Касса', icon: 'cash' as IconName }]
      : []),
    ...(can('customersView') || can('customersManage')
      ? [{ name: 'clients' as RouteName, label: 'Клиенты', icon: 'users' as IconName }]
      : []),
    // Каталог и склад — единый раздел: товары, остатки, документы и
    // перемещения. Перемещения доступны и тому, у кого нет прав на каталог.
    ...(can('catalogView') || can('stockView') || can('transferCreate')
      ? [
          {
            name: 'products' as RouteName,
            label: 'Каталог и склад',
            icon: 'box' as IconName,
          },
        ]
      : []),
    // Документы и отчёты — один бухгалтерский раздел с двумя вкладками.
    ...(can('documentsView') || can('reportsView')
      ? [{ name: 'documents' as RouteName, label: 'Документы', icon: 'doc' as IconName }]
      : []),
    // Импорт нужен только тем, кто может менять товары, клиентов или остатки.
    ...(can('catalogManage') || can('customersManage') || can('stockAdjust')
      ? [{ name: 'import' as RouteName, label: 'Импорт данных', icon: 'upload' as IconName }]
      : []),
    ...(can('pointsManage') ? [{ name: 'points' as RouteName, label: 'Точки', icon: 'map-pin' as IconName }] : []),
    // Оборудование — фискальные регистраторы; право отдельное, продавцу не нужно.
    ...(can('fiscalManage')
      ? [{ name: 'equipment' as RouteName, label: 'Оборудование', icon: 'print' as IconName }]
      : []),
    { name: 'dashboard', label: 'Сводка', icon: 'dashboard' },
    // Журнал действий — только для тех, кому он действительно нужен.
    ...(can('auditView') ? [{ name: 'audit' as RouteName, label: 'Журнал действий', icon: 'history' as IconName }] : []),
    // Пользователи и промокоды переехали в «Настройки», чтобы не занимать
    // основное меню редкими административными действиями.
    { name: 'settings', label: 'Настройки', icon: 'settings' },
  ]

  // Вложенные экраны подсвечивают свой раздел: журнал — «Кассу»,
  // перемещения — «Каталог и склад», отчёты — «Документы».
  const activeName: RouteName =
    route.name === 'saleNew' ||
    route.name === 'saleEdit' ||
    route.name === 'salePay' ||
    route.name === 'saleCard' ||
    route.name === 'saleReceipt' ||
    route.name === 'saleInvoice'
      ? 'sales'
      : route.name === 'client'
        ? 'clients'
        : route.name === 'shiftReport' || route.name === 'cashJournal'
          ? 'cash'
          : route.name === 'transfers'
            ? 'products'
            : route.name === 'reports'
              ? 'documents'
              : route.name === 'users' || route.name === 'promoCodes'
                ? 'settings'
                : route.name

  return (
    <div className={cx('layout', menuOpen && 'layout-menu-open')}>
      <aside className="sidebar">
        <div className="sidebar-brand">
          <span className="brand-mark">SC</span>
          <div>
            <div className="brand-name">SelfCRM</div>
            <div className="brand-sub">Retail</div>
          </div>
        </div>

        {can('salesCreate') && (
          <button
            type="button"
            className="sidebar-sale"
            onClick={() => navigate({ name: 'saleNew', id: null })}
          >
            <Icon name="cart" size={19} />
            <span>Новая продажа</span>
          </button>
        )}

        <nav className="sidebar-nav">
          {items.map((item) => (
            <button
              type="button"
              key={item.name}
              className={cx('nav-item', activeName === item.name && 'nav-item-active')}
              aria-current={activeName === item.name ? 'page' : undefined}
              onClick={() => navigate({ name: item.name, id: null })}
            >
              <Icon name={item.icon} size={19} />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="sidebar-foot">
          <div className="user-card">
            <div className="avatar">{initials(user.name)}</div>
            <div className="user-card-text">
              <div className="user-card-name">{user.name}</div>
              <div className="user-card-role">{user.role === 'admin' ? 'Администратор' : 'Пользователь'}</div>
            </div>
          </div>
          <button className="btn btn-ghost btn-sm btn-block" onClick={logout}>
            <Icon name="logout" size={16} />
            Выйти
          </button>
        </div>
      </aside>

      <div className="content">
        <header className="topbar">
          <button
            className="icon-btn topbar-menu"
            onClick={() => setMenuOpen((open) => !open)}
            aria-label="Меню"
          >
            <Icon name="menu" size={20} />
          </button>
          <h1 className="topbar-title">{title}</h1>

          <div className="topbar-actions">
            {can('salesCreate') && (
              <button
                className="btn btn-primary btn-sm topbar-sale"
                onClick={() => navigate({ name: 'saleNew', id: null })}
                title="Новая продажа"
              >
                <Icon name="cart" size={16} />
                <span className="topbar-sale-label">Продажа</span>
              </button>
            )}
            {points.length > 0 && currentPoint && (
              <div className="point-switch">
                <Icon name="map-pin" size={16} />
                {can('canSwitchPoints') && points.length > 1 ? (
                  <Select
                    className="point-select"
                    value={currentPoint.id}
                    onChange={setCurrentPoint}
                    options={points.map((point) => ({ value: point.id, label: point.name }))}
                    ariaLabel="Торговая точка"
                  />
                ) : (
                  <span className="point-switch-name">{currentPoint.name}</span>
                )}
              </div>
            )}

            <button
              className="icon-btn"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              aria-label={theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
              title={theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
            >
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={19} />
            </button>
          </div>
        </header>

        <main className="main">
          {user.role === 'admin' && <UpdateBanner />}
          <ShiftBanner
            hidden={
              route.name === 'cash' ||
              route.name === 'cashJournal' ||
              route.name === 'shiftReport'
            }
          />
          {children}
        </main>
      </div>

      {menuOpen && <div className="sidebar-backdrop" onClick={() => setMenuOpen(false)} />}
    </div>
  )
}

const UPDATE_ACTIVE_PHASES = [
  'checking',
  'downloading',
  'preflight',
  'backing_up',
  'stopping',
  'migrating',
  'starting',
] as const

function readDismissedUpdate(): string {
  try {
    return localStorage.getItem('selfcrm-retail:update-dismissed') ?? ''
  } catch {
    return ''
  }
}

// Небольшая полоса над содержимым: администратор видит, что вышло обновление,
// и может перейти в настройки. Установка никогда не начинается сама.
function UpdateBanner() {
  const [status, setStatus] = useState<UpdateStatus | null>(null)
  const [dismissed, setDismissed] = useState(readDismissedUpdate)

  useEffect(() => {
    let stopped = false
    async function load() {
      try {
        const next = await api.get<UpdateStatus>('/update/status')
        if (!stopped) setStatus(next)
      } catch {
        // Нет связи или обновления выключены — баннер просто не показываем.
      }
    }
    void load()
    const timer = window.setInterval(() => void load(), 5 * 60 * 1000)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [])

  if (!status?.enabled) return null
  const active = (UPDATE_ACTIVE_PHASES as readonly string[]).includes(status.phase)
  const version = status.available?.version || status.targetVersion || ''
  if (!active && !status.available) return null
  if (!active && status.available && dismissed === status.available.version) return null

  const text = active
    ? `Обновление${version ? ` до ${version}` : ''} выполняется — не начинайте продажи`
    : `Доступно обновление ${version}`

  function dismiss() {
    if (!status?.available) return
    setDismissed(status.available.version)
    try {
      localStorage.setItem('selfcrm-retail:update-dismissed', status.available.version)
    } catch {
      // Приватный режим: просто скроем до перезагрузки.
    }
  }

  return (
    <div className={cx('update-banner', active && 'update-banner-active')} role="status">
      <Icon name={active ? 'refresh' : 'download'} size={18} />
      <span className="update-banner-text">{text}</span>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={() => navigate({ name: 'settings', id: null })}
      >
        Открыть настройки
      </button>
      {!active && (
        <button type="button" className="icon-btn update-banner-close" onClick={dismiss} aria-label="Скрыть">
          <Icon name="close" size={16} />
        </button>
      )}
    </div>
  )
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2)
  return parts.map((part) => part[0]?.toUpperCase() ?? '').join('') || '?'
}

function readTheme(): 'light' | 'dark' {
  // Тема уже выставлена инлайновым скриптом в index.html — читаем её.
  const current = document.documentElement.getAttribute('data-theme')
  return current === 'dark' ? 'dark' : 'light'
}

export function SectionLink({ to, children }: { to: Route; children: ReactNode }) {
  return (
    <a className="section-link" href={routeHref(to)}>
      {children}
      <Icon name="chevron-right" size={16} />
    </a>
  )
}
