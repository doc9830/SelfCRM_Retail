import { useCallback, useEffect, useState } from 'react'
import { UNAUTHORIZED_EVENT, ApiError, api, errorText } from './api'
import { AppProvider, useApp } from './context'
import { Layout } from './components/Layout'
import { Button, Card, Loading } from './components/ui'
import { AuthBrand } from './components/AuthBrand'
import { navigate, useRoute, type Route, type RouteName } from './router'
import type { Bootstrap } from '../shared/types.js'
import { SetupScreen } from './screens/SetupScreen'
import { LoginScreen } from './screens/LoginScreen'
import { Dashboard } from './screens/Dashboard'
import { Products } from './screens/Products'
import { Documents } from './screens/Documents'
import { Points } from './screens/Points'
import { Users } from './screens/Users'
import { Settings } from './screens/Settings'
import { Audit } from './screens/Audit'
import { PrintDocument } from './screens/PrintDocument'
import { PriceTagsPrint } from './screens/PriceTagsPrint'
import { Sales } from './screens/Sales'
import { SaleNew } from './screens/SaleNew'
import { SaleCard } from './screens/SaleCard'
import { SalePayment } from './screens/SalePayment'
import { SaleReceipt } from './screens/SaleReceipt'
import { SaleInvoice } from './screens/SaleInvoice'
import { Cash } from './screens/Cash'
import { CashJournal } from './screens/CashJournal'
import { CashShiftReport } from './screens/CashShiftReport'
import { Transfers } from './screens/Transfers'
import { Reports } from './screens/Reports'
import { Preorders } from './screens/Preorders'
import { PromoCodes } from './screens/PromoCodes'
import { Clients } from './screens/Clients'
import { ClientDetail } from './screens/ClientDetail'
import { ImportData } from './screens/ImportData'
import { Equipment } from './screens/Equipment'

// Порядок загрузки: спрашиваем состояние сервера, затем показываем мастер
// установки, форму входа или рабочее место. Сервер — единственный источник
// правды: даже если в браузере остался старый ответ, он перезапрашивается.
type Phase = 'loading' | 'error' | 'setup' | 'login' | 'ready' | 'print'

const TITLES: Record<RouteName, string> = {
  dashboard: 'Сводка',
  products: 'Каталог и склад',
  priceTags: 'Печать ценников',
  documents: 'Документы',
  sales: 'Продажи',
  saleNew: 'Новая продажа',
  saleEdit: 'Редактирование заказа',
  salePay: 'Оплата заказа',
  saleCard: 'Карточка заказа',
  saleReceipt: 'Чек продажи',
  saleInvoice: 'Товарный чек',
  cash: 'Касса',
  cashJournal: 'Касса',
  shiftReport: 'Отчёт по смене',
  transfers: 'Каталог и склад',
  reports: 'Документы',
  preorders: 'Предзаказы',
  promoCodes: 'Промокоды',
  clients: 'Клиенты',
  client: 'Карточка клиента',
  import: 'Импорт данных',
  points: 'Торговые точки',
  equipment: 'Оборудование',
  users: 'Пользователи',
  settings: 'Настройки',
  audit: 'Журнал действий',
  print: 'Печать документа',
}

