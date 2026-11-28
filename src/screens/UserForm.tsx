import { useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { plural } from '../../shared/format.js'
import {
  DEFAULT_USER_PERMISSIONS,
  PERMISSION_INFO,
  PERMISSION_KEYS,
  PERMISSION_PRESETS,
} from '../../shared/permissions.js'
import type {
  PermissionKey,
  PointScope,
  PublicUser,
  Role,
  UserPermissions,
} from '../../shared/types.js'
import { Button, ErrorNote, Field, Input, Modal, Select } from '../components/ui'
import { Icon } from '../components/Icons'

// Форма сотрудника: основные данные, точки и галочки прав. Длинная форма
// живёт в окне фиксированной высоты: заголовок и кнопки остаются на месте,
// прокручивается только середина, поэтому при смене роли окно не «прыгает».

const LOGIN_PATTERN = /^[a-z0-9._-]{3,32}$/

const PERMISSION_GROUPS = [
  'Каталог',
  'Склад',
  'Документы',
  'Продажи',
  'Клиенты',
  'Точки',
  'Оборудование',
] as const

interface UserFormState {
  login: string
  name: string
  password: string
  role: Role
  active: boolean
  // 'all' или список идентификаторов доступных точек.
  points: PointScope
  permissions: UserPermissions
}

export function UserForm({
  user,
  onClose,
  onSaved,
}: {
  user: PublicUser | null
  onClose: () => void
  onSaved: () => void
}) {
  const { points: availablePoints } = useApp()
  const [form, setForm] = useState<UserFormState>(() => {
    const initialPoints: PointScope =
      user?.permissions.points ?? (availablePoints[0] ? [availablePoints[0].id] : [])
    return {
      login: user?.login ?? '',
      name: user?.name ?? '',
      password: '',
      role: user?.role ?? 'user',
      active: user?.active ?? true,
      points: initialPoints,
      permissions: user?.permissions ?? { ...DEFAULT_USER_PERMISSIONS, points: initialPoints },
    }
  })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [touched, setTouched] = useState({ name: false, login: false, password: false })

  const allPoints = form.points === 'all'
  const selectedIds = Array.isArray(form.points) ? form.points : []
  const groups = groupsSummary(form.permissions)
  const passwordScore = passwordStrength(form.password)

  // Подсказки не появляются при каждом нажатии: поле «трогаем» на blur или
  // при попытке сохранить — иначе форма дёргалась бы при вводе.
  const nameError = form.name.trim() ? '' : 'Укажите имя сотрудника'
  const loginError = !form.login.trim()
    ? 'Укажите логин'
    : LOGIN_PATTERN.test(form.login.trim().toLowerCase())
      ? ''
      : 'Латиница, цифры, точка, дефис или подчёркивание — от 3 до 32 символов'
  const passwordError = !form.password
    ? user
      ? ''
      : 'Пароль должен быть не короче 8 символов'
    : form.password.length < 8
      ? 'Пароль должен быть не короче 8 символов'
      : form.password.length > 200
        ? 'Пароль слишком длинный'
        : ''
  const showNameError = (submitted || touched.name) && Boolean(nameError)
  const showLoginError = (submitted || touched.login) && Boolean(loginError)
  const showPasswordError = (submitted || touched.password) && Boolean(passwordError)

  function touch(field: keyof typeof touched) {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }))
  }

  function togglePermission(key: PermissionKey) {
    setForm((prev) => ({
      ...prev,
      permissions: { ...prev.permissions, [key]: !prev.permissions[key] },
    }))
  }

  function applyPreset(index: number) {
    const preset = PERMISSION_PRESETS[index]
    setForm((prev) => ({
      ...prev,
      permissions: { ...preset.permissions, points: prev.points },
    }))
  }

  function toggleAllPoints(value: boolean) {
    setForm((prev) => ({
      ...prev,
      points: value ? 'all' : availablePoints.map((point) => point.id),
    }))
  }

  function togglePoint(id: string) {
    setForm((prev) => {
      const current = Array.isArray(prev.points) ? prev.points : []
      const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
      return { ...prev, points: next, permissions: { ...prev.permissions, points: next } }
    })
  }

  function setPoints(ids: string[]) {
    setForm((prev) => ({ ...prev, points: ids, permissions: { ...prev.permissions, points: ids } }))
  }

  function firstProblem(): string {
    if (nameError) return nameError
    if (loginError) return loginError
    if (passwordError) return passwordError
    if (form.role !== 'admin' && !allPoints && selectedIds.length === 0) {
      return 'Выберите хотя бы одну торговую точку'
    }
    return ''
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setSubmitted(true)
    setError('')
    const problem = firstProblem()
    if (problem) {
      // Ошибку поля показываем под самим полем, а не дублируем плашкой
      // сверху. Плашка остаётся для проблем без конкретного поля (точки).
      const fieldProblem = Boolean(nameError || loginError || passwordError)
      if (!fieldProblem) setError(problem)
      if (fieldProblem) {
        window.setTimeout(() => {
          document
            .querySelector<HTMLElement>('[aria-invalid="true"]')
            ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }, 0)
      }
      return
    }

    const payload = {
      login: form.login.trim().toLowerCase(),
      name: form.name.trim(),
      role: form.role,
      active: form.active,
      permissions: { ...form.permissions, points: form.points },
      ...(form.password ? { password: form.password } : {}),
    }

    setBusy(true)
    try {
      if (user) await api.patch<PublicUser>(`/users/${user.id}`, payload)
      else await api.post<PublicUser>('/users', payload)
      onSaved()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={user ? 'Изменить сотрудника' : 'Новый сотрудник'}
      onClose={onClose}
      wide
      scrollable
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onClose}>
            Отмена
          </Button>
          <Button type="submit" form="user-form" icon="save" disabled={busy}>
            {busy ? 'Сохраняем…' : user ? 'Сохранить' : 'Создать сотрудника'}
          </Button>
        </>
      }
    >
      <form id="user-form" className="user-form" onSubmit={submit} noValidate>
        {error && <ErrorNote>{error}</ErrorNote>}
        <p className="user-form-intro">
          Сотрудник входит по логину и паролю. Разделы и торговые точки
          настраиваются ниже.
        </p>

        <div className="form-grid">
          <Field
            label="Имя"
            error={showNameError ? nameError : undefined}
            hint="Как обращаться к сотруднику"
          >
            <Input
              value={form.name}
              onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
              onBlur={() => touch('name')}
              autoFocus
              placeholder="Иван Петров"
              aria-invalid={showNameError}
            />
          </Field>
          <Field
            label="Логин"
            error={showLoginError ? loginError : undefined}
            hint="Латиница, цифры, точка, дефис, подчёркивание"
          >
            <Input
              value={form.login}
              onChange={(event) => setForm((prev) => ({ ...prev, login: event.target.value }))}
              onBlur={() => touch('login')}
              placeholder="ivan"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={showLoginError}
            />
          </Field>

          <Field label={user ? 'Новый пароль' : 'Пароль'} error={showPasswordError ? passwordError : undefined}>
            <div className="password-wrap">
              <Input
                type={showPassword ? 'text' : 'password'}
                value={form.password}
                onChange={(event) => setForm((prev) => ({ ...prev, password: event.target.value }))}
                onBlur={() => touch('password')}
                placeholder={user ? 'Оставьте пустым, чтобы не менять' : 'Не короче 8 символов'}
                autoComplete="new-password"
                aria-invalid={showPasswordError}
              />
              <button
                type="button"
                className="password-toggle"
                onClick={() => setShowPassword((value) => !value)}
                aria-label={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                title={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
              >
                <Icon name={showPassword ? 'eye-off' : 'eye'} size={16} />
              </button>
            </div>
            {form.password && (
              <div className={`password-meter password-meter-${passwordScore}`} aria-hidden="true">
                <span className={passwordScore >= 1 ? 'on' : undefined} />
                <span className={passwordScore >= 2 ? 'on' : undefined} />
                <span className={passwordScore >= 3 ? 'on' : undefined} />
              </div>
            )}
            {!showPasswordError && (
              <span className="user-form-hint">
                {form.password
                  ? PASSWORD_HINTS[passwordScore]
                  : user
                    ? 'Пустое поле оставит пароль прежним'
                    : 'Минимум 8 символов; надёжнее — с цифрами и знаками'}
              </span>
            )}
          </Field>
          <Field
            label="Роль"
            hint={form.role === 'admin' ? 'Все разделы и точки' : 'Доступ — по галочкам ниже'}
          >
            <Select
              value={form.role}
              onChange={(value) => setForm((prev) => ({ ...prev, role: value as Role }))}
              options={[
                { value: 'user', label: 'Сотрудник' },
                { value: 'admin', label: 'Администратор' },
              ]}
              ariaLabel="Роль"
            />
          </Field>
          {user && (
            <div className="form-grid-full">
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={form.active}
                  onChange={(event) =>
                    setForm((prev) => ({ ...prev, active: event.target.checked }))
                  }
                />
                <span className="checkbox-text">
                  <span className="checkbox-title">Учётная запись активна</span>
                  <span className="checkbox-hint">
                    Снятая галочка блокирует вход и закрывает открытые сессии
                  </span>
                </span>
              </label>
            </div>
          )}
        </div>


        {form.role === 'admin' ? (
          <div className="user-form-lock">
            <Icon name="lock" size={18} />
            <span>
              <strong>Полный доступ.</strong> Администратор видит все точки, меняет настройки и
              сотрудников — отдельные галочки ему не нужны.
            </span>
          </div>
        ) : (
          <>
            <section className="user-form-section">
              <div className="user-form-section-head">
                <span className="perm-group-title">Доступные точки</span>
                <span className="user-form-count">
                  {allPoints
                    ? `все · ${availablePoints.length}`
                    : `${selectedIds.length} из ${availablePoints.length}`}
                </span>
              </div>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={allPoints}
                  onChange={(event) => toggleAllPoints(event.target.checked)}
                />
                <span className="checkbox-text">
                  <span className="checkbox-title">Все точки</span>
                  <span className="checkbox-hint">
                    Включая те, что появятся позже. Снимите галочку, чтобы выбрать вручную.
                  </span>
                </span>
              </label>
              {!allPoints && (
                <>
                  <div className="user-form-links">
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => setPoints(availablePoints.map((point) => point.id))}
                    >
                      Выбрать все
                    </button>
                    <button type="button" className="link-btn" onClick={() => setPoints([])}>
                      Снять все
                    </button>
                  </div>
                  {availablePoints.length === 0 ? (
                    <div className="user-form-empty">
                      Точек пока нет — создайте её в разделе «Точки», иначе сотруднику некуда
                      назначить доступ.
                    </div>
                  ) : (
                    <div className="points-picker points-picker-grid">
                      {availablePoints.map((point) => (
                        <label className="checkbox" key={point.id}>
                          <input
                            type="checkbox"
                            checked={selectedIds.includes(point.id)}
                            onChange={() => togglePoint(point.id)}
                          />
                          <span className="checkbox-text">
                            <span className="checkbox-title">{point.name}</span>
                            {point.address && <span className="checkbox-hint">{point.address}</span>}
                          </span>
                        </label>
                      ))}
                    </div>
                  )}
                </>
              )}
            </section>

            <section className="user-form-section">
              <div className="user-form-section-head">
                <span className="perm-group-title">Быстрый набор прав</span>
                <span className="user-form-count">можно поправить ниже</span>
              </div>
              <div className="preset-list">
                {PERMISSION_PRESETS.map((preset, index) => {
                  const active = isPresetActive(form.permissions, preset.permissions)
                  return (
                    <button
                      type="button"
                      className={active ? 'preset preset-active' : 'preset'}
                      key={preset.id}
                      onClick={() => applyPreset(index)}
                      aria-pressed={active}
                    >
                      <span className="preset-title">
                        {preset.title}
                        {active && <span className="preset-mark">применён</span>}
                      </span>
                      <span className="preset-desc">{preset.description}</span>
                    </button>
                  )
                })}
              </div>
            </section>

            <PermissionsEditor permissions={form.permissions} onToggle={togglePermission} />
          </>
        )}

        <div className="user-form-summary">
          {form.role === 'admin'
            ? 'Итог: администратор — все разделы, все точки.'
            : `Итог: сотрудник · ${allPoints ? availablePoints.length : selectedIds.length} ${plural(
                allPoints ? availablePoints.length : selectedIds.length,
                'точка',
                'точки',
                'точек',
              )} · ${groups.selected} из ${groups.total} прав.`}
        </div>
      </form>
    </Modal>
  )
}


