// Общие типы клиента и сервера.
//
// Версия для ритейла выросла из SelfCRM: там база лежала в localStorage одного
// устройства, здесь данные живут в SQLite на сервере, а браузер — только экран.
// Поэтому всё, что видит клиент, описано здесь и приходит из API.

export type Role = 'admin' | 'user'

// Доступ к торговым точкам: либо «все», либо перечисление идентификаторов.
// Список — часть прав пользователя, а не отдельная таблица: так права
// сохраняются и проверяются одним объектом.
export type PointScope = 'all' | string[]

export interface UserPermissions {
  // Какие торговые точки видит пользователь.
  points: PointScope
  // Может ли переключаться между доступными точками. Если нет — работает
  // в первой доступной точке, переключатель в интерфейсе скрыт.
  canSwitchPoints: boolean
  // Справочник товаров: просмотр и изменение.
  catalogView: boolean
  catalogManage: boolean
  // Склад: просмотр остатков и операции.
  stockView: boolean
  stockReceive: boolean
  stockWriteOff: boolean
  stockAdjust: boolean
  transferCreate: boolean
  // Документы (накладные): просмотр списка и печать.
  documentsView: boolean
  documentsPrint: boolean
  // Продажи на точке: журнал продаж и оформление новой продажи.
  salesView: boolean
  salesCreate: boolean
  // Клиенты магазина: справочник карточек и их изменение.
  customersView: boolean
  customersManage: boolean
  // Сводка по точке на главном экране.
  reportsView: boolean
  // Создание и изменение торговых точек (склады создаются вместе с точкой).
  pointsManage: boolean
  // Фискальные регистраторы (ККТ): подключение устройств и повтор чеков.
  // Продавцу это право не нужно: чек создаётся автоматически при проведении.
  fiscalManage: boolean
  // Журнал действий: кто и что изменил в системе.
  auditView: boolean
}

// Ключи прав, которые проверяются одной функцией hasPermission.
export type PermissionKey =
  | 'canSwitchPoints'
  | 'catalogView'
  | 'catalogManage'
  | 'stockView'
  | 'stockReceive'
  | 'stockWriteOff'
  | 'stockAdjust'
  | 'transferCreate'
  | 'documentsView'
  | 'documentsPrint'
  | 'salesView'
  | 'salesCreate'
  | 'customersView'
  | 'customersManage'
  | 'reportsView'
  | 'pointsManage'
  | 'fiscalManage'
  | 'auditView'

export interface PublicUser {
  id: string
  login: string
  name: string
  role: Role
  permissions: UserPermissions
  active: boolean
  createdAt: string
}

export interface Point {
  id: string
  name: string
  code: string
  address: string
  phone: string
  // Юридическое лицо точки: печатается в чеках и документах этой точки.
  // Пустые реквизиты означают «использовать общие из настроек» — так старые
  // точки и новая установка работают без обязательного заполнения.
  company: CompanyInfo
  // Точка в архиве: пропадает из переключателя, но её документы и остатки
  // остаются — история не переписывается.
  active: boolean
  warehouseId: string
  createdAt: string
}

export type ProductKind = 'product' | 'service'

export interface Product {
  id: string
  name: string
  sku: string
  // Штрихкод для сканера на кассе. Необязателен: у услуг и старых товаров
  // поле пустое, поиск по названию и артикулу продолжает работать.
  barcode: string
  unit: string
  price: number
  cost: number
  minStock: number
  kind: ProductKind
  archived: boolean
  createdAt: string
  // Остатки на складе текущей точки. Приходят только в ответах, где точка
  // известна. stock — физический остаток, reserved — сколько держат
  // неоплаченные заказы и предзаказы, available — свободно к продаже.
  stock?: number
  reserved?: number
  available?: number
}

// Продажа тоже движение товара, поэтому у неё есть документ-списание.
// В общем журнале «Документы» чеки показываются отдельной категорией:
// у документа продажи есть saleId, по которому открывается сам чек.
export type DocumentType =
  | 'receipt'
  | 'writeoff'
  | 'transfer'
  | 'adjustment'
  | 'sale'
  // Возврат по оплаченному заказу: товар возвращается на склад, деньги —
  // только если продавец выбрал возврат средств.
  | 'return'
  // Отчёт по закрытой кассовой смене. Это не складской документ, но он
  // хранится в общем журнале «Документы», чтобы отчёт нельзя было потерять.
  | 'shift'