export function App() {
  const [phase, setPhase] = useState<Phase>('loading')
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try {
      const data = await api.get<Bootstrap>('/bootstrap')
      setBootstrap(data)
      setError('')
      if (!data.initialized) setPhase('setup')
      else if (!data.user) setPhase('login')
      else setPhase('ready')
    } catch (caught) {
      // 401 на bootstrap — это не «сервер не отвечает», а отсутствие или
      // истечение сессии. Показываем форму входа, чтобы можно было войти.
      if (caught instanceof ApiError && caught.status === 401) {
        setBootstrap(null)
        setError('')
        setPhase('login')
        return
      }
      setError(errorText(caught))
      setPhase('error')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Сессия могла истечь в любой момент: возвращаемся к входу.
  useEffect(() => {
    const onUnauthorized = () => void load()
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
  }, [load])

  if (phase === 'loading') {
    return (
      <div className="auth-screen">
        <Card className="auth-card">
          <AuthBrand title="SelfCRM Retail" subtitle="Подключаемся к серверу…" />
          <Loading />
        </Card>
      </div>
    )
  }

  if (phase === 'error') {
    return (
      <div className="auth-screen">
        <Card className="auth-card">
          <AuthBrand title="SelfCRM Retail" subtitle="Сервер не отвечает" />
          <div className="error-note">{error}</div>
          <div className="hint-line">
            Проверьте, что контейнер запущен и адрес в браузере указывает на него. Затем повторите
            попытку.
          </div>
          <Button icon="refresh" onClick={() => void load()}>
            Повторить
          </Button>
        </Card>
      </div>
    )
  }

  if (phase === 'setup') {
    return (
      <SetupScreen
        setupTokenRequired={bootstrap?.setupTokenRequired}
        onDone={(data) => {
          setBootstrap(data)
          setPhase('ready')
        }}
      />
    )
  }

  if (phase === 'login' || !bootstrap) {
    return <LoginScreen onDone={(data) => { setBootstrap(data); setPhase('ready') }} />
  }

  return (
    <AppProvider bootstrap={bootstrap} onLogout={() => void load()}>
      <Shell />
    </AppProvider>
  )
}

function Shell() {
  const route = useRoute()
  const { can } = useApp()

  // Вкладки раздела живут на отдельных адресах. Если сотрудник открыл
  // вкладку, на которую у него нет прав (например, «Смену» без права
  // оформлять продажи), уводим его на доступную часть раздела — иначе
  // экран показал бы ошибку доступа.
  if (route.name === 'cash' && !can('salesCreate')) {
    return (
      <Redirect
        to={{ name: can('salesView') || can('reportsView') ? 'cashJournal' : 'dashboard', id: null }}
      />
    )
  }
  if (route.name === 'cashJournal' && !can('salesView') && !can('reportsView')) {
    return <Redirect to={{ name: can('salesCreate') ? 'cash' : 'dashboard', id: null }} />
  }
  if (route.name === 'products' && !can('catalogView') && !can('stockView')) {
    return <Redirect to={{ name: can('transferCreate') ? 'transfers' : 'dashboard', id: null }} />
  }
  if (route.name === 'transfers' && !can('transferCreate')) {
    return <Redirect to={{ name: can('catalogView') || can('stockView') ? 'products' : 'dashboard', id: null }} />
  }
  if (route.name === 'documents' && !can('documentsView')) {
    return <Redirect to={{ name: can('reportsView') ? 'reports' : 'dashboard', id: null }} />
  }
  if (route.name === 'reports' && !can('reportsView')) {
    return <Redirect to={{ name: can('documentsView') ? 'documents' : 'dashboard', id: null }} />
  }
  if (route.name === 'audit' && !can('auditView')) {
    return <Redirect to={{ name: 'dashboard', id: null }} />
  }
  if (
    route.name === 'import' &&
    !can('catalogManage') &&
    !can('customersManage') &&
    !can('stockAdjust')
  ) {
    return <Redirect to={{ name: 'dashboard', id: null }} />
  }

  // Печать — отдельная страница: без меню, чтобы на бумагу не попал интерфейс.
  if (route.name === 'print') {
    return <PrintDocument id={route.id ?? ''} />
  }

  // Ценники печатаются с отдельного экрана: меню не должно попасть на бумагу.
  if (route.name === 'priceTags') {
    return <PriceTagsPrint />
  }

  // Чек продажи — тоже самостоятельный экран: его печатают сразу после кассы.
  if (route.name === 'saleReceipt') {
    return <SaleReceipt id={route.id ?? ''} />
  }

  // Полноразмерный товарный чек на A4 — отдельная печатная форма продажи.
  if (route.name === 'saleInvoice') {
    return <SaleInvoice id={route.id ?? ''} />
  }

  return (
    <Layout route={route} title={TITLES[route.name]}>
      {route.name === 'dashboard' && <Dashboard />}
      {route.name === 'products' && <Products />}
      {route.name === 'documents' && <Documents />}
      {route.name === 'sales' && <Sales />}
      {route.name === 'saleNew' && <SaleNew />}
      {route.name === 'saleEdit' && <SaleNew editId={route.id ?? ''} />}
      {route.name === 'saleCard' && <SaleCard id={route.id ?? ''} />}
      {route.name === 'salePay' && <SalePayment id={route.id ?? ''} />}
      {route.name === 'cash' && <Cash />}
      {route.name === 'cashJournal' && <CashJournal />}
      {route.name === 'shiftReport' && <CashShiftReport id={route.id ?? ''} />}
      {route.name === 'transfers' && <Transfers />}
      {route.name === 'reports' && <Reports />}
      {route.name === 'preorders' && <Preorders />}
      {route.name === 'promoCodes' && <PromoCodes />}
      {route.name === 'clients' && <Clients />}
      {route.name === 'client' && <ClientDetail id={route.id ?? 'new'} />}
      {route.name === 'import' && <ImportData />}
      {route.name === 'points' && <Points />}
      {route.name === 'equipment' && <Equipment />}
      {route.name === 'users' && <Users />}
      {route.name === 'settings' && <Settings />}
      {route.name === 'audit' && <Audit />}
    </Layout>
  )
}

// Мягкий переход: адрес меняется после монтирования, поэтому не мигает
// ошибкой доступа и не ломает правила React о побочных эффектах в рендере.
function Redirect({ to }: { to: Route }) {
  useEffect(() => {
    navigate(to)
  }, [to.name, to.id])
  return <Loading text="Открываем раздел…" />
}
