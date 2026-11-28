import { useCallback, useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDate } from '../../shared/format.js'
import type { PromoCode } from '../../shared/types.js'
import { Icon } from '../components/Icons'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorNote,
  Field,
  Input,
  Loading,
  Modal,
  Select,
} from '../components/ui'

// Промокоды — маленькая админка кассы. Администратор задаёт код и скидку
// 1–10%; на кассе код вводится в блоке «Скидка». В заказе сохраняется
// снимок процента, поэтому отключение кода не меняет прошлые чеки.

export function PromoCodes() {
  const { user } = useApp()
  const [codes, setCodes] = useState<PromoCode[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)

  const isAdmin = user.role === 'admin'

  const load = useCallback(async () => {
    if (!isAdmin) return
    setLoading(true)
    setError('')
    try {
      setCodes(await api.get<PromoCode[]>('/promo-codes'))
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [isAdmin])

  useEffect(() => {
    void load()
  }, [load])

  async function toggle(code: PromoCode) {
    setBusyId(code.id)
    setError('')
    try {
      const updated = await api.patch<PromoCode>(`/promo-codes/${code.id}`, {
        active: !code.active,
      })
      setCodes((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusyId(null)
    }
  }

  async function remove(code: PromoCode) {
    if (!window.confirm(`Удалить промокод «${code.code}»?`)) return
    setBusyId(code.id)
    setError('')
    try {
      await api.delete(`/promo-codes/${code.id}`)
      setCodes((prev) => prev.filter((item) => item.id !== code.id))
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusyId(null)
    }
  }

  if (!isAdmin) {
    return (
      <Card>
        <EmptyState
          icon="lock"
          title="Раздел доступен администратору"
          description="Промокоды создаются в админке: попросите администратора добавить код."
        />
      </Card>
    )
  }

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <div className="section-title">Промокоды</div>
          <div className="hint-line">
            Скидка по коду — от 1 до 10%. На кассе код вводится под списком товаров;
            скидка сохраняется в заказе.
          </div>
        </div>
        <div className="toolbar">
          <Button icon="refresh" variant="ghost" size="sm" onClick={() => void load()}>
            Обновить
          </Button>
          <Button icon="plus" onClick={() => setCreating(true)}>
            Новый промокод
          </Button>
        </div>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}

      {loading ? (
        <Loading />
      ) : codes.length === 0 ? (
        <Card>
          <EmptyState
            icon="tag"
            title="Промокодов пока нет"
            description="Создайте код — продавец сможет применить его в заказе."
            action={
              <Button icon="plus" onClick={() => setCreating(true)}>
                Создать промокод
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Промокод</th>
                <th className="num">Скидка</th>
                <th>Статус</th>
                <th>Создан</th>
                <th className="actions" />
              </tr>
            </thead>
            <tbody>
              {codes.map((code) => (
                <tr key={code.id} className={code.active ? undefined : 'row-archived'}>
                  <td>
                    <div className="cell-title promo-code-label">
                      <Icon name="tag" size={15} /> {code.code}
                    </div>
                  </td>
                  <td className="num">{code.percent}%</td>
                  <td>
                    {code.active ? (
                      <Badge tone="green">действует</Badge>
                    ) : (
                      <Badge tone="red">отключён</Badge>
                    )}
                  </td>
                  <td className="muted">{formatDate(code.createdAt)}</td>
                  <td className="actions">
                    <Button
                      variant={code.active ? 'outline' : 'secondary'}
                      size="sm"
                      disabled={busyId === code.id}
                      onClick={() => void toggle(code)}
                    >
                      {code.active ? 'Отключить' : 'Включить'}
                    </Button>
                    <button
                      type="button"
                      className="icon-btn icon-btn-danger"
                      onClick={() => void remove(code)}
                      disabled={busyId === code.id}
                      aria-label={`Удалить промокод ${code.code}`}
                      title="Удалить"
                    >
                      <Icon name="trash" size={16} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {creating && (
        <PromoForm
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setCodes((prev) => [created, ...prev])
            setCreating(false)
          }}
        />
      )}
    </div>
  )
}

function PromoForm({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: (code: PromoCode) => void
}) {
  const [code, setCode] = useState('')
  const [percent, setPercent] = useState('5')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const created = await api.post<PromoCode>('/promo-codes', {
        code,
        percent: Number(percent),
      })
      onCreated(created)
    } catch (caught) {
      setError(errorText(caught))
      setBusy(false)
    }
  }

  return (
    <Modal title="Новый промокод" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="form-grid">
          <Field label="Код" hint="Латиница, цифры, дефис или подчёркивание">
            <Input
              value={code}
              onChange={(event) => setCode(event.target.value.toUpperCase())}
              placeholder="SALE5"
              autoFocus
              autoComplete="off"
            />
          </Field>
          <Field label="Скидка">
            <Select
              value={percent}
              onChange={setPercent}
              options={Array.from({ length: 10 }, (_, index) => ({
                value: String(index + 1),
                label: `${index + 1}%`,
              }))}
              ariaLabel="Процент скидки"
            />
          </Field>
        </div>
        {error && (
          <div style={{ marginTop: 12 }}>
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}
        <div className="form-actions">
          <Button type="button" variant="ghost" onClick={onClose}>
            Отмена
          </Button>
          <Button type="submit" icon="save" disabled={busy || !code.trim()}>
            {busy ? 'Сохраняем…' : 'Создать'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}