// Перемещение — единственный документ с подтверждением:
// draft — создан и ждёт отправки, in_transit — товар в пути, done — принят
// получателем (остатки изменены), cancelled — отменён до приёмки.
export type TransferStatus = 'draft' | 'in_transit' | 'done' | 'cancelled'

export interface StockDocumentItem {
  productId: string
  name: string
  unit: string
  // Количество по документу. Для корректировки это фактический остаток после операции.
  qty: number
  price: number
  cost: number
  // Изменение остатка на складе-источнике: «+» приход, «−» расход.
  delta: number
  // Остаток до и после операции — по ним печатается акт корректировки.
  stockBefore: number
  stockAfter: number
}

export interface StockDocument {
  id: string
  number: string
  seq: number
  type: DocumentType
  // Для документа продажи — идентификатор заказа. По нему из журнала
  // «Документы» открывается настоящий чек, а не только печатная форма.
  saleId: string | null
  // Для отчёта смены — идентификатор кассовой смены.
  shiftId: string | null
  date: string
  comment: string
  // Точка-источник: для прихода, списания, корректировки — та, где движение,
  // для перемещения — откуда уехал товар.
  fromPointId: string | null
  fromPointName: string
  // Точка-получатель: заполнена только у перемещения.
  toPointId: string | null
  toPointName: string
  authorName: string
  authorId: string
  total: number
  itemsCount: number
  createdAt: string
  // Статус перемещения. У остальных документов всегда 'done': они
  // проводятся сразу и не требуют подтверждения.
  transferStatus: TransferStatus
  // Отметки двухшагового перемещения: кто и когда отправил товар и кто
  // подтвердил приём. По ним строится история в разделе «Перемещения».
  shippedAt: string | null
  confirmedAt: string | null
  confirmedByName: string
  cancelledAt: string | null
}

export interface StockDocumentDetail extends StockDocument {
  items: StockDocumentItem[]
}

export interface StockRow {
  productId: string
  name: string
  sku: string
  barcode: string
  unit: string
  price: number
  cost: number
  minStock: number
  kind: ProductKind
  // qty — физический остаток, reserved — резерв неоплаченных заказов и
  // предзаказов, available — свободный остаток к продаже (qty - reserved).
  qty: number
  reserved: number
  available: number
  // Сколько товара уже едет в другом перемещении: физический остаток ещё не
  // списан, но продавать его нельзя — иначе один товар уедет дважды.
  inTransit: number
}

export interface StockMovement {
  id: string
  documentId: string
  documentNumber: string
  documentType: DocumentType
  // Заказ, к которому относится движение. Заполнен у продажи и возврата:
  // из истории склада можно сразу открыть карточку заказа.
  saleId: string | null
  date: string
  delta: number
  qtyAfter: number
  note: string
  authorName: string
}

// ----- продажи -----

// Клиент магазина. Карточка заводится прямо на кассе: достаточно имени или
// телефона. Телефон хранится как ввёл продавец, а поиск идёт по цифрам.
// В архив клиент уходит целиком: заказы и суммы остаются в истории.
export interface Customer {
  id: string
  name: string
  phone: string
  email: string
  address: string
  note: string
  archived: boolean
  archivedAt: string | null
  createdAt: string
}

// Заказ проходит путь: создан → приняты платежи (можно частями) →
// проведён (товар списан) → чек. Предзаказ создаётся при оформлении или
// переводом уже созданного непроведённого заказа из его карточки.
// Нехватка свободного товара не мешает продаже: склад может уйти в минус.
// Неоплаченные заказы и предзаказы держат резерв и уменьшают свободный остаток,
// но физически двигают склад только проведённые заказы; возврат создаёт
// отдельный документ и возвращает товар на склад.
export type SaleStatus = 'new' | 'preorder' | 'paid' | 'cancelled'

// Страница списка с сервера. total считается по всему фильтру, а не по
// загруженной странице: по нему журнал показывает «Показано 1–20 из 48».
export interface PageResult<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
  pageCount: number
}

