import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SCHEMA_VERSION } from '../shared/version.js'

// Хранилище — SQLite из стандартной библиотеки Node (node:sqlite).
// Нативных зависимостей нет: образ собирается на любой машине без компилятора,
// а файл базы лежит в томе Docker и переносится копированием.
export type Database = DatabaseSync

export { SCHEMA_VERSION }

// Поиск по русским именам нельзя отдать SQLite LIKE: встроенный lower()
// меняет регистр только у латиницы. Небольшая функция сравнивает строки в JS:
// так «анна» находит «Анна» и одновременно ищет телефон по цифрам, даже если
// он записан с пробелами и скобками. Индексы тут не работают, но для журналов
// магазина это дешевле, чем хранить и синхронизировать отдельные копии строк.
function textMatches(value: unknown, needle: unknown): number {
  const text = String(value ?? '').toLowerCase()
  const query = String(needle ?? '').trim().toLowerCase()
  if (!query) return 1
  if (text.includes(query)) return 1
  const digits = query.replace(/\D/g, '')
  return digits.length >= 3 && text.replace(/\D/g, '').includes(digits) ? 1 : 0
}

export function openDatabase(file: string): DatabaseSync {
  const path = file === ':memory:' ? file : resolve(file)
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  // WAL — база переживает аварийное завершение контейнера и не блокирует чтение.
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  // В базе нет представлений/триггеров, которым нужны функции из схемы.
  // OFF не даёт вредоносной схеме (например, из восстановленного файла)
  // вызывать небезопасные функции SQLite.
  db.exec('PRAGMA trusted_schema = OFF')
  // Удалённые строки не остаются в свободных страницах файла базы.
  db.exec('PRAGMA secure_delete = ON')
  // Сортировки и временные таблицы не пишут чувствительные данные на диск.
  db.exec('PRAGMA temp_store = MEMORY')
  db.function('text_matches', { deterministic: true }, textMatches)
  migrate(db)
  return db
}

export interface DatabaseHandle {
  readonly db: DatabaseSync
  // Подменяет активное соединение. Все, кто держит handle.db (API, кассовые
  // операции, планировщик копий), продолжают работать с новым файлом без
  // перезапуска процесса и без пересоздания роутера.
  swap(next: DatabaseSync): DatabaseSync
}

