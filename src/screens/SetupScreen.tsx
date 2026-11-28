import { useState } from 'react'
import { api, errorText } from '../api'
import { AuthBrand } from '../components/AuthBrand'
import { Button, Card, ErrorNote, Field, Input } from '../components/ui'
import type { Bootstrap } from '../../shared/types.js'

// Первый запуск: пока в базе нет пользователей, любой посетитель видит мастер
// и создаёт администратора с первой точкой. После установки сервер отвечает
// 409, поэтому повторно воспользоваться мастером нельзя.

interface Form {
  setupToken: string
  adminName: string
  adminLogin: string
  adminPassword: string
  adminPasswordRepeat: string
  pointName: string
  pointCode: string
  pointAddress: string
  companyName: string
  companyInn: string
}

const EMPTY: Form = {
  setupToken: '',
  adminName: '',
  adminLogin: '',
  adminPassword: '',
  adminPasswordRepeat: '',
  pointName: '',
  pointCode: '',
  pointAddress: '',
  companyName: '',
  companyInn: '',
}

export function SetupScreen({
  setupTokenRequired = false,
  onDone,
}: {
  setupTokenRequired?: boolean
  onDone: (data: Bootstrap) => void
}) {
  const [form, setForm] = useState<Form>(EMPTY)
  const [step, setStep] = useState<1 | 2>(1)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const set = (key: keyof Form) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setForm((prev) => ({ ...prev, [key]: event.target.value }))

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    if (step === 1) {
      if (setupTokenRequired && !form.setupToken.trim()) {
        setError('Введите код первичной установки из журнала сервера')
        return
      }
      if (!form.adminName.trim() || !form.adminLogin.trim()) {
        setError('Заполните имя и логин администратора')
        return
      }
      if (form.adminPassword.length < 8) {
        setError('Пароль должен быть не короче 8 символов')
        return
      }
      if (form.adminPassword !== form.adminPasswordRepeat) {
        setError('Пароли не совпадают')
        return
      }
      setStep(2)
      return
    }
    if (!form.pointName.trim()) {
      setError('Укажите название торговой точки')
      return
    }
    setBusy(true)
    try {
      const data = await api.post<Bootstrap>('/setup', form)
      onDone(data)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-screen">
      <Card className="auth-card">
        <AuthBrand title="SelfCRM Retail" subtitle="Первичная настройка" />

        <div className="hint-line">
          Шаг {step} из 2 — {step === 1 ? 'администратор' : 'торговая точка и реквизиты'}
        </div>

        <form className="auth-form" onSubmit={submit}>
          {step === 1 ? (
            <>
              {setupTokenRequired && (
                <Field
                  label="Код первичной установки"
                  hint="Напечатан в журнале сервера при первом запуске (docker compose logs app)"
                >
                  <Input
                    value={form.setupToken}
                    onChange={set('setupToken')}
                    placeholder="Код из журнала"
                    autoComplete="off"
                    autoFocus
                  />
                </Field>
              )}
              <Field label="Имя администратора">
                <Input value={form.adminName} onChange={set('adminName')} placeholder="Иван Петров" autoFocus={!setupTokenRequired} />
              </Field>
              <Field label="Логин" hint="Латиница, цифры, точка, дефис или подчёркивание">
                <Input value={form.adminLogin} onChange={set('adminLogin')} placeholder="admin" autoComplete="username" />
              </Field>
              <Field label="Пароль" hint="Не короче 8 символов">
                <Input
                  type="password"
                  value={form.adminPassword}
                  onChange={set('adminPassword')}
                  autoComplete="new-password"
                />
              </Field>
              <Field label="Повторите пароль">
                <Input
                  type="password"
                  value={form.adminPasswordRepeat}
                  onChange={set('adminPasswordRepeat')}
                  autoComplete="new-password"
                />
              </Field>
            </>
          ) : (
            <>
              <Field label="Название точки">
                <Input value={form.pointName} onChange={set('pointName')} placeholder="Магазин на Ленина" autoFocus />
              </Field>
              <Field label="Код точки" hint="Необязательно: короткое обозначение для документов">
                <Input value={form.pointCode} onChange={set('pointCode')} placeholder="МСК-1" />
              </Field>
              <Field label="Адрес">
                <Input value={form.pointAddress} onChange={set('pointAddress')} placeholder="г. Москва, ул. Ленина, 1" />
              </Field>
              <Field label="Название организации" hint="Печатается в шапке документов">
                <Input value={form.companyName} onChange={set('companyName')} placeholder="ООО «Ромашка»" />
              </Field>
              <Field label="ИНН">
                <Input value={form.companyInn} onChange={set('companyInn')} placeholder="7700000000" />
              </Field>
            </>
          )}

          {error && <ErrorNote>{error}</ErrorNote>}

          <div className="form-actions">
            {step === 2 && (
              <Button variant="ghost" type="button" onClick={() => setStep(1)}>
                Назад
              </Button>
            )}
            <Button type="submit" disabled={busy}>
              {step === 1 ? 'Далее' : busy ? 'Создаём…' : 'Завершить настройку'}
            </Button>
          </div>
        </form>

        <div className="auth-foot">
          После установки мастер закроется: войти сможет только созданный администратор.
        </div>
      </Card>
    </div>
  )
}