// Итоги по всему фильтру продаж и предзаказов. Раньше клиент считал их по
// загруженным 200 строкам; теперь сервер агрегирует весь срез.
export interface SaleListSummary {
  total: number
  paidCount: number
  paidTotal: number
  returnedTotal: number
  unpaidCount: number
  dueTotal: number
  prepaidTotal: number
}

export type PaymentMethod = 'cash' | 'card'

// Платёж по заказу. Предоплата — это платёж, принятый до выдачи заказа:
// при проведении он вычитается из суммы к оплате.
export type PaymentKind = 'payment' | 'prepayment'

export interface SalePayment {
  id: string
  method: PaymentMethod
  kind: PaymentKind
  amount: number
  // Смена, в которую приняты деньги. Нужна кассовому отчёту.
  shiftId: string | null
  authorName: string
  createdAt: string
}

// Возврат по заказу. refundMethod = none — товар приняли обратно без
// возврата денег (например, обмен); cash/card — деньги вернули клиенту.
export type ReturnRefundMethod = 'none' | 'cash' | 'card'

export interface SaleReturnItem {
  productId: string
  name: string
  unit: string
  qty: number
  price: number
  sum: number
}

export interface SaleReturn {
  id: string
  saleId: string
  documentId: string
  number: string
  date: string
  returnedTotal: number
  refundMethod: ReturnRefundMethod
  refundTotal: number
  authorName: string
  createdAt: string
  items: SaleReturnItem[]
}

export interface Sale {
  id: string
  // Документ-списание, по которому ушёл товар. Он же — номер продажи.
  documentId: string
  number: string
  date: string
  // Клиент необязателен: быстрая продажа «без данных» хранится без карточки.
  customerId: string | null
  customerName: string
  customerPhone: string
  // Сумма позиций до скидки и итог к оплате после неё.
  subtotal: number
  discountPercent: number
  // Скидка фиксированной суммой. Процент и сумма взаимоисключающие.
  discountAmount: number
  discountTotal: number
  promoCode: string
  total: number
  // Сколько уже принято и сколько из этого — предоплаты.
  paidTotal: number
  paidCash: number
  paidCard: number
  prepaidTotal: number
  due: number
  // Возвраты: стоимость возвращённых товаров и сколько денег вернули клиенту.
  // netTotal — сумма продажи без возвращённых позиций; именно она попадает
  // в выручку, а сами возвраты видны отдельной строкой.
  returnedTotal: number
  refundedTotal: number
  refundedCash: number
  refundedCard: number
  netTotal: number
  fullyReturned: boolean
  status: SaleStatus
  paidAt: string | null
  // Себестоимость и прибыль считаются по снимку цен на момент продажи.
  costTotal: number
  itemsCount: number
  authorName: string
  pointId: string | null
  pointName: string
  comment: string
  createdAt: string
}

// Предупреждение о нехватке товара к моменту выдачи. Продажа при этом
// разрешена: после проведения остаток станет отрицательным.
export interface SaleShortage {
  productId: string
  name: string
  need: number
  // available — свободный остаток без собственного резерва заказа.
  available: number
  // reserved — сколько держат другие неоплаченные заказы и предзаказы.
  reserved: number
  unit: string
}

export interface PromoCode {
  id: string
  code: string
  percent: number
  active: boolean
  createdAt: string
}

export interface SaleItem {
  productId: string
  name: string
  unit: string
  qty: number
  // Цена продажи: продавец может изменить её в момент оформления.
  price: number
  cost: number
  sum: number
  // Сколько уже вернули и сколько ещё можно вернуть по этой позиции.
  returnedQty: number
  returnableQty: number
}

export interface SaleDetail extends Sale {
  items: SaleItem[]
  payments: SalePayment[]
  returns: SaleReturn[]
  // Пустой массив — товара хватает. Заполнен, только пока заказ не оплачен.
  // Это информационное предупреждение: проведение не блокируется.
  shortages: SaleShortage[]
  // Фискальные чеки по заказу. Обычно один, но история хранит повторы и
  // ошибки: по ней видно, зарегистрирован ли расчёт в ККТ.
  fiscal: FiscalReceipt[]
}

// Карточка клиента для экрана «Клиенты»: контакты плюс история его заказов.
// Продажи приходят только по доступным пользователю точкам — сервер сам
// отбирает их по правам, клиент не получает чужие чеки.
export interface CustomerDetail extends Customer {
  sales: Sale[]
  ordersCount: number
  paidTotal: number
  lastOrderAt: string | null
}

