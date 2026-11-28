import { useCallback, useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDate, plural } from '../../shared/format.js'
import { emptyCompany, type CompanyInfo, type Point } from '../../shared/types.js'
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
} from '../components/ui'
import { Icon } from '../components/Icons'

// Торговые точки. Склад создаётся вместе с точкой на сервере, поэтому здесь
// только реквизиты и архивация: архив скрывает точку из переключателя, но
// документы и остатки остаются на месте.

export function Points() {
  const { can, reload, currentPoint } = useApp()
  const [points, setPoints] = useState<Point[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<Point | 'new' | null>(null)

  const manage = can('pointsManage')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await api.get<Point[]>('/points', {
        query: { archived: showArchived ? 1 : undefined },
      })
      setPoints(data)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [showArchived])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <div className="section-title">{showArchived ? 'Архив точек' : 'Торговые точки'}</div>
          <div className="hint-line">
            {points.length} {plural(points.length, 'точка', 'точки', 'точек')} · склад создаётся
            вместе с точкой
          </div>
        </div>
        <div className="toolbar">
          <Button
            variant={showArchived ? 'secondary' : 'outline'}
            icon="archive"
            onClick={() => setShowArchived((value) => !value)}
            title="Показать архивные точки"
          >
            Архив
          </Button>
          {manage && (
            <Button icon="plus" onClick={() => setEditing('new')}>
              Новая точка
            </Button>
          )}
        </div>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}

      {loading ? (
        <Loading />
      ) : points.length === 0 ? (
        <Card>
          <EmptyState
            icon="map-pin"
            title="Точек нет"
            description="Создайте торговую точку — склад для неё появится автоматически."
            action={
              manage ? (
                <Button icon="plus" onClick={() => setEditing('new')}>
                  Новая точка
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Точка</th>
                <th>Юр. лицо</th>
                <th>Адрес</th>
                <th>Телефон</th>
                <th>Создана</th>
                <th>Статус</th>
                {manage && <th className="actions" />}
              </tr>
            </thead>
            <tbody>
              {points.map((point) => (
                <tr key={point.id} className={point.active ? undefined : 'row-archived'}>
                  <td>
                    <div className="cell-title">
                      {point.name}
                      {point.id === currentPoint?.id && <Badge tone="blue">текущая</Badge>}
                    </div>
                    <div className="cell-sub">{point.code || 'без кода'}</div>
                  </td>
                  <td>
                    {point.company.name ? (
                      <>
                        <div className="cell-title">{point.company.name}</div>
                        <div className="cell-sub">
                          {[
                            point.company.inn && `ИНН ${point.company.inn}`,
                            point.company.phone,
                          ]
                            .filter(Boolean)
                            .join(' · ') || 'реквизиты не заполнены'}
                        </div>
                      </>
                    ) : (
                      <span className="muted">общие реквизиты</span>
                    )}
                  </td>
                  <td>{point.address || <span className="muted">—</span>}</td>
                  <td className="muted">{point.phone || '—'}</td>
                  <td className="muted">{formatDate(point.createdAt)}</td>
                  <td>
                    {point.active ? <Badge tone="green">работает</Badge> : <Badge>архив</Badge>}
                  </td>
                  {manage && (
                    <td className="actions">
                      <button
                        className="icon-btn"
                        onClick={() => setEditing(point)}
                        aria-label={`Изменить ${point.name}`}
                        title="Изменить"
                      >
                        <Icon name="edit" size={16} />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <PointForm
          point={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            void load()
            // Переключатель точек живёт в контексте — обновляем и его.
            void reload()
          }}
        />
      )}
    </div>
  )
}

interface PointFormState {
  name: string
  code: string
  address: string
  phone: string
  company: CompanyInfo
  active: boolean
}

function PointForm({
  point,
  onClose,
  onSaved,
}: {
  point: Point | null
  onClose: () => void
  onSaved: () => void
}) {
  const [form, setForm] = useState<PointFormState>({
    name: point?.name ?? '',
    code: point?.code ?? '',
    address: point?.address ?? '',
    phone: point?.phone ?? '',
    company: point?.company ?? emptyCompany(),
    active: point?.active ?? true,
  })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const set = (key: keyof PointFormState) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setForm((prev) => ({ ...prev, [key]: event.target.value }))

  const setCompany =
    (key: keyof CompanyInfo) => (event: React.ChangeEvent<HTMLInputElement>) =>
      setForm((prev) => ({
        ...prev,
        company: { ...prev.company, [key]: event.target.value },
      }))

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    if (!form.name.trim()) {
      setError('Укажите название точки')
      return
    }
    const companyFilled = Object.values(form.company).some((value) => value.trim() !== '')
    if (companyFilled && !form.company.name.trim()) {
      setError('Укажите название юридического лица')
      return
    }
    setBusy(true)
    try {
      const payload = {
        name: form.name,
        code: form.code,
        address: form.address,
        phone: form.phone,
        company: form.company,
        active: form.active,
      }
      if (point) await api.patch<Point>(`/points/${point.id}`, payload)
      else await api.post<Point>('/points', payload)
      onSaved()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={point ? 'Изменить точку' : 'Новая точка'} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="form-grid">
          <div className="form-grid-full">
            <Field label="Название">
              <Input value={form.name} onChange={set('name')} autoFocus placeholder="Точка на Ленина" />
            </Field>
          </div>
          <Field label="Код" hint="Короткое обозначение для документов">
            <Input value={form.code} onChange={set('code')} placeholder="ТЦ-01" />
          </Field>
          <Field label="Телефон">
            <Input value={form.phone} onChange={set('phone')} placeholder="+7 900 000-00-00" />
          </Field>
          <div className="form-grid-full">
            <Field label="Адрес">
              <Input value={form.address} onChange={set('address')} placeholder="г. Москва, ул. Ленина, 1" />
            </Field>
          </div>
          <div className="form-grid-full point-company-head">
            <div className="card-title">Юридическое лицо для чеков</div>
            <div className="hint-line">
              Реквизиты печатаются в чеках и товарных чеках этой точки. Если название не
              заполнено, используются общие реквизиты из «Настроек».
            </div>
          </div>
          <div className="form-grid-full">
            <Field label="Название юрлица">
              <Input
                value={form.company.name}
                onChange={setCompany('name')}
                placeholder="ИП Иванов И.И. или ООО «Ромашка»"
              />
            </Field>
          </div>
          <Field label="ИНН">
            <Input value={form.company.inn} onChange={setCompany('inn')} placeholder="7700000000" />
          </Field>
          <Field label="КПП">
            <Input value={form.company.kpp} onChange={setCompany('kpp')} placeholder="770001001" />
          </Field>
          <Field label="ОГРН / ОГРНИП">
            <Input
              value={form.company.ogrn}
              onChange={setCompany('ogrn')}
              placeholder="1157746000000"
            />
          </Field>
          <Field label="Телефон юрлица">
            <Input
              value={form.company.phone}
              onChange={setCompany('phone')}
              placeholder="+7 900 000-00-00"
            />
          </Field>
          <div className="form-grid-full">
            <Field label="Электронная почта">
              <Input
                type="email"
                value={form.company.email}
                onChange={setCompany('email')}
                placeholder="shop@example.ru"
              />
            </Field>
          </div>
          <div className="form-grid-full">
            <Field label="Юридический адрес">
              <Input
                value={form.company.address}
                onChange={setCompany('address')}
                placeholder="г. Москва, ул. Ленина, 1"
              />
            </Field>
          </div>
          {point && (
            <div className="form-grid-full">
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={form.active}
                  onChange={(event) => setForm((prev) => ({ ...prev, active: event.target.checked }))}
                />
                <span className="checkbox-text">
                  <span className="checkbox-title">Точка работает</span>
                  <span className="checkbox-hint">
                    Снимите галочку, чтобы убрать точку в архив. Архивировать можно только точку с
                    пустым складом — товар сначала перемещают или списывают.
                  </span>
                </span>
              </label>
            </div>
          )}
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
          <Button type="submit" icon="save" disabled={busy}>
            {busy ? 'Сохраняем…' : 'Сохранить'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