// Прокси остаётся одной и той же ссылкой на время жизни процесса. Методы
// всегда вызываются у текущего соединения, поэтому после восстановления базы
// не нужно обходить все модули и заменять у них объект db.
export function openDatabaseHandle(file: string): DatabaseHandle {
  let active = openDatabase(file)
  const db = new Proxy({} as DatabaseSync, {
    get(_target, property) {
      const value = Reflect.get(active, property)
      return typeof value === 'function' ? value.bind(active) : value
    },
    set(_target, property, value) {
      return Reflect.set(active, property, value)
    },
  })

  return {
    db,
    swap(next) {
      const previous = active
      active = next
      return previous
    },
  }
}

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      login TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      permissions TEXT NOT NULL DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS points (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      code TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      -- Реквизиты юрлица точки в JSON: название, ИНН, КПП, ОГРН, адрес,
      -- телефон и почта. Пустая строка — используются общие реквизиты.
      company TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS warehouses (
      id TEXT PRIMARY KEY,
      point_id TEXT NOT NULL UNIQUE REFERENCES points(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sku TEXT NOT NULL DEFAULT '',
      unit TEXT NOT NULL DEFAULT 'шт',
      price REAL NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0,
      min_stock INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'product',
      archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stock (
      warehouse_id TEXT NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      qty INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (warehouse_id, product_id)
    );

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      number TEXT NOT NULL UNIQUE,
      date TEXT NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      from_warehouse_id TEXT REFERENCES warehouses(id),
      to_warehouse_id TEXT REFERENCES warehouses(id),
      total REAL NOT NULL DEFAULT 0,
      items_count INTEGER NOT NULL DEFAULT 0,
      author_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL,
      UNIQUE (type, seq)
    );
    CREATE INDEX IF NOT EXISTS documents_date ON documents(date DESC);
    CREATE INDEX IF NOT EXISTS documents_from ON documents(from_warehouse_id);
    CREATE INDEX IF NOT EXISTS documents_to ON documents(to_warehouse_id);

    CREATE TABLE IF NOT EXISTS document_items (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      product_id TEXT REFERENCES products(id),
      name TEXT NOT NULL,
      unit TEXT NOT NULL DEFAULT 'шт',
      qty INTEGER NOT NULL,
      price REAL NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0,
      delta INTEGER NOT NULL DEFAULT 0,
      stock_before INTEGER NOT NULL DEFAULT 0,
      stock_after INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS document_items_doc ON document_items(document_id);
    CREATE INDEX IF NOT EXISTS document_items_product ON document_items(product_id);

    CREATE TABLE IF NOT EXISTS stock_moves (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      delta INTEGER NOT NULL,
      qty_after INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS stock_moves_product ON stock_moves(product_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS stock_moves_warehouse ON stock_moves(warehouse_id, created_at DESC);

    -- Клиенты кассы. Карточка необязательна: продажа «без данных» хранится
    -- без неё, поэтому customer_id в продаже может быть NULL. В архив клиент
    -- уходит целиком: заказы, суммы и история остаются.
    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS customers_phone ON customers(phone);
    CREATE INDEX IF NOT EXISTS customers_name ON customers(name);

    -- Заказ — это документ-списание плюс данные покупателя и суммы.
    -- Документ хранит позиции и движения склада, заказ — чек, скидку и оплаты.
    -- Остатки двигаются только в момент оплаты/выдачи, поэтому неоплаченный
    -- заказ и предзаказ склад физически не трогают, но держат вычисляемый
    -- резерв в остатках. Проведённая продажа может увести остаток в минус.
    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL UNIQUE REFERENCES documents(id) ON DELETE CASCADE,
      customer_id TEXT REFERENCES customers(id),
      customer_name TEXT NOT NULL DEFAULT '',
      customer_phone TEXT NOT NULL DEFAULT '',
      subtotal REAL NOT NULL DEFAULT 0,
      discount_percent INTEGER NOT NULL DEFAULT 0,
      discount_amount REAL NOT NULL DEFAULT 0,
      discount_total REAL NOT NULL DEFAULT 0,
      promo_code TEXT NOT NULL DEFAULT '',
      total REAL NOT NULL DEFAULT 0,
      paid_total REAL NOT NULL DEFAULT 0,
      paid_cash REAL NOT NULL DEFAULT 0,
      paid_card REAL NOT NULL DEFAULT 0,
      prepaid_total REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'new',
      paid_at TEXT,
      cost_total REAL NOT NULL DEFAULT 0,
      comment TEXT NOT NULL DEFAULT '',
      author_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sales_customer ON sales(customer_id);
    CREATE INDEX IF NOT EXISTS sales_created ON sales(created_at DESC);

    -- Платежи по заказу: нал или безнал. Несколько строк на заказ — обычное
    -- дело, если покупатель платит часть наличными, часть картой.
    CREATE TABLE IF NOT EXISTS sale_payments (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
      method TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'payment',
      amount REAL NOT NULL DEFAULT 0,
      shift_id TEXT,
      author_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sale_payments_sale ON sale_payments(sale_id, created_at);

    -- Промокоды создаются администратором и дают скидку 1–10%.
    CREATE TABLE IF NOT EXISTS promo_codes (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      percent INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS promo_codes_active ON promo_codes(active, code);

    -- Кассовая смена. Пока смена открыта, все платежи и возвраты точки
    -- привязываются к ней. На закрытии сохраняются фактические суммы,
    -- расхождения и документ-отчёт.
    CREATE TABLE IF NOT EXISTS cash_shifts (
      id TEXT PRIMARY KEY,
      point_id TEXT NOT NULL REFERENCES points(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'open',
      opened_by TEXT REFERENCES users(id),
      opened_at TEXT NOT NULL,
      opening_cash REAL NOT NULL DEFAULT 0,
      opening_actual_cash REAL NOT NULL DEFAULT 0,
      opening_difference REAL NOT NULL DEFAULT 0,
      previous_shift_id TEXT,
      closed_by TEXT REFERENCES users(id),
      closed_at TEXT,
      total_sales REAL NOT NULL DEFAULT 0,
      cash_sales REAL NOT NULL DEFAULT 0,
      card_sales REAL NOT NULL DEFAULT 0,
      total_returns REAL NOT NULL DEFAULT 0,
      cash_refunds REAL NOT NULL DEFAULT 0,
      card_refunds REAL NOT NULL DEFAULT 0,
      cash_in REAL NOT NULL DEFAULT 0,
      cash_out REAL NOT NULL DEFAULT 0,
      expected_cash REAL NOT NULL DEFAULT 0,
      actual_cash REAL NOT NULL DEFAULT 0,
      expected_card REAL NOT NULL DEFAULT 0,
      actual_card REAL NOT NULL DEFAULT 0,
      discrepancy_cash REAL NOT NULL DEFAULT 0,
      discrepancy_card REAL NOT NULL DEFAULT 0,
      close_mode TEXT NOT NULL DEFAULT 'normal',
      report_document_id TEXT,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS cash_shifts_point ON cash_shifts(point_id, opened_at DESC);
    CREATE INDEX IF NOT EXISTS cash_shifts_status ON cash_shifts(status, opened_at DESC);
    CREATE INDEX IF NOT EXISTS cash_shifts_user ON cash_shifts(opened_by, status, opened_at DESC);

    -- Внесения и расходы из кассы внутри смены. opening — корректировка
    -- при открытии: разница между переносом и фактически посчитанными деньгами.
    CREATE TABLE IF NOT EXISTS cash_operations (
      id TEXT PRIMARY KEY,
      shift_id TEXT NOT NULL REFERENCES cash_shifts(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'manual',
      amount REAL NOT NULL DEFAULT 0,
      comment TEXT NOT NULL DEFAULT '',
      author_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS cash_operations_shift ON cash_operations(shift_id, created_at);

    -- Возврат по заказу. Позиции и движения склада лежат в документе
    -- (documents/document_items), а здесь — связь с заказом и деньги.
    CREATE TABLE IF NOT EXISTS sale_returns (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
      document_id TEXT NOT NULL UNIQUE REFERENCES documents(id) ON DELETE CASCADE,
      shift_id TEXT,
      refund_method TEXT NOT NULL DEFAULT 'none',
      returned_total REAL NOT NULL DEFAULT 0,
      refund_total REAL NOT NULL DEFAULT 0,
      comment TEXT NOT NULL DEFAULT '',
      author_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sale_returns_sale ON sale_returns(sale_id, created_at);
    CREATE INDEX IF NOT EXISTS sale_returns_shift ON sale_returns(shift_id, created_at);

    -- Фискальный регистратор, привязанный к точке. Пока поддерживаются три
    -- вида: emulator (без железа), cloud (API провайдера) и agent (локальный
    -- агент АТОЛ). Секреты провайдера лежат в settings и наружу не отдаются.
    CREATE TABLE IF NOT EXISTS fiscal_devices (
      id TEXT PRIMARY KEY,
      point_id TEXT NOT NULL REFERENCES points(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'emulator',
      name TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      serial TEXT NOT NULL DEFAULT '',
      fn_number TEXT NOT NULL DEFAULT '',
      fn_end_date TEXT NOT NULL DEFAULT '',
      settings TEXT NOT NULL DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS fiscal_devices_point ON fiscal_devices(point_id, active);

    -- Очередь фискальных чеков. Запись создаётся в момент проведения продажи
    -- и хранит снимок данных чека: даже если товар или цены потом изменятся,
    -- повторная печать отправит ровно то, что было продано.
    CREATE TABLE IF NOT EXISTS fiscal_receipts (
      id TEXT PRIMARY KEY,
      sale_id TEXT REFERENCES sales(id) ON DELETE CASCADE,
      return_id TEXT REFERENCES sale_returns(id) ON DELETE SET NULL,
      -- Смена ККТ: у чека продажи/возврата она справочная, у Z-отчёта —
      -- ключ, по которому отчёт не дублируется при повторном закрытии.
      shift_id TEXT REFERENCES cash_shifts(id) ON DELETE SET NULL,
      device_id TEXT NOT NULL REFERENCES fiscal_devices(id) ON DELETE CASCADE,
      type TEXT NOT NULL DEFAULT 'sale',
      status TEXT NOT NULL DEFAULT 'queued',
      total REAL NOT NULL DEFAULT 0,
      payload TEXT NOT NULL DEFAULT '{}',
      fd_number TEXT NOT NULL DEFAULT '',
      fiscal_sign TEXT NOT NULL DEFAULT '',
      shift_number TEXT NOT NULL DEFAULT '',
      printed_at TEXT,
      error TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS fiscal_receipts_sale ON fiscal_receipts(sale_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS fiscal_receipts_device ON fiscal_receipts(device_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS fiscal_receipts_status ON fiscal_receipts(status, created_at);

    -- Журнал запросов на обновление. Сам updater работает на хосте и не
    -- имеет доступа к базе, поэтому здесь фиксируется только то, кто и когда
    -- попросил проверку или установку. Это нужно для аудита действий
    -- администратора.
    CREATE TABLE IF NOT EXISTS update_events (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS update_events_created ON update_events(created_at DESC);

    -- Журнал действий. Записи только добавляются: интерфейс не умеет их
    -- менять или удалять, а старые очищаются по сроку хранения.
    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      user_login TEXT NOT NULL DEFAULT '',
      point_id TEXT REFERENCES points(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      entity TEXT NOT NULL DEFAULT '',
      entity_id TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL DEFAULT 'success',
      ip TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_log_created ON audit_log(created_at DESC);
    CREATE INDEX IF NOT EXISTS audit_log_user ON audit_log(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS audit_log_action ON audit_log(action, created_at DESC);
    CREATE INDEX IF NOT EXISTS audit_log_entity ON audit_log(entity, entity_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS audit_log_point ON audit_log(point_id, created_at DESC);

    -- Импорт CSV/XLSX. Задание хранит итог проверки файла, строки — то, что
    -- увидел пользователь в предпросмотре. После успешного применения строки
    -- удаляются: в базе остаётся только история заданий и её summary.
    CREATE TABLE IF NOT EXISTS import_jobs (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      filename TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'preview',
      total INTEGER NOT NULL DEFAULT 0,
      valid INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      applied_at TEXT,
      summary TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS import_jobs_created ON import_jobs(created_at DESC);

    CREATE TABLE IF NOT EXISTS import_rows (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
      row_number INTEGER NOT NULL,
      data TEXT NOT NULL DEFAULT '{}',
      error TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS import_rows_job ON import_rows(job_id, row_number);
  `)

  // Колонки добавляются отдельно: базы прежних версий уже существуют,
  // а SQLite не умеет «ADD COLUMN IF NOT EXISTS».
  for (const [column, definition] of Object.entries({
    subtotal: 'REAL NOT NULL DEFAULT 0',
    discount_percent: 'INTEGER NOT NULL DEFAULT 0',
    discount_amount: 'REAL NOT NULL DEFAULT 0',
    discount_total: 'REAL NOT NULL DEFAULT 0',
    promo_code: "TEXT NOT NULL DEFAULT ''",
    paid_total: 'REAL NOT NULL DEFAULT 0',
    paid_cash: 'REAL NOT NULL DEFAULT 0',
    paid_card: 'REAL NOT NULL DEFAULT 0',
    prepaid_total: 'REAL NOT NULL DEFAULT 0',
    status: "TEXT NOT NULL DEFAULT 'new'",
    paid_at: 'TEXT',
  })) {
    ensureColumn(db, 'sales', column, definition)
  }
  // Клиентские поля появились в версии 3: старые карточки получают пустые
  // контакты и остаются активными.
  for (const [column, definition] of Object.entries({
    email: "TEXT NOT NULL DEFAULT ''",
    address: "TEXT NOT NULL DEFAULT ''",
    archived: 'INTEGER NOT NULL DEFAULT 0',
    archived_at: 'TEXT',
  })) {
    ensureColumn(db, 'customers', column, definition)
  }
  // Штрихкод появился в версии 7. Старые товары получают пустую строку и
  // продолжают искаться по названию, артикулу и единице измерения.
  ensureColumn(db, 'products', 'barcode', "TEXT NOT NULL DEFAULT ''")
  // Платёж привязывается к смене: без колонки старые базы не попадут
  // в кассовый отчёт. Существующие платежи остаются без смены (NULL).
  ensureColumn(db, 'sale_payments', 'shift_id', 'TEXT')
  // Юрлицо появилось в версии 6. Старые точки получают пустое значение,
  // а миграция ниже подставляет им текущие общие реквизиты.
  ensureColumn(db, 'points', 'company', "TEXT NOT NULL DEFAULT ''")
  // Смена ККТ появилась в версии 9: без неё Z-отчёт нельзя связать со сменой
  // и нельзя не дать напечатать его повторно.
  ensureColumn(db, 'fiscal_receipts', 'shift_id', 'TEXT')
  // Перемещение стало двухшаговым (версия 10): черновик, отправка и приём.
  // Остатки двигаются только при подтверждении, поэтому старые проведённые
  // перемещения получают статус 'done' и продолжают выглядеть как история.
  ensureColumn(db, 'documents', 'transfer_status', "TEXT NOT NULL DEFAULT 'done'")
  ensureColumn(db, 'documents', 'shipped_at', 'TEXT')
  ensureColumn(db, 'documents', 'confirmed_at', 'TEXT')
  ensureColumn(db, 'documents', 'confirmed_by', 'TEXT REFERENCES users(id)')
  ensureColumn(db, 'documents', 'cancelled_at', 'TEXT')
  // Индекс — после добавления колонок: в базе прежней версии status ещё нет.
  db.exec('CREATE INDEX IF NOT EXISTS sales_status ON sales(status, created_at DESC)')
  db.exec('CREATE INDEX IF NOT EXISTS customers_archived ON customers(archived, created_at DESC)')
  db.exec('CREATE INDEX IF NOT EXISTS fiscal_receipts_shift ON fiscal_receipts(shift_id)')
  db.exec(
    'CREATE INDEX IF NOT EXISTS documents_transfer_status ON documents(type, transfer_status, created_at DESC)',
  )

  const version = Number(readMeta(db, 'schema_version') ?? '0')
  if (version < SCHEMA_VERSION) {
    // В базе первой версии продажи уже были проведены: остаток списан,
    // оплата подразумевалась. Переносим их в статус «оплачен», иначе они
    // исчезнут из выручки и будут выглядеть как брошенные заказы. Для баз
    // версии 2 и выше это уже неактуально: там есть настоящие неоплаченные
    // заказы, и трогать их нельзя.
    if (version > 0 && version < 2) {
      db.exec(`
        UPDATE sales SET subtotal = total WHERE subtotal = 0 AND total > 0;
        UPDATE sales SET status = 'paid', paid_at = created_at, paid_total = total
        WHERE status = 'new';
      `)
    }
    // До версии 6 юрлицо было одно на всю систему. Чтобы реквизиты не
    // пропали из чеков, копируем их в каждую существующую точку. Дальше
    // администратор может указать для точки другое юрлицо.
    if (version > 0 && version < 6) {
      const company = readMeta(db, 'company')
      if (company) {
        try {
          const parsed = JSON.parse(company) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            db.prepare("UPDATE points SET company = ? WHERE company = ''").run(company)
          }
        } catch {
          // Повреждённые общие реквизиты не мешают запуску: точки останутся
          // с пустым юрлицом и будут использовать общие настройки.
        }
      }
    }
    writeMeta(db, 'schema_version', String(SCHEMA_VERSION))
  }
}

function ensureColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (columns.some((item) => item.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

// Одна транзакция на операцию: документ и движения по складу либо
// записываются вместе, либо не записываются вовсе.
//
// Импорт оборачивает в транзакцию весь файл, а внутри вызывает createDocument,
// у которого своя транзакция. Вложенный вызов использует SAVEPOINT: внешний
// откат отменяет и его, а успешный COMMIT по-прежнему один.
let savepointSeq = 0

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) {
    const name = `selfcrm_sp_${++savepointSeq}`
    db.exec(`SAVEPOINT ${name}`)
    try {
      const result = fn()
      db.exec(`RELEASE SAVEPOINT ${name}`)
      return result
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${name}`)
        db.exec(`RELEASE SAVEPOINT ${name}`)
      } catch {
        // Транзакция могла быть уже отменена внешним обработчиком.
      }
      throw error
    }
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Откат мог не понадобиться, если транзакция уже закрыта (например, COMMIT прошёл).
    }
    throw error
  }
}

export function readMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  return row ? row.value : null
}

export function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value)
}

export function nowIso(): string {
  return new Date().toISOString()
}
