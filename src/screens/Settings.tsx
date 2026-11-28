import { useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import type { AppSettings, CompanyInfo } from '../../shared/types.js'
import { Icon } from '../components/Icons'
import { Badge, Button, Card, ErrorNote, Field, Input, cx } from '../components/ui'
import { useDownload } from '../download'

// Настройки: реквизиты организации для печати накладных и смена собственного
// пароля. Администрирование пользователей и промокодов живёт здесь же, чтобы
// не загромождать боковое меню. Реквизиты правит только администратор.

export function Settings() {
  const { company, user } = useApp()
  // Сервер принимает правку реквизитов только от администратора (requireAdmin),
  // поэтому и форма открывается лишь ему — иначе получим 403 после заполнения.
  const isAdmin = user.role === 'admin'

  return (
    <div className="section settings-screen">
      <div className="section-head">
        <div>
          <div className="section-title">Настройки</div>
          <div className="hint-line">
            Реквизиты для документов, пароль и административные разделы — в одном месте.
          </div>
        </div>
      </div>

      {isAdmin && (
        <Card className="settings-links-card">
          <div className="settings-links">
            <a className="settings-link" href="#/users">
              <span className="settings-link-icon">
                <Icon name="users" size={19} />
              </span>
              <span className="settings-link-text">
                <b>Пользователи</b>
                <span>Сотрудники, роли, доступ к точкам</span>
              </span>
              <Icon name="chevron-right" size={17} />
            </a>
            <a className="settings-link" href="#/promo-codes">
              <span className="settings-link-icon">
                <Icon name="tag" size={19} />
              </span>
              <span className="settings-link-text">
                <b>Промокоды</b>
                <span>Скидки по коду для кассы</span>
              </span>
              <Icon name="chevron-right" size={17} />
            </a>
          </div>
        </Card>
      )}

      <div className="settings-grid">
        <WorkModeCard />
        <CompanyCard company={company} editable={isAdmin} />
        <PasswordCard />
        {isAdmin && <BackupsCard />}
      </div>
    </div>
  )
}

// Режим работы CRM. Переключатель меняет не только кнопки в интерфейсе, а
// поведение сервера: при выключенном режиме чеки не создаются ни при продаже,
// ни при возврате, ни при закрытии смены, а печать и повтор запрещены. Само
// оборудование при этом доступно: ККТ можно завести и прочитать её паспорт.
function WorkModeCard() {
  const { settings, setSettings, user } = useApp()
  const isAdmin = user.role === 'admin'
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState('')
  const enabled = settings.fiscalEnabled

  async function toggle(next: boolean) {
    setBusy(true)
    setError('')
    setSaved('')
    try {
      const updated = await api.patch<AppSettings & { skippedReceipts?: number }>('/settings', {
        fiscalEnabled: next,
      })
      setSettings({ fiscalEnabled: updated.fiscalEnabled })
      if (updated.fiscalEnabled) {
        setSaved(
          'Фискализация включена: расчёты снова ставятся в очередь ККТ, а Z-отчёт печатается при закрытии смены.',
        )
      } else {
        const skipped = updated.skippedReceipts ?? 0
        setSaved(
          `Фискализация выключена: новые чеки не создаются.${
            skipped > 0
              ? ` Незавершённых чеков закрыто как «без чека»: ${skipped}. Вернуть их в очередь можно повторной печатью после включения режима.`
              : ''
          }`,
        )
      }
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="settings-card settings-mode">
      <div className="section-head">
        <div>
          <div className="card-title">
            Режим работы{' '}
            <Badge tone={enabled ? 'green' : 'neutral'}>
              {enabled ? 'с фискальными чеками' : 'без фискализации'}
            </Badge>
          </div>
          <div className="hint-line">
            Продажи, склад, касса и отчёты работают одинаково. Переключатель решает только одно:
            создаются ли чеки на ККТ.
          </div>
        </div>
      </div>

      <label className={cx('checkbox', (!isAdmin || busy) && 'checkbox-disabled')}>
        <input
          type="checkbox"
          checked={enabled}
          disabled={!isAdmin || busy}
          onChange={(event) => void toggle(event.target.checked)}
        />
        <span className="checkbox-text">
          <span className="checkbox-title">Печатать фискальные чеки</span>
          <span className="checkbox-hint">
            Выключено — CRM работает как учётная система: чеки не создаются при продаже, возврате и
            закрытии смены, кнопки печати скрыты, а незавершённые чеки закрываются как «без чека».
            Включено — каждый расчёт ставится в очередь ККТ, а при закрытии смены печатается
            Z-отчёт. Включайте после того, как ККТ заведена в разделе «Оборудование» и её СНО
            совпадает с режимом налогообложения.
          </span>
        </span>
      </label>

      {!isAdmin && (
        <div className="hint-line">
          Менять режим может только администратор. Текущий режим влияет на кнопки печати у всех
          сотрудников.
        </div>
      )}
      {busy && <div className="hint-line">Сохраняем…</div>}
      {saved && (
        <div className="settings-mode-note" role="status">
          <Icon name="check" size={17} />
          <span>{saved}</span>
        </div>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}
    </Card>
  )
}

function CompanyCard({ company, editable }: { company: CompanyInfo; editable: boolean }) {
  const { setCompany } = useApp()
  const [form, setForm] = useState<CompanyInfo>(company)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)

  const set = (key: keyof CompanyInfo) => (event: React.ChangeEvent<HTMLInputElement>) => {
    setSaved(false)
    setForm((prev) => ({ ...prev, [key]: event.target.value }))
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    setSaved(false)
    setBusy(true)
    try {
      const updated = await api.patch<CompanyInfo>('/company', form)
      setCompany(updated)
      setForm(updated)
      setSaved(true)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="settings-card settings-company">
      <div className="section-head">
        <div>
          <div className="card-title">Реквизиты организации по умолчанию</div>
          <div className="hint-line">
            Используются в чеках и накладных, если в карточке точки не указано отдельное
            юрлицо. Пустые поля просто не попадут на бумагу.
          </div>
        </div>
      </div>

      <form onSubmit={submit}>
        <div className="form-grid">
          <div className="form-grid-full">
            <Field label="Название">
              <Input
                value={form.name}
                onChange={set('name')}
                disabled={!editable}
                placeholder="ООО «Ромашка»"
              />
            </Field>
          </div>
          <Field label="ИНН">
            <Input value={form.inn} onChange={set('inn')} disabled={!editable} placeholder="7700000000" />
          </Field>
          <Field label="КПП">
            <Input value={form.kpp} onChange={set('kpp')} disabled={!editable} placeholder="770001001" />
          </Field>
          <Field label="ОГРН">
            <Input
              value={form.ogrn}
              onChange={set('ogrn')}
              disabled={!editable}
              placeholder="1157746000000"
            />
          </Field>
          <Field label="Телефон">
            <Input
              value={form.phone}
              onChange={set('phone')}
              disabled={!editable}
              placeholder="+7 900 000-00-00"
            />
          </Field>
          <Field label="Электронная почта">
            <Input
              type="email"
              value={form.email}
              onChange={set('email')}
              disabled={!editable}
              placeholder="shop@example.ru"
            />
          </Field>
          <div className="form-grid-full">
            <Field label="Адрес">
              <Input
                value={form.address}
                onChange={set('address')}
                disabled={!editable}
                placeholder="г. Москва, ул. Ленина, 1"
              />
            </Field>
          </div>
        </div>
        {error && (
          <div style={{ marginTop: 12 }}>
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}

        {editable ? (
          <div className="form-actions">
            {saved && <span className="field-hint">Сохранено</span>}
            <Button type="submit" icon="save" disabled={busy}>
              {busy ? 'Сохраняем…' : 'Сохранить'}
            </Button>
          </div>
        ) : (
          <div className="hint-line" style={{ marginTop: 12 }}>
            Изменять реквизиты может только администратор.
          </div>
        )}
      </form>
    </Card>
  )
}



// Резервные копии: скачивание и восстановление живут в одной карточке, чтобы
// действия были рядом и не занимали две отдельные полосы на весь экран.
function BackupsCard() {
  return (
    <Card className="settings-card settings-backups">
      <div className="section-head">
        <div>
          <div className="card-title">Резервные копии</div>
          <div className="hint-line">
            Снимок базы для хранения и восстановление из ZIP-архива. Кассу
            останавливать не нужно.
          </div>
        </div>
      </div>
      <div className="settings-backup-grid">
        <BackupPanel />
        <RestorePanel />
      </div>
    </Card>
  )
}

// Резервная копия — одна кнопка. Сервер сам делает согласованный снимок
// SQLite (VACUUM INTO) и упаковывает его в ZIP вместе с manifest.json.
// Данные в рабочей базе при этом не меняются.
function BackupPanel() {
  const { busyKey, error, run } = useDownload()
  const busy = busyKey === 'backup'

  return (
    <section className="settings-backup-pane">
      <div className="settings-backup-pane-head">
        <span className="settings-backup-pane-icon">
          <Icon name="archive" size={18} />
        </span>
        <div>
          <div className="settings-backup-pane-title">Скачать копию</div>
          <div className="hint-line">
            ZIP с SQLite-файлом и manifest.json. Снимок делается на работающем
            сервере — кассу останавливать не нужно.
          </div>
        </div>
      </div>
      <div className="settings-backup-controls">
        <Button
          className="btn-block"
          icon="download"
          disabled={busyKey !== null}
          onClick={() => void run('backup', '/backup', undefined, 'selfcrm-retail-backup.zip')}
        >
          {busy ? 'Готовим архив…' : 'Скачать резервную копию'}
        </Button>
        <span className="field-hint">
          Файл скачивается на этот компьютер и на сервере не остаётся.
        </span>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="settings-backup-note">
        <Icon name="lock" size={18} />
        <span>
          Архив содержит персональные данные и хеши паролей — храните его в
          защищённом месте.
        </span>
      </div>
    </section>
  )
}

interface RestoreResponse {
  ok: true
  schemaVersion: number
  counts: {
    users: number
    points: number
    products: number
    documents: number
    sales: number
    salePayments: number
    customers: number
  }
  createdAt: string
  safetyBackup: string
  accessLogin: string
  accessAdjusted: boolean
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`
}

function restoreDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('ru-RU')
}

// Восстановление заменяет базу целиком: пользователей, точки, товары,
// документы и продажи. Поэтому сначала подтверждение, затем серверная
// проверка архива и только после неё — подмена файла. Текущая копия
// сохраняется автоматически, а вход администратора не теряется.
function RestorePanel() {
  const [file, setFile] = useState<File | null>(null)
  const [fileKey, setFileKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState<RestoreResponse | null>(null)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    setDone(null)
    if (!file) {
      setError('Выберите ZIP-архив резервной копии')
      return
    }
    const confirmed = window.confirm(
      `Восстановить базу из архива «${file.name}»?\n\n` +
        'Все текущие данные будут заменены содержимым архива. ' +
        'Перед заменой сервер автоматически сохранит страховочную копию текущей базы.',
    )
    if (!confirmed) return

    setBusy(true)
    try {
      const result = await api.upload<RestoreResponse>('/backup/restore', file)
      setDone(result)
      setFile(null)
      setFileKey((value) => value + 1)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="settings-backup-pane settings-restore">
      <div className="settings-backup-pane-head">
        <span className="settings-backup-pane-icon settings-backup-pane-icon-restore">
          <Icon name="refresh" size={18} />
        </span>
        <div>
          <div className="settings-backup-pane-title">Восстановить из копии</div>
          <div className="hint-line">
            Сервер проверит архив, сохранит текущую базу и заменит данные без
            перезапуска приложения.
          </div>
        </div>
      </div>

      <form className="settings-restore-form" onSubmit={submit}>
        <div className="settings-restore-row">
          <div className="settings-restore-field">
            <div className="settings-restore-picker">
              {/* Нативный input прячем, а кликабельной делаем кнопку-подпись:
                  так выбор файла выглядит как остальные действия CRM. */}
              <input
                key={fileKey}
                id="restore-backup-file"
                className="settings-restore-input"
                type="file"
                accept=".zip,application/zip"
                aria-label="Архив резервной копии"
                disabled={busy}
                onChange={(event) => {
                  setFile(event.target.files?.[0] ?? null)
                  setError('')
                  setDone(null)
                }}
              />
              <label
                className={cx(
                  'btn',
                  'btn-secondary',
                  'btn-sm',
                  'settings-restore-pick',
                  busy && 'settings-restore-pick-disabled',
                )}
                htmlFor="restore-backup-file"
              >
                <Icon name="doc" size={16} />
                {file ? 'Другой файл' : 'Выбрать файл'}
              </label>
              <span
                className={cx(
                  'settings-restore-file-name',
                  !file && 'settings-restore-file-empty',
                )}
                title={file?.name}
              >
                {file ? `${file.name} · ${formatFileSize(file.size)}` : 'Файл не выбран'}
              </span>
            </div>
          </div>
          <Button type="submit" icon="archive" disabled={busy || !file}>
            {busy ? 'Восстанавливаем…' : 'Восстановить базу'}
          </Button>
        </div>

        <div className="settings-restore-file-hint">
          <span className="field-hint">
            Архив резервной копии: только .zip из SelfCRM Retail, до 128 МБ.
          </span>
          {busy && (
            <span className="field-hint">
              Не закрывайте страницу. Большая база может обрабатываться несколько секунд.
            </span>
          )}
        </div>

        {error && <ErrorNote>{error}</ErrorNote>}

        <div className="settings-backup-note">
          <Icon name="alert" size={18} />
          <span>
            Восстановление заменит пользователей, товары, остатки, документы и
            продажи. Текущий администратор сохранится, сессия останется рабочей.
          </span>
        </div>
      </form>

      {done && (
        <div className="settings-restore-result" role="status">
          <div className="settings-restore-result-title">
            <Icon name="check" size={19} />
            <span>База восстановлена</span>
          </div>
          <div className="hint-line">
            Версия схемы {done.schemaVersion}. Товаров: {done.counts.products}, документов:{' '}
            {done.counts.documents}, продаж: {done.counts.sales}, клиентов:{' '}
            {done.counts.customers}, пользователей: {done.counts.users}.
          </div>
          {restoreDate(done.createdAt) && (
            <div className="hint-line">Копия создана: {restoreDate(done.createdAt)}.</div>
          )}
          <div className="hint-line">
            Текущий администратор сохранён как <strong>{done.accessLogin}</strong> с прежним
            паролем.
            {done.accessAdjusted
              ? ' Исходный логин был занят в копии, поэтому выдан новый.'
              : ''}
          </div>
          <div className="hint-line">
            Страховочная копия прежней базы:{' '}
            <code>{done.safetyBackup.split(/[\\/]/).pop()}</code>
          </div>
          <div className="settings-backup-actions">
            <Button icon="refresh" onClick={() => window.location.reload()}>
              Перезагрузить интерфейс
            </Button>
          </div>
        </div>
      )}
    </section>
  )
}

// Смена своего пароля. После сохранения сервер закрывает остальные сессии,
// поэтому в интерфейсе об этом сказано заранее.
function PasswordCard() {
  const { user } = useApp()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [repeat, setRepeat] = useState('')
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  const [busy, setBusy] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    setDone(false)
    if (next.length < 8) {
      setError('Новый пароль должен быть не короче 8 символов')
      return
    }
    if (next !== repeat) {
      setError('Пароли не совпадают')
      return
    }
    setBusy(true)
    try {
      await api.post('/auth/password', { currentPassword: current, newPassword: next })
      setCurrent('')
      setNext('')
      setRepeat('')
      setDone(true)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="settings-card settings-password">
      <div className="section-head">
        <div>
          <div className="card-title">Пароль</div>
          <div className="hint-line">
            Вы вошли как <strong>{user.login}</strong>. После смены пароля остальные устройства
            потребуют повторный вход — это рабочее остаётся открытым.
          </div>
        </div>
      </div>

      <form onSubmit={submit}>
        <div className="form-grid">
          <div className="form-grid-full">
            <Field label="Текущий пароль">
              <Input
                type="password"
                value={current}
                onChange={(event) => setCurrent(event.target.value)}
                autoComplete="current-password"
                placeholder="••••••••"
              />
            </Field>
          </div>
          <Field label="Новый пароль" hint="Не короче 8 символов">
            <Input
              type="password"
              value={next}
              onChange={(event) => setNext(event.target.value)}
              autoComplete="new-password"
              placeholder="••••••••"
            />
          </Field>
          <Field label="Повтор нового пароля">
            <Input
              type="password"
              value={repeat}
              onChange={(event) => setRepeat(event.target.value)}
              autoComplete="new-password"
              placeholder="••••••••"
            />
          </Field>
        </div>

        {error && (
          <div style={{ marginTop: 12 }}>
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}

        <div className="form-actions">
          {done && <span className="field-hint">Пароль изменён</span>}
          <Button type="submit" icon="lock" disabled={busy || !current || !next}>
            {busy ? 'Меняем…' : 'Сменить пароль'}
          </Button>
        </div>
      </form>
    </Card>
  )
}