// Покупка одного товара в конкретном заказе. Нужна, чтобы из сводки
// «Купленные товары» можно было открыть заказ по дате.
export interface CustomerPurchaseOrder {
  saleId: string
  saleNumber: string
  date: string
  qty: number
}

// Сводка покупок клиента по оплаченным заказам. Количество указано с учётом
// возвратов: клиент видит, сколько товара у него фактически осталось.
export interface CustomerPurchase {
  productId: string
  name: string
  unit: string
  qty: number
  orders: CustomerPurchaseOrder[]
}

// ----- касса и кассовые смены -----

export type CashShiftStatus = 'open' | 'closed'
export type CashOperationType = 'in' | 'out'
// manual — внесение/расход продавца; opening — корректировка остатка
// при открытии смены, если фактические деньги разошлись с переносом.
export type CashOperationKind = 'manual' | 'opening'

export interface CashOperation {
  id: string
  type: CashOperationType
  kind: CashOperationKind
  amount: number
  comment: string
  authorName: string
  createdAt: string
}

export interface CashShiftSummary {
  salesCount: number
  returnsCount: number
  // Выручка по платежам, принятым в смену. Предоплаты тоже считаются
  // поступлением денег, а возвраты вычитаются из денежного итога.
  grossSales: number
  cashSales: number
  cardSales: number
  returnsTotal: number
  cashRefunds: number
  cardRefunds: number
  cashIn: number
  cashOut: number
  openingCash: number
  expectedCash: number
  expectedCard: number
  netSales: number
}

export interface CashShift extends CashShiftSummary {
  id: string
  pointId: string
  pointName: string
  status: CashShiftStatus
  openedByName: string
  openedAt: string
  closedByName: string
  closedAt: string | null
  // openingCash — перенос с прошлой смены, actual — сколько реально
  // посчитали при открытии, difference — расхождение.
  openingActualCash: number
  openingDifference: number
  previousShiftId: string | null
  actualCash: number | null
  actualCard: number | null
  discrepancyCash: number | null
  discrepancyCard: number | null
  closeMode: 'normal' | 'discrepancy'
  reportDocumentId: string | null
  note: string
  operations: CashOperation[]
}

export interface CashShiftState {
  // Смена, открытая на выбранной точке (любым сотрудником).
  shift: CashShift | null
  // Открытая смена текущего пользователя. Она может быть на другой точке:
  // тогда просмотр разрешён, но кассовые и складские операции блокируются.
  userShift: CashShift | null
  lastClosed: CashShift | null
  carryCash: number
  expired: boolean
  history: CashShift[]
}

export interface CashShiftClosePreview {
  shift: CashShift
  actualCash: number
  actualCard: number
  discrepancyCash: number
  discrepancyCard: number
  hasDiscrepancy: boolean
}


// ----- фискализация (ККТ) -----

// Провайдер печати. emulator работает без железа и проверяет весь сценарий
// «продажа → чек → реквизиты»; cloud — облачный API провайдера; agent —
// локальный агент АТОЛ с драйвером ДТО; browser — веб-сервер АТОЛ (ДТО 10),
// который вызывается прямо из браузера кассира по адресу 127.0.0.1:16732.
export type FiscalDeviceKind = 'emulator' | 'cloud' | 'agent' | 'browser'

// Фискальные настройки чека. Хранятся в settings устройства и не содержат
// секретов: адрес локального веб-сервера и ставки, которые нужно передать
// в ККТ. Без них чек не собрать: АТОЛ требует СНО, НДС и признак предмета
// расчёта.
export type FiscalTaxationType = 'osn' | 'usnIncome' | 'usnIncomeOutcome' | 'esn' | 'patent'
export type FiscalVatType =
  | 'none'
  | 'vat0'
  | 'vat5'
  | 'vat7'
  | 'vat10'
  | 'vat20'
  | 'vat105'
  | 'vat107'
  | 'vat110'
  | 'vat120'
export type FiscalPaymentObject = 'commodity' | 'service' | 'work'
export type FiscalPaymentMethod =
  | 'fullPayment'
  | 'prepayment'
  | 'advance'
  | 'fullSettlement'
  | 'partialSettlement'
  | 'credit'
  | 'creditPayment'

