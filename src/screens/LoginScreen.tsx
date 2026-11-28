import { useState } from 'react'
import { api, errorText } from '../api'
import { AuthBrand } from '../components/AuthBrand'
import { Button, Card, ErrorNote, Field, Input } from '../components/ui'
import type { Bootstrap } from '../../shared/types.js'

// Вход по логину и паролю. Сервер сам считает попытки и после серии неудач
// отвечает «слишком много попыток» — клиент только показывает текст ошибки.

export function LoginScreen({ onDone }: { onDone: (data: Bootstrap) => void }) {
  const [login, setLogin] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const data = await api.post<Bootstrap>('/auth/login', { login, password })
      onDone(data)
    } catch (caught) {
      setError(errorText(caught))
      setPassword('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-screen">
      <Card className="auth-card">
        <AuthBrand title="SelfCRM Retail" subtitle="Вход в рабочее место" />
        <form className="auth-form" onSubmit={submit}>
          <Field label="Логин">
            <Input
              value={login}
              onChange={(event) => setLogin(event.target.value)}
              autoComplete="username"
              placeholder="admin"
              autoFocus
            />
          </Field>
          <Field label="Пароль">
            <Input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
            />
          </Field>
          {error && <ErrorNote>{error}</ErrorNote>}
          <Button type="submit" disabled={busy || !login || !password}>
            {busy ? 'Проверяем…' : 'Войти'}
          </Button>
        </form>
        <div className="auth-foot">
          Забыли пароль? Администратор может задать новый в разделе «Пользователи».
        </div>
      </Card>
    </div>
  )
}