// Галочки прав по группам. Ключи берутся из общего модуля правил, поэтому
// новый флаг появится в форме сам — без правки интерфейса.
function PermissionsEditor({
  permissions,
  onToggle,
}: {
  permissions: UserPermissions
  onToggle: (key: PermissionKey) => void
}) {
  const groups = groupsSummary(permissions)
  return (
    <section className="user-form-section">
      <div className="user-form-section-head">
        <span className="perm-group-title">Права</span>
        <span className="user-form-count">
          выбрано {groups.selected} из {groups.total}
        </span>
      </div>
      {PERMISSION_GROUPS.map((group) => {
        const keys = PERMISSION_KEYS.filter((key) => PERMISSION_INFO[key].group === group)
        if (keys.length === 0) return null
        const selected = keys.filter((key) => permissions[key]).length
        return (
          <div className="perm-group" key={group}>
            <div className="perm-group-head">
              <span className="perm-group-subtitle">{group}</span>
              <span className="user-form-count">
                {selected}/{keys.length}
              </span>
            </div>
            <div className="perm-grid">
              {keys.map((key) => (
                <label className="checkbox" key={key}>
                  <input type="checkbox" checked={permissions[key]} onChange={() => onToggle(key)} />
                  <span className="checkbox-text">
                    <span className="checkbox-title">{PERMISSION_INFO[key].label}</span>
                    <span className="checkbox-hint">{PERMISSION_INFO[key].hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>
        )
      })}
    </section>
  )
}

const PASSWORD_HINTS = [
  '',
  'Слабый пароль — добавьте символов',
  'Средняя надёжность',
  'Надёжный пароль',
] as const

// Оценка нужна только как подсказка: сервер требует минимум 8 символов,
// остальное — чтобы человек видел, что пароль можно усилить.
function passwordStrength(value: string): 1 | 2 | 3 {
  let score = value.length >= 8 ? 1 : 0
  if (value.length >= 12) score += 1
  if (/[^\p{L}\p{N}]/u.test(value) || (/\p{L}/u.test(value) && /\p{N}/u.test(value))) score += 1
  return Math.min(Math.max(score, 1), 3) as 1 | 2 | 3
}

function groupsSummary(permissions: UserPermissions): { selected: number; total: number } {
  return {
    selected: PERMISSION_KEYS.filter((key) => permissions[key]).length,
    total: PERMISSION_KEYS.length,
  }
}

// Пресет подсвечивается, пока набор совпадает с ним полностью: после ручной
// правки галочек подсветка снимается, и видно, что набор стал своим.
function isPresetActive(
  permissions: UserPermissions,
  preset: Omit<UserPermissions, 'points'>,
): boolean {
  return PERMISSION_KEYS.every((key) => permissions[key] === preset[key])
}