export interface FiscalPrintSettings {
  // Базовый адрес веб-сервера ДТО 10 без /api/v2: порт по умолчанию — 16732.
  // Клиент сам определяет версию API — старый WEB-сервер или сервер с /api/v2.
  url: string
  // Идентификатор устройства в веб-сервере. Пустая строка — устройство по
  // умолчанию (в API поле deviceID не передаётся).
  deviceId: string
  // ФИО кассира для чека. Пустая строка — берётся автор продажи.
  cashier: string
  taxationType: FiscalTaxationType
  vatType: FiscalVatType
  paymentObject: FiscalPaymentObject
  paymentMethod: FiscalPaymentMethod
  // Сколько ждать ответа ККТ на печать одного чека.
  timeoutMs: number
}

// Позиция чека. Снимок на момент расчёта: повторная печать не зависит от
// текущих цен товара.
export interface FiscalLine {
  name: string
  unit: string
  qty: number
  price: number
  sum: number
}

export interface FiscalPaymentLine {
  method: PaymentMethod
  amount: number
}

// Итоги смены для Z-отчёта. ККТ обязана закрывать смену раз в 24 часа, поэтому
// отчёт печатается сразу после закрытия кассовой смены в CRM.
export interface FiscalZReportTotals {
  shiftId: string
  openedAt: string
  closedAt: string
  salesTotal: number
  returnsTotal: number
  cashTotal: number
  cardTotal: number
  cashRefunds: number
  cardRefunds: number
  expectedCash: number
  actualCash: number | null
  discrepancyCash: number | null
}

// Операция, которая печатается на ККТ. Нужна, чтобы копия чека возврата
// печаталась как возврат, а не как продажа.
export type FiscalOperation = 'sale' | 'refund' | 'z_report' | 'test'

// Снимок чека на момент проведения. Хранится в JSON: повторная печать
// отправит ровно те позиции и суммы, что были в продаже, даже если товар
// или цены потом изменились.
export interface FiscalReceiptPayload {
  saleNumber: string
  saleDate: string
  pointName: string
  company: CompanyInfo
  cashier: string
  customer: string
  items: FiscalLine[]
  payments: FiscalPaymentLine[]
  total: number
  operation: FiscalOperation
  // Заполняется только для Z-отчёта: провайдер печатает итоги смены.
  zReport?: FiscalZReportTotals
}

// Устройство, привязанное к торговой точке. Одна точка может иметь несколько
// ККТ; чек печатается на первой активной. Реквизиты ФН хранятся, чтобы
// предупредить о замене заранее — сам ФН опрашивает провайдер.
export interface FiscalDevice {
  id: string
  pointId: string
  pointName: string
  kind: FiscalDeviceKind
  name: string
  model: string
  serial: string
  fnNumber: string
  // Дата окончания срока ФН в формате YYYY-MM-DD. Пустая строка — не задана.
  fnEndDate: string
  active: boolean
  createdAt: string
  // Несекретные настройки печати: адрес веб-сервера АТОЛ и реквизиты чека.
  // Секреты облачных провайдеров сюда не попадают.
  printSettings: FiscalPrintSettings
  // Статистика для экрана «Оборудование».
  receiptsCount: number
  failedCount: number
  lastPrintedAt: string | null
}

// Данные для печати чека в браузере. Сервер отдаёт снимок чека и настройки
// устройства: клиент собирает задание АТОЛ и после ответа ККТ возвращает
// реквизиты. Статус чека меняет только сервер — браузер не может «выдумать»
// регистрацию.
export interface FiscalReceiptPrintData {
  receipt: FiscalReceipt
  device: FiscalDevice
  payload: FiscalReceiptPayload
}

// Тип фискального документа. copy — повторная печать («чек-копия»), она не
// создаёт новый расчёт, но нужна покупателю при утере бумажного чека.
export type FiscalReceiptType = 'sale' | 'refund' | 'test' | 'z_report' | 'copy'
// skipped — чек сознательно не напечатан (например, ККТ недоступна): продажа
// остаётся проведённой, а документ виден в журнале как «без чека».
export type FiscalReceiptStatus = 'queued' | 'printed' | 'failed' | 'skipped'

