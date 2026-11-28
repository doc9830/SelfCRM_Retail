import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { money, qty as fmtQty, round2 } from '../../shared/format.js'
import type { Customer, Product, ProductKind, PromoCode, SaleDetail } from '../../shared/types.js'
import { Icon } from '../components/Icons'
import {
  Button,
  Card,
  ErrorNote,
  Field,
  Input,
  Loading,
  Textarea,
  cx,
} from '../components/ui'
import { navigate } from '../router'

// Оформление заказа. Слева — покупатель, в центре — товары и скидка,
// справа — итог и комментарий: продавец заполняет заказ по центру, а итог
// всегда виден справа.
//
// Заказ создаётся без списания остатка: товары в нём сразу резервируются.
// Затем открывается страница оплаты: там выбирают наличные или карту. Нехватка
// свободного остатка не мешает продаже — склад может уйти в минус. Предзаказ
// можно создать сразу кнопкой «Создать предзаказ» или перевести в него уже
// созданный заказ из карточки.
//
// Тот же экран открывается для правки непроведённого заказа (editId):
// меняются состав, клиент, скидка и комментарий, а платежи и склад остаются.
//
// Горячие клавиши: F2 — поиск товара, Enter — добавить, ↑/↓ — подсказки,
// Ctrl+Enter или F9 — создать/сохранить заказ.

interface CartLine {
  key: string
  productId: string
  name: string
  sku: string
  unit: string
  kind: ProductKind
  qty: number
  price: number
  // stock — физический остаток, reserved — чужой резерв, available — свободно.
  stock: number
  reserved: number
  available: number
}

type DiscountMode = 'none' | 'percent' | 'amount' | 'promo'

function toNumber(value: string): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function lineFromProduct(product: Product): CartLine {
  return {
    key: product.id,
    productId: product.id,
    name: product.name,
    sku: product.sku,
    unit: product.unit,
    kind: product.kind,
    qty: 1,
    price: product.price,
    stock: product.stock ?? 0,
    reserved: product.reserved ?? 0,
    available: product.available ?? product.stock ?? 0,
  }
}