// Фискальный чек — не бумажная копия, а запись о регистрации расчёта.
// Очередь не даёт потерять чек при недоступности провайдера: продажа
// проводится, чек остаётся в статусе queued/failed и повторяется вручную.
export interface FiscalReceipt {
  id: string
  saleId: string | null
  returnId: string | null
  // Кассовая смена, к которой относится документ (для Z-отчёта — обязательна).
  shiftId: string | null
  deviceId: string
  deviceName: string
  deviceKind: FiscalDeviceKind
  type: FiscalReceiptType
  status: FiscalReceiptStatus
  total: number
  // Номер фискального документа, фискальный признак и номер смены ККТ.
  fdNumber: string
  fiscalSign: string
  shiftNumber: string
  printedAt: string | null
  error: string
  attempts: number
  createdAt: string
  updatedAt: string
}

// Предупреждение по оборудованию для экрана «Оборудование». Собирается на
// сервере: клиент не должен сам решать, истёк ли ФН и «зависла» ли очередь.
export type FiscalAlertCode =
  | 'device_off'
  | 'failed_receipts'
  | 'queue_stuck'
  | 'fn_expiring'
  | 'fn_expired'

export interface FiscalAlert {
  code: FiscalAlertCode
  severity: 'warning' | 'error'
  pointId: string
  pointName: string
  deviceId: string
  deviceName: string
  title: string
  message: string
  // Чек, к которому относится предупреждение (для перехода в журнал).
  receiptId: string | null
}

export interface CompanyInfo {
  name: string
  inn: string
  kpp: string
  ogrn: string
  address: string
  phone: string
  email: string
}

export function emptyCompany(): CompanyInfo {
  return { name: '', inn: '', kpp: '', ogrn: '', address: '', phone: '', email: '' }
}

// Настройки CRM, не привязанные к точке. Пока здесь один режим — фискализация.
// Выключенная фискализация превращает CRM в учётную систему: продажи, склад,
// касса и отчёты работают как обычно, но чеки не создаются и не печатаются,
// а оборудование остаётся доступным для настройки и чтения паспорта ККТ.
export interface AppSettings {
  fiscalEnabled: boolean
}

// По умолчанию фискализация выключена: новая установка не начнёт печатать
// чеки, пока администратор не настроил ККТ и не включил режим осознанно.
export function defaultAppSettings(): AppSettings {
  return { fiscalEnabled: false }
}

// Ответ API: всё, что нужно браузеру после входа.
export interface Bootstrap {
  initialized: boolean
  user: PublicUser | null
  // Точки, доступные пользователю (у администратора — все действующие).
  points: Point[]
  currentPointId: string | null
  // Точка, на которой у пользователя открыта кассовая смена. Клиент
  // открывает рабочий экран именно на ней, чтобы точка в углу не расходилась
  // со сменой после входа или обновления страницы.
  openShiftPointId: string | null
  company: CompanyInfo
  // Режим работы CRM: с фискализацией или без. Клиент скрывает печать чеков,
  // когда режим выключен, чтобы кассир не искал недоступные кнопки.
  settings: AppSettings
  // Пока администратора нет, сервер может требовать код первичной установки.
  // В обычном bootstrap после входа поле отсутствует.
  setupTokenRequired?: boolean
}

export interface PointStats {
  products: number
  totalQty: number
  stockValueCost: number
  stockValuePrice: number
  lowStock: number
  documentsThisMonth: number
  // Выручка и число продаж за сегодня — главные цифры смены.
  salesToday: number
  salesTodayTotal: number
}

// ----- журнал кассы -----

// Вид движения денег в журнале. Продажа и предоплата — приход по заказу,
// возврат — расход по заказу, внесение и расход — ручные операции кассира,
// opening — корректировка остатка при открытии смены.
export type CashJournalKind =
  | 'sale'
  | 'prepayment'
  | 'refund'
  | 'cash_in'
  | 'cash_out'
  | 'opening'

export interface CashJournalEntry {
  // id первичной записи: платежа, возврата или кассовой операции.
  id: string
  kind: CashJournalKind
  // Направление движения: in — деньги пришли, out — ушли.
  direction: 'in' | 'out'
  // cash — наличные, card — терминал, none — движение без денег (обмен).
  method: 'cash' | 'card' | 'none'
  // Сумма всегда положительная: направление задаёт direction.
  amount: number
  comment: string
  // Продажа и возврат связаны с заказом: из журнала открывается карточка.
  saleId: string | null
  saleNumber: string
  documentId: string | null
  documentNumber: string
  shiftId: string
  pointId: string
  pointName: string
  authorName: string
  createdAt: string
}

// Итоги журнала считаются по всему набору фильтров, а не по странице:
// так продавец видит настоящий остаток денег за период.
export interface CashJournalSummary {
  count: number
  cashIn: number
  cardIn: number
  cashOut: number
  cardOut: number
  net: number
}

export interface CashJournal {
  entries: CashJournalEntry[]
  summary: CashJournalSummary
  total: number
}

// ----- отчёт за период -----

export interface PeriodReportTotals {
  // Проведённые продажи и их деньги.
  salesCount: number
  revenue: number
  cashRevenue: number
  cardRevenue: number
  // Возвраты: сколько денег вернули покупателям.
  returnsCount: number
  returnsTotal: number
  cashRefunds: number
  cardRefunds: number
  // Скидки, себестоимость проданного и прибыль (выручка − возвраты − себестоимость).
  discountTotal: number
  costTotal: number
  profit: number
  averageCheck: number
  // Ручные операции с кассой: внесения и расходы.
  cashIn: number
  cashOut: number
  // Смены точки за период и расхождения при закрытии.
  shiftsCount: number
  discrepancyCash: number
  discrepancyCard: number
}

export interface PeriodReportDay {
  // Локальная дата сервера в формате YYYY-MM-DD.
  date: string
  salesCount: number
  revenue: number
  cashRevenue: number
  cardRevenue: number
  returnsTotal: number
  discountTotal: number
  profit: number
  cashIn: number
  cashOut: number
}

export interface PeriodReportPoint {
  pointId: string
  pointName: string
  salesCount: number
  revenue: number
  returnsTotal: number
  profit: number
  cashIn: number
  cashOut: number
}

export interface PeriodReportProduct {
  productId: string
  name: string
  unit: string
  qty: number
  revenue: number
  cost: number
  profit: number
}

export interface PeriodReport {
  // Границы периода включительно, локальные даты YYYY-MM-DD.
  from: string
  to: string
  pointNames: string[]
  totals: PeriodReportTotals
  days: PeriodReportDay[]
  points: PeriodReportPoint[]
  products: PeriodReportProduct[]
}

// ----- импорт данных -----

export type ImportType = 'products' | 'customers' | 'stock'
export type ImportStatus = 'preview' | 'applied' | 'failed'

export interface ImportJob {
  id: string
  type: ImportType
  filename: string
  status: ImportStatus
  total: number
  valid: number
  errors: number
  createdBy: string
  createdAt: string
  appliedAt: string | null
  summary: string
}

export interface ImportRow {
  rowNumber: number
  data: Record<string, string>
  error: string
}

export interface ImportJobDetail extends ImportJob {
  rows: ImportRow[]
}

// ----- обновления -----

export type UpdateAction = 'check' | 'update'

// Состояния, которые пишет host-updater. Приложение только показывает их:
// установка идёт вне контейнера, потому что приложению нельзя давать Docker.
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'preflight'
  | 'backing_up'
  | 'stopping'
  | 'migrating'
  | 'starting'
  | 'done'
  | 'failed'
  | 'rolled_back'

export interface UpdateAvailable {
  version: string
  publishedAt: string
  minVersion: string
  notes: string
  releaseUrl: string
}

export interface UpdateRequestInfo {
  action: UpdateAction
  version: string
  requestedBy: string
  requestedAt: string
}

export interface UpdateStatus {
  enabled: boolean
  currentVersion: string
  schemaVersion: number
  phase: UpdatePhase
  available: UpdateAvailable | null
  targetVersion: string | null
  message: string
  progress: number | null
  checkedAt: string | null
  startedAt: string | null
  finishedAt: string | null
  error: string
  lastRequest: UpdateRequestInfo | null
}

export interface VersionInfo {
  version: string
  schemaVersion: number
  updateEnabled: boolean
}

export interface UpdateHistoryItem {
  id: string
  action: UpdateAction
  version: string
  result: string
  message: string
  userName: string
  createdAt: string
}