export function SaleNew({ editId }: { editId?: string } = {}) {
  const { can, currentPoint, openShiftPointId, points, setCurrentPoint } = useApp()
  const editing = Boolean(editId)
  const [catalog, setCatalog] = useState<Product[]>([])
  const [loading, setLoading] = useState(true)
  const [editSale, setEditSale] = useState<SaleDetail | null>(null)
  const [editLoading, setEditLoading] = useState(editing)
  const [editError, setEditError] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [cart, setCart] = useState<CartLine[]>([])
  const [query, setQuery] = useState('')
  const [suggestOpen, setSuggestOpen] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const [comment, setComment] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let alive = true
    setLoading(true)
    api
      .get<Product[]>('/sales/catalog', {
        // При правке исключаем резерв самого заказа, иначе его позиции
        // уменьшали бы доступный остаток в подсказках и корзине.
        query: { excludeSaleId: editId },
      })
      .then((data) => {
        if (!alive) return
        setCatalog(data)
        // При смене точки обновляем остатки и справочные поля в уже
        // собранной корзине. Количество и цену, которые правил продавец,
        // не трогаем.
        const byId = new Map(data.map((product) => [product.id, product]))
        setCart((prev) =>
          prev.map((line) => {
            const product = byId.get(line.productId)
            return product
              ? {
                  ...line,
                  name: product.name,
                  sku: product.sku,
                  unit: product.unit,
                  kind: product.kind,
                  stock: product.stock ?? 0,
                  reserved: product.reserved ?? 0,
                  available: product.available ?? product.stock ?? 0,
                }
              : line
          }),
        )
      })
      .catch((caught) => {
        if (alive) setError(errorText(caught))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [currentPoint?.id])

  // Загружаем заказ для правки. Проверка статуса дублирует серверную:
  // проведённый заказ нельзя открыть на редактирование даже по прямой ссылке.
  useEffect(() => {
    if (!editId) {
      setEditSale(null)
      setEditError('')
      setEditLoading(false)
      return
    }
    let alive = true
    setEditLoading(true)
    setEditError('')
    setError('')
    setBusy(false)
    setQuery('')
    setSuggestOpen(false)
    setComment('')
    setCart([])
    api
      .get<SaleDetail>(`/sales/${editId}`)
      .then((data) => {
        if (!alive) return
        if (data.status !== 'new' && data.status !== 'preorder') {
          setEditSale(null)
          setEditError(
            data.status === 'paid'
              ? 'Заказ уже проведён — редактировать можно только непроведённые заказы.'
              : 'Отменённый заказ нельзя редактировать.',
          )
          return
        }

        setEditSale(data)
        // Справочные поля берём из каталога, если он уже загрузился. Если
        // каталог придёт позже, эффект загрузки каталога дополнит строки.
        const byId = new Map(catalog.map((product) => [product.id, product]))
        setCart(
          data.items.map((item, index) => {
            const product = byId.get(item.productId)
            return {
              key: `${item.productId || 'item'}-${index}`,
              productId: item.productId,
              name: product?.name || item.name,
              sku: product?.sku ?? '',
              unit: product?.unit || item.unit,
              kind: product?.kind ?? 'product',
              qty: item.qty,
              price: item.price,
              stock: product?.stock ?? 0,
              reserved: product?.reserved ?? 0,
              available: product?.available ?? product?.stock ?? 0,
            }
          }),
        )

        const hasCustomer = Boolean(
          data.customerId || data.customerName || data.customerPhone,
        )
        setNoCustomer(!hasCustomer)
        setCustomerId(data.customerId)
        setCustomerName(data.customerName)
        setCustomerPhone(data.customerPhone)
        setCustomerQuery('')
        setCustomers([])
        setCustomerOpen(false)
        setCustomerIsNew(!data.customerId && hasCustomer)

        setComment(data.comment)
        const mode: DiscountMode = data.promoCode
          ? 'promo'
          : data.discountAmount > 0
            ? 'amount'
            : data.discountPercent > 0
              ? 'percent'
              : 'none'
        setDiscountMode(mode)
        setDiscountPercent(data.discountPercent > 0 ? data.discountPercent : 5)
        setDiscountAmount(data.discountAmount > 0 ? String(data.discountAmount) : '')
        setPromo(
          data.promoCode
            ? {
                id: '',
                code: data.promoCode,
                percent: data.discountPercent,
                active: true,
                createdAt: '',
              }
            : null,
        )
        setPromoQuery(data.promoCode)
        setPromoError('')
      })
      .catch((caught) => {
        if (alive) setEditError(errorText(caught))
      })
      .finally(() => {
        if (alive) setEditLoading(false)
      })
    return () => {
      alive = false
    }
    // Каталог намеренно не в зависимостях: при его обновлении не нужно
    // повторно запрашивать заказ и затирать правки продавца.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editId])

  // Правка — операция точки заказа: переключаемся на неё до отрисовки, чтобы
  // каталог и остатки в POS не остались с другой точки. Смена при этом может
  // быть открыта где угодно — ниже экран явно попросит открыть её на точке
  // заказа. Переключаем и при отсутствии смены, чтобы кнопка «Касса» вела на
  // нужную точку.
  useLayoutEffect(() => {
    const pointId = editSale?.pointId
    if (!editing || !pointId || currentPoint?.id === pointId) return
    setCurrentPoint(pointId)
  }, [editing, editSale?.pointId, currentPoint?.id, setCurrentPoint])

  // Подсказки: сначала совпадения с начала названия, затем по артикулу,
  // затем всё, где встречается введённое. Товары без остатка тоже доступны:
  // их можно продать в минус или отложить предзаказом.
  const suggestions = useMemo(() => {
    const q = query.trim().toLowerCase()
    const digits = q.replace(/\D/g, '')
    // Пока продавец ничего не ввёл, подсказок нет: список открывается только
    // с началом ввода, а не от простого клика по полю.
    if (!q) return []
    const matched = catalog.filter((product) => {
      if (product.name.toLowerCase().includes(q)) return true
      if (product.sku.toLowerCase().includes(q)) return true
      if (product.barcode.toLowerCase().includes(q)) return true
      return (
        digits.length >= 3 &&
        (product.sku.replace(/\D/g, '').includes(digits) ||
          product.barcode.replace(/\D/g, '').includes(digits))
      )
    })
    // Точное совпадение штрихкода — первым: сканер присылает цифры и Enter,
    // и продавец не должен выбирать товар из списка вручную.
    const rank = (product: Product): number => {
      if (product.barcode && product.barcode.toLowerCase() === q) return 0
      if (product.name.toLowerCase().startsWith(q)) return 1
      if (product.sku.toLowerCase().startsWith(q)) return 2
      if (product.barcode.toLowerCase().startsWith(q)) return 3
      return 4
    }
    return matched
      .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'ru'))
      .slice(0, 8)
  }, [catalog, query])

  useEffect(() => {
    setHighlight(0)
  }, [query])

  const focusSearch = useCallback(() => {
    searchRef.current?.focus()
    searchRef.current?.select()
  }, [])

  const subtotal = round2(cart.reduce((sum, line) => sum + line.qty * line.price, 0))
  const totalQty = cart.reduce((sum, line) => sum + line.qty, 0)

  function addProduct(product: Product) {
    const inCart = cart.find((line) => line.productId === product.id)
    if (inCart) {
      setCart((prev) =>
        prev.map((line) =>
          line.productId === product.id ? { ...line, qty: line.qty + 1 } : line,
        ),
      )
    } else {
      setCart((prev) => [...prev, lineFromProduct(product)])
    }
    setError('')
    setQuery('')
    setSuggestOpen(false)
    setHighlight(0)
    focusSearch()
  }

  function setLineQty(key: string, value: number) {
    const next = Math.max(1, Math.trunc(value) || 1)
    setCart((prev) => prev.map((item) => (item.key === key ? { ...item, qty: next } : item)))
  }

  function stepQty(key: string, delta: number) {
    const line = cart.find((item) => item.key === key)
    if (line) setLineQty(key, line.qty + delta)
  }

  function setLinePrice(key: string, value: number) {
    const next = Math.max(0, round2(value))
    setCart((prev) => prev.map((item) => (item.key === key ? { ...item, price: next } : item)))
  }

  function removeLine(key: string) {
    setCart((prev) => prev.filter((item) => item.key !== key))
  }

  // ----- покупатель -----
  const [noCustomer, setNoCustomer] = useState(true)
  const [customerId, setCustomerId] = useState<string | null>(null)
  const [customerName, setCustomerName] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [customerQuery, setCustomerQuery] = useState('')
  const [customers, setCustomers] = useState<Customer[]>([])
  const [customerOpen, setCustomerOpen] = useState(false)
  const [customerHighlight, setCustomerHighlight] = useState(0)
  const [customerIsNew, setCustomerIsNew] = useState(false)
  const customerRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (noCustomer || customerId) return
    const text = customerQuery.trim()
    if (!text) {
      setCustomers([])
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      api
        .get<Customer[]>('/customers', { query: { query: text, limit: 8 } })
        .then((data) => {
          if (alive) setCustomers(data)
        })
        .catch(() => {
          if (alive) setCustomers([])
        })
    }, 180)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [customerQuery, noCustomer, customerId])

  useEffect(() => {
    setCustomerHighlight(0)
  }, [customerQuery])

  function resetCustomer() {
    setCustomerId(null)
    setCustomerName('')
    setCustomerPhone('')
    setCustomerQuery('')
    setCustomers([])
    setCustomerIsNew(false)
    setCustomerOpen(false)
    setError('')
    window.setTimeout(() => customerRef.current?.focus(), 0)
  }

  function selectCustomer(customer: Customer) {
    setCustomerId(customer.id)
    setCustomerName(customer.name)
    setCustomerPhone(customer.phone)
    setCustomerQuery('')
    setCustomers([])
    setCustomerOpen(false)
    setCustomerIsNew(false)
    setError('')
  }

  function startNewCustomer(text: string) {
    const trimmed = text.trim()
    if (!trimmed) return
    const digits = trimmed.replace(/\D/g, '')
    const looksLikePhone = digits.length >= 6 && !/[A-Za-zА-Яа-яЁё]/.test(trimmed)
    setCustomerId(null)
    setCustomerIsNew(true)
    setCustomerName(looksLikePhone ? '' : trimmed)
    setCustomerPhone(looksLikePhone ? trimmed : '')
    setCustomerQuery('')
    setCustomers([])
    setCustomerOpen(false)
    setError('')
  }

  const customerNeedsDetails = !noCustomer && !customerId && !customerName && !customerPhone

  function toggleNoCustomer(checked: boolean) {
    setNoCustomer(checked)
    setError('')
    if (checked) return
    window.setTimeout(() => customerRef.current?.focus(), 0)
  }


  // ----- скидка -----
  const [discountMode, setDiscountMode] = useState<DiscountMode>('none')
  const [discountPercent, setDiscountPercent] = useState(5)
  // Сумма хранится строкой: продавец может очистить поле и ввести значение
  // с клавиатуры, не превращая пустое поле в ноль раньше времени.
  const [discountAmount, setDiscountAmount] = useState('')
  const [promoQuery, setPromoQuery] = useState('')
  const [promo, setPromo] = useState<PromoCode | null>(null)
  const [promoBusy, setPromoBusy] = useState(false)
  const [promoError, setPromoError] = useState('')

  const discountPercentValue =
    discountMode === 'percent'
      ? discountPercent
      : discountMode === 'promo'
        ? (promo?.percent ?? 0)
        : 0
  const discountAmountValue =
    discountMode === 'amount' ? Math.max(0, round2(toNumber(discountAmount))) : 0
  const discountTotal =
    discountMode === 'amount'
      ? Math.min(subtotal, discountAmountValue)
      : round2((subtotal * discountPercentValue) / 100)
  const total = round2(subtotal - discountTotal)

  function switchDiscount(mode: DiscountMode) {
    setDiscountMode(mode)
    setPromoError('')
    setError('')
  }

  async function applyPromo() {
    const code = promoQuery.trim()
    if (!code) {
      setPromoError('Введите промокод')
      return
    }
    setPromoBusy(true)
    setPromoError('')
    try {
      const found = await api.get<PromoCode>('/promo-codes/lookup', { query: { code } })
      setPromo(found)
      setPromoQuery(found.code)
      setDiscountMode('promo')
    } catch (caught) {
      setPromo(null)
      setPromoError(errorText(caught))
    } finally {
      setPromoBusy(false)
    }
  }

  function clearPromo() {
    setPromo(null)
    setPromoQuery('')
    setPromoError('')
  }

  async function submit(preorder = false) {
    if (busy) return
    if (cart.length === 0) {
      setError('Добавьте товар: начните вводить название или артикул в поиске')
      focusSearch()
      return
    }
    if (customerNeedsDetails) {
      setError('Укажите имя или телефон клиента либо поставьте галочку «Нет данных»')
      customerRef.current?.focus()
      return
    }
    if (discountMode === 'promo' && !promo) {
      setError('Примените промокод или выберите другой вид скидки')
      return
    }
    if (discountMode === 'amount') {
      if (discountAmountValue <= 0) {
        setError('Укажите сумму скидки больше нуля')
        return
      }
      if (discountAmountValue > subtotal) {
        setError(`Скидка не может быть больше суммы заказа (${money(subtotal)})`)
        return
      }
    }
    const paidTotal = editSale?.paidTotal ?? 0
    if (editing && total + 0.005 < paidTotal) {
      setError(
        `Итог заказа не может быть меньше уже принятых оплат (${money(
          paidTotal,
        )}). Увеличьте состав или уменьшите скидку.`,
      )
      return
    }
    setBusy(true)
    setError('')
    try {
      const payload = {
        items: cart.map((line) => ({
          productId: line.productId,
          qty: line.qty,
          price: line.price,
        })),
        comment: comment.trim() || undefined,
        discountPercent: discountMode === 'percent' ? discountPercent : 0,
        discountAmount: discountMode === 'amount' ? discountAmountValue : undefined,
        promoCode: discountMode === 'promo' ? promo?.code : undefined,
        customer: noCustomer
          ? null
          : {
              id: customerId ?? undefined,
              name: customerId ? undefined : customerName.trim() || undefined,
              phone: customerId ? undefined : customerPhone.trim() || undefined,
            },
      }

      if (editing) {
        if (!editId) {
          setError('Не выбран заказ для редактирования')
          setBusy(false)
          return
        }
        // Статус, склад и оплаты сохраняет сервер: клиент присылает только
        // новое содержимое заказа.
        const updated = await api.patch<SaleDetail>(`/sales/${editId}`, payload)
        navigate({ name: 'saleCard', id: updated.id })
        return
      }

      const sale = await api.post<SaleDetail>('/sales', {
        ...payload,
        // Предзаказ создаётся тем же запросом: не бывает заказа, который
        // случайно остался обычным из-за ошибки второго запроса.
        preorder: preorder || undefined,
      })
      // Заказ создан — сразу открываем оплату. Товар ещё не списан:
      // сначала деньги, потом выдача со склада.
      navigate({ name: 'salePay', id: sale.id })
    } catch (caught) {
      setError(errorText(caught))
      setBusy(false)
    }
  }



  // Обработчик горячих клавиш не пересоздаётся на каждый ввод: актуальную
  // функцию submit хранит ref. Раньше эффект без зависимостей снимал и снова
  // вешал listener после каждой отрисовки.
  const submitRef = useRef(submit)
  submitRef.current = submit
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'F2') {
        event.preventDefault()
        focusSearch()
        return
      }
      const submitKey =
        (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) || event.key === 'F9'
      if (submitKey) {
        event.preventDefault()
        void submitRef.current()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [focusSearch])

  if (!can('salesCreate')) {
    return (
      <Card>
        <div className="empty">
          <div className="empty-icon">
            <Icon name="lock" size={28} />
          </div>
          <div className="empty-title">Оформление продаж недоступно</div>
          <div className="empty-desc">
            Администратор не выдал право «Оформлять продажи». Попросите его изменить права
            пользователя.
          </div>
        </div>
      </Card>
    )
  }

  if (editing && editError) {
    return (
      <Card>
        <div className="empty">
          <div className="empty-icon">
            <Icon name="lock" size={28} />
          </div>
          <div className="empty-title">Заказ нельзя редактировать</div>
          <div className="empty-desc">{editError}</div>
          <div className="toolbar" style={{ justifyContent: 'center', marginTop: 14 }}>
            {editId && (
              <Button
                variant="outline"
                icon="chevron-left"
                onClick={() => navigate({ name: 'saleCard', id: editId })}
              >
                К заказу
              </Button>
            )}
            <Button icon="receipt" onClick={() => navigate({ name: 'sales', id: null })}>
              Журнал продаж
            </Button>
          </div>
        </div>
      </Card>
    )
  }

  if (editing && editLoading) {
    return <Loading text="Открываем заказ…" />
  }

  const shiftPoint = points.find((point) => point.id === openShiftPointId)
  // Для нового заказа важна текущая точка, для правки — точка самого заказа.
  const editPoint = points.find((point) => point.id === editSale?.pointId)
  const targetPointId = editing ? editSale?.pointId : currentPoint?.id
  const shiftReady = Boolean(targetPointId && openShiftPointId === targetPointId)
  if (!shiftReady) {
    return (
      <Card>
        <div className="empty">
          <div className="empty-icon">
            <Icon name="cash" size={28} />
          </div>
          <div className="empty-title">
            {openShiftPointId ? 'Смена открыта на другой точке' : 'Смена не открыта'}
          </div>
          <div className="empty-desc">
            {editing
              ? openShiftPointId
                ? `Заказ оформлен на точке «${editPoint?.name ?? '—'}», а смена открыта на «${shiftPoint?.name ?? '—'}». Закройте смену и откройте её на точке заказа — тогда состав и скидку можно будет изменить.`
                : `Редактировать заказ можно после открытия кассовой смены на точке «${editPoint?.name ?? '—'}».`
              : openShiftPointId
                ? `Заказы можно создавать только на точке открытой смены «${shiftPoint?.name ?? '—'}». Другие точки доступны для просмотра.`
                : `Оформить заказ можно после открытия кассовой смены на точке «${currentPoint?.name ?? '—'}».`}
          </div>
          <div className="toolbar" style={{ justifyContent: 'center', marginTop: 14 }}>
            {!editing && shiftPoint && shiftPoint.id !== currentPoint?.id && (
              <Button icon="map-pin" onClick={() => setCurrentPoint(shiftPoint.id)}>
                Перейти к смене
              </Button>
            )}
            <Button variant="outline" icon="cash" onClick={() => navigate({ name: 'cash', id: null })}>
              Касса
            </Button>
            {editing && editId && (
              <Button
                variant="ghost"
                icon="chevron-left"
                onClick={() => navigate({ name: 'saleCard', id: editId })}
              >
                К заказу
              </Button>
            )}
          </div>
        </div>
      </Card>
    )
  }

  function onSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!query.trim()) return
      setSuggestOpen(true)
      setHighlight((index) => (suggestions.length ? Math.min(index + 1, suggestions.length - 1) : 0))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlight((index) => Math.max(0, index - 1))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const product = suggestions[highlight] ?? (suggestions.length === 1 ? suggestions[0] : null)
      if (product) addProduct(product)
      return
    }
    if (event.key === 'Escape') setSuggestOpen(false)
  }

  function onCustomerKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    const hasNewOption = customerQuery.trim().length > 0
    const optionsCount = customers.length + (hasNewOption ? 1 : 0)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setCustomerOpen(true)
      setCustomerHighlight((index) => (optionsCount ? Math.min(index + 1, optionsCount - 1) : 0))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setCustomerHighlight((index) => Math.max(0, index - 1))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (customerHighlight < customers.length) {
        selectCustomer(customers[customerHighlight])
      } else if (hasNewOption) {
        startNewCustomer(customerQuery)
      }
      return
    }
    if (event.key === 'Escape') setCustomerOpen(false)
  }

  return (
    <div className="pos pos-order">
      <aside className="pos-left">
        <Card className="pos-card pos-customer">
          <div className="pos-card-head">
            <div>
              <div className="pos-card-title">Покупатель</div>
              <div className="pos-card-sub">Сначала данные клиента, затем товары и скидка.</div>
            </div>
            <label className="checkbox checkbox-inline">
              <input
                type="checkbox"
                checked={noCustomer}
                onChange={(event) => toggleNoCustomer(event.target.checked)}
              />
              <span className="checkbox-text">Нет данных</span>
            </label>
          </div>

          {noCustomer ? (
            <div className="pos-customer-empty">
              <Icon name="users" size={18} />
              <span>Заказ без привязки к клиенту — чек сохранится и так.</span>
            </div>
          ) : customerId ? (
            <div className="customer-card">
              <div>
                <div className="cell-title">{customerName || customerPhone}</div>
                {customerName && (
                  <div className="cell-sub">{customerPhone || 'телефон не указан'}</div>
                )}
              </div>
              <Button variant="ghost" size="sm" onClick={resetCustomer}>
                Изменить
              </Button>
            </div>
          ) : customerIsNew ? (
            <div className="pos-customer-new">
              <div className="form-grid">
                <Field label="Имя клиента">
                  <Input
                    value={customerName}
                    onChange={(event) => setCustomerName(event.target.value)}
                    placeholder="Например: Анна"
                    autoFocus
                  />
                </Field>
                <Field
                  label="Телефон"
                  hint="Имя и телефон сохранятся в карточку клиента — её можно открыть в разделе «Клиенты»"
                >
                  <Input
                    type="tel"
                    value={customerPhone}
                    onChange={(event) => setCustomerPhone(event.target.value)}
                    placeholder="+7 999 123-45-67"
                  />
                </Field>
              </div>
              <button type="button" className="link-btn" onClick={resetCustomer}>
                Выбрать из списка
              </button>
            </div>
          ) : (
            <div className="field pos-customer-search">
              <span className="field-label">Клиент по имени или телефону</span>
              <div className="suggest">
                <input
                  ref={customerRef}
                  className="input"
                  value={customerQuery}
                  onChange={(event) => {
                    setCustomerQuery(event.target.value)
                    setCustomerOpen(true)
                    setError('')
                  }}
                  onFocus={() => setCustomerOpen(true)}
                  onBlur={() => window.setTimeout(() => setCustomerOpen(false), 120)}
                  onKeyDown={onCustomerKeyDown}
                  placeholder="Анна или +7 999…"
                  aria-label="Поиск клиента"
                />
                {customerOpen && (customers.length > 0 || customerQuery.trim()) && (
                  <div className="suggest-list">
                    {customers.map((customer, index) => (
                      <button
                        type="button"
                        key={customer.id}
                        className={cx(
                          'suggest-item',
                          index === customerHighlight && 'suggest-item-active',
                        )}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => setCustomerHighlight(index)}
                        onClick={() => selectCustomer(customer)}
                      >
                        <span className="suggest-main">
                          <span className="suggest-title">{customer.name || 'Без имени'}</span>
                          <span className="suggest-sub">
                            {customer.phone || 'телефон не указан'}
                          </span>
                        </span>
                      </button>
                    ))}
                    {customerQuery.trim() && (
                      <button
                        type="button"
                        className={cx(
                          'suggest-item',
                          'suggest-new',
                          customerHighlight === customers.length && 'suggest-item-active',
                        )}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => startNewCustomer(customerQuery)}
                      >
                        <span className="suggest-main">
                          <span className="suggest-title">
                            Новый клиент: «{customerQuery.trim()}»
                          </span>
                          <span className="suggest-sub">Карточка создастся при создании заказа</span>
                        </span>
                      </button>
                    )}
                  </div>
                )}
              </div>
              <span className="field-hint">
                Enter выберет из подсказок; если клиента нет — укажите имя и телефон, и карточка
                создастся вместе с заказом
              </span>
            </div>
          )}
        </Card>
      </aside>

      <div className="pos-main">
        {error && <ErrorNote>{error}</ErrorNote>}
        {editing && editSale && (
          <div className="notice-note">
            Редактируется заказ {editSale.number}. Состав и скидка сохранятся без списания
            склада; уже принятые оплаты останутся в заказе.
          </div>
        )}

        <Card className="pos-card pos-products">
          <div className="pos-card-head">
            <div>
              <div className="pos-card-title">Товары</div>
              <div className="pos-card-sub">
                Название или артикул — подсказки появятся сразу. В подсказках видно свободный
                остаток и резерв. Нет свободного остатка — не страшно: товар можно продать в
                минус.
              </div>
            </div>
            <span className="badge badge-blue">{cart.length} поз.</span>
          </div>

          <div className="pos-search">
            <div className="search">
              <Icon name="search" size={18} />
              <input
                ref={searchRef}
                className="input pos-search-input"
                value={query}
                onChange={(event) => {
                  const value = event.target.value
                  setQuery(value)
                  // Список подсказок живёт только пока есть введённый текст.
                  setSuggestOpen(value.trim().length > 0)
                  setError('')
                }}
                onBlur={() => window.setTimeout(() => setSuggestOpen(false), 120)}
                onKeyDown={onSearchKeyDown}
                placeholder="Товар: название, артикул или штрихкод — Enter добавит"
                aria-label="Поиск товара"
                autoFocus
              />
            </div>
            <div className="pos-hotkeys">
              <kbd>F2</kbd> поиск · <kbd>↑</kbd> <kbd>↓</kbd> выбор · <kbd>Enter</kbd> добавить
            </div>

            {suggestOpen && query.trim().length > 0 && (
              <div className="suggest-list">
                {suggestions.length === 0 ? (
                  <div className="suggest-empty">
                    {catalog.length === 0
                      ? 'Каталог пуст — сначала заведите товары'
                      : 'Ничего не найдено: проверьте название, артикул или штрихкод'}
                  </div>
                ) : (
                  suggestions.map((product, index) => {
                    const stock = product.stock ?? 0
                    const reserved = product.reserved ?? 0
                    const available = product.available ?? stock
                    const out = product.kind !== 'service' && available <= 0
                    return (
                      <button
                        type="button"
                        key={product.id}
                        className={cx(
                          'suggest-item',
                          index === highlight && 'suggest-item-active',
                          out && 'suggest-item-out',
                        )}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => setHighlight(index)}
                        onClick={() => addProduct(product)}
                      >
                        <span className="suggest-main">
                          <span className="suggest-title">
                            {product.name}
                            {product.kind === 'service' && (
                              <span className="suggest-tag">услуга</span>
                            )}
                          </span>
                          <span className="suggest-sub">
                            {[
                              product.sku,
                              product.barcode && `штрихкод ${product.barcode}`,
                              product.kind === 'service'
                                ? 'не списывается со склада'
                                : `${fmtQty(stock)} ${product.unit} на складе`,
                              product.kind !== 'service' && reserved > 0
                                ? `в резерве ${fmtQty(reserved)}`
                                : '',
                              product.kind !== 'service'
                                ? out
                                  ? 'свободных нет — можно продать в минус'
                                  : `свободно ${fmtQty(available)}`
                                : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </span>
                        <span className="suggest-price">{money(product.price)}</span>
                      </button>
                    )
                  })
                )}
              </div>
            )}
          </div>


          {loading ? (
            <Loading text="Загружаем товары…" />
          ) : cart.length === 0 ? (
            <div className="pos-empty">
              <div className="empty-icon">
                <Icon name="cart" size={26} />
              </div>
              <div>
                <div className="empty-title">Корзина пуста</div>
                <div className="empty-desc">
                  Начните вводить название или артикул — количество и цену можно поправить
                  в таблице.
                </div>
              </div>
            </div>
          ) : (
            <div className="table-wrap pos-table-wrap">
              <table className="table pos-table">
                <thead>
                  <tr>
                    <th>Товар</th>
                    <th className="num">Кол-во</th>
                    <th className="num">Цена</th>
                    <th className="num">Сумма</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {cart.map((line) => {
                    const out = line.kind !== 'service' && line.qty > line.available
                    return (
                      <tr key={line.key} className={out ? 'pos-row-warn' : undefined}>
                        <td>
                          <div className="cell-title">{line.name}</div>
                          <div className="cell-sub">
                            {[
                              line.sku,
                              line.kind === 'service'
                                ? 'услуга'
                                : `${fmtQty(line.stock)} ${line.unit} на складе`,
                              line.kind !== 'service' && line.reserved > 0
                                ? `в резерве ${fmtQty(line.reserved)}`
                                : '',
                              line.kind === 'service'
                                ? ''
                                : out
                                  ? `свободно ${fmtQty(line.available)} — не хватает ${fmtQty(
                                      line.qty - line.available,
                                    )} ${line.unit}`
                                  : `свободно ${fmtQty(line.available)} ${line.unit}`,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        </td>
                        <td>
                          <div className="qty-stepper">
                            <button
                              type="button"
                              className="qty-btn"
                              onClick={() => stepQty(line.key, -1)}
                              aria-label="Уменьшить количество"
                              disabled={line.qty <= 1}
                            >
                              <Icon name="minus" size={14} />
                            </button>
                            <input
                              className="input qty-input"
                              type="number"
                              min={1}
                              step={1}
                              value={line.qty}
                              onChange={(event) => setLineQty(line.key, toNumber(event.target.value))}
                              aria-label={`Количество «${line.name}»`}
                            />
                            <button
                              type="button"
                              className="qty-btn"
                              onClick={() => stepQty(line.key, 1)}
                              aria-label="Увеличить количество"
                            >
                              <Icon name="plus" size={14} />
                            </button>
                          </div>
                        </td>
                        <td className="num">
                          <input
                            className="input price-input"
                            type="number"
                            min={0}
                            step="0.01"
                            value={line.price}
                            onChange={(event) => setLinePrice(line.key, toNumber(event.target.value))}
                            aria-label={`Цена «${line.name}»`}
                          />
                        </td>
                        <td className="num pos-line-sum">{money(line.price * line.qty)}</td>
                        <td className="actions">
                          <button
                            type="button"
                            className="icon-btn icon-btn-danger"
                            onClick={() => removeLine(line.key)}
                            aria-label={`Убрать «${line.name}»`}
                          >
                            <Icon name="trash" size={16} />
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>


        <Card className="pos-card pos-discount">
          <div className="pos-card-head">
            <div>
              <div className="pos-card-title">Скидка</div>
              <div className="pos-card-sub">
                Промокод создаёт администратор в разделе «Промокоды». Вручную — процент или
                фиксированная сумма.
              </div>
            </div>
            {discountPercentValue > 0 && (
              <span className="badge badge-green">−{discountPercentValue}%</span>
            )}
            {discountAmountValue > 0 && (
              <span className="badge badge-green">−{money(discountTotal)}</span>
            )}
          </div>

          <div className="segmented" role="tablist" aria-label="Вид скидки">
            <button
              type="button"
              role="tab"
              aria-selected={discountMode === 'none'}
              className={cx('segmented-item', discountMode === 'none' && 'segmented-item-active')}
              onClick={() => switchDiscount('none')}
            >
              Без скидки
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={discountMode === 'percent'}
              className={cx(
                'segmented-item',
                discountMode === 'percent' && 'segmented-item-active',
              )}
              onClick={() => switchDiscount('percent')}
            >
              Процент
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={discountMode === 'amount'}
              className={cx('segmented-item', discountMode === 'amount' && 'segmented-item-active')}
              onClick={() => switchDiscount('amount')}
            >
              Сумма
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={discountMode === 'promo'}
              className={cx('segmented-item', discountMode === 'promo' && 'segmented-item-active')}
              onClick={() => switchDiscount('promo')}
            >
              Промокод
            </button>
          </div>

          {discountMode === 'percent' && (
            <div className="discount-percent-field">
              <span className="field-label">Процент скидки</span>
              <div className="discount-percent-input">
                <Input
                  type="number"
                  min={1}
                  max={10}
                  step={1}
                  value={discountPercent}
                  onChange={(event) => {
                    const next = Math.trunc(toNumber(event.target.value))
                    setDiscountPercent(Math.min(10, Math.max(1, next)))
                  }}
                  aria-label="Процент скидки"
                />
                <span>%</span>
              </div>
              <span className="field-hint">Введите вручную или измените стрелками: от 1 до 10%.</span>
            </div>
          )}

          {discountMode === 'amount' && (
            <div className="discount-percent-field discount-amount-field">
              <span className="field-label">Сумма скидки</span>
              <div className="discount-percent-input">
                <Input
                  type="number"
                  min={0.01}
                  max={subtotal}
                  step="0.01"
                  value={discountAmount}
                  onChange={(event) => {
                    setDiscountAmount(event.target.value)
                    setError('')
                  }}
                  placeholder="0,00"
                  aria-label="Сумма скидки"
                />
                <span>₽</span>
              </div>
              <span className="field-hint">
                Не больше суммы заказа {money(subtotal)}. Скидка уменьшит итог сразу.
              </span>
            </div>
          )}

          {discountMode === 'promo' && (
            <div className="promo-block">
              <div className="promo-row">
                <div className="search">
                  <Icon name="tag" size={17} />
                  <input
                    className="input"
                    value={promoQuery}
                    onChange={(event) => {
                      setPromoQuery(event.target.value)
                      setPromoError('')
                      if (promo && event.target.value.trim().toUpperCase() !== promo.code) {
                        setPromo(null)
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        void applyPromo()
                      }
                    }}
                    placeholder="Например, SALE5"
                    aria-label="Промокод"
                    autoComplete="off"
                  />
                </div>
                <Button
                  variant="secondary"
                  onClick={() => void applyPromo()}
                  disabled={promoBusy || !promoQuery.trim()}
                >
                  {promoBusy ? 'Проверяем…' : 'Применить'}
                </Button>
              </div>
              {promo && (
                <div className="promo-applied">
                  <span className="promo-applied-icon">
                    <Icon name="check" size={15} />
                  </span>
                  <span>
                    Промокод <b>{promo.code}</b> — скидка {promo.percent}%
                  </span>
                  <button type="button" className="link-btn" onClick={clearPromo}>
                    Убрать
                  </button>
                </div>
              )}
              {promoError && <span className="field-error">{promoError}</span>}
            </div>
          )}

          {discountTotal > 0 && (
            <div className="discount-summary">
              <span>
                {discountMode === 'amount' ? 'Скидка суммой' : `Скидка ${discountPercentValue}%`}
              </span>
              <b>−{money(discountTotal)}</b>
            </div>
          )}
        </Card>
      </div>


      <aside className="pos-side">
        <Card className="pos-card pos-summary">
          <div className="pos-card-head">
            <div className="pos-card-title">
              {editing ? `Заказ ${editSale?.number ?? ''}` : 'Заказ'}
            </div>
            <span className={cx('badge', editing && 'badge-blue')}>
              {editing
                ? editSale?.status === 'preorder'
                  ? 'предзаказ'
                  : 'редактирование'
                : 'черновик'}
            </span>
          </div>
          <div className="pos-sum">
            <span>Позиций</span>
            <span>
              {cart.length} · {fmtQty(totalQty)} ед.
            </span>
          </div>
          <div className="pos-sum">
            <span>Сумма</span>
            <span>{money(subtotal)}</span>
          </div>
          {discountTotal > 0 && (
            <div className="pos-sum pos-sum-discount">
              <span>
                {discountMode === 'amount'
                  ? 'Скидка суммой'
                  : `Скидка${discountMode === 'promo' && promo ? ` · ${promo.code}` : ''}${
                      discountPercentValue > 0 ? ` (${discountPercentValue}%)` : ''
                    }`}
              </span>
              <span>−{money(discountTotal)}</span>
            </div>
          )}
          <div className="pos-total">
            <span>{editing ? 'Итого заказа' : 'К оплате'}</span>
            <span className="pos-total-value">{money(total)}</span>
          </div>
          {editing && editSale && (
            <>
              <div className="pos-sum">
                <span>Уже оплачено</span>
                <span>{money(editSale.paidTotal)}</span>
              </div>
              <div className="pos-sum">
                <span>Осталось оплатить</span>
                <span>{money(Math.max(0, round2(total - editSale.paidTotal)))}</span>
              </div>
            </>
          )}
          {editing ? (
            <>
              <Button
                className="btn-block pos-submit"
                icon="check"
                onClick={() => void submit()}
                disabled={busy || editLoading || loading || cart.length === 0}
              >
                {busy ? 'Сохраняем…' : 'Сохранить изменения'}
              </Button>
              <Button
                className="btn-block pos-preorder"
                variant="outline"
                icon="chevron-left"
                onClick={() => navigate({ name: 'saleCard', id: editId ?? '' })}
                disabled={busy}
              >
                Отмена
              </Button>
            </>
          ) : (
            <>
              <Button
                className="btn-block pos-submit"
                icon="check"
                onClick={() => void submit()}
                disabled={busy || loading || cart.length === 0}
              >
                {busy ? 'Создаём заказ…' : 'Создать заказ'}
              </Button>
              <Button
                className="btn-block pos-preorder"
                variant="outline"
                icon="clock"
                onClick={() => void submit(true)}
                disabled={busy || loading || cart.length === 0}
              >
                {busy ? 'Создаём…' : 'Создать предзаказ'}
              </Button>
            </>
          )}
          <div className="pos-hotkeys pos-hotkeys-center">
            <kbd>Ctrl</kbd>+<kbd>Enter</kbd> или <kbd>F9</kbd>
          </div>
          <div className="pos-next">
            {editing
              ? 'Сохранение не списывает склад: состав заказа обновит его резерв. Принятые оплаты не меняются; если итог вырастет, разницу можно будет доплатить в карточке заказа.'
              : '«Создать заказ» откроет оплату; товары сразу резервируются, а списываются только при проведении — даже если свободный остаток отрицательный. «Создать предзаказ» откладывает заказ сразу: склад не списывается, предоплату можно принять. Уже созданный заказ можно перевести в предзаказ из его карточки.'}
          </div>
        </Card>

        <Card className="pos-card">
          <Field label="Комментарий" hint="Необязательно: попадёт в чек">
            <Textarea
              rows={2}
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              placeholder="Например: доставка или договорённость с клиентом"
            />
          </Field>
        </Card>

        <a className="section-link" href="#/preorders">
          Предзаказы
          <Icon name="chevron-right" size={16} />
        </a>
        {can('salesView') && (
          <a className="section-link" href="#/sales">
            Журнал продаж
            <Icon name="chevron-right" size={16} />
          </a>
        )}
      </aside>
    </div>
  )
}

