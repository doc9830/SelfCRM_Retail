import { useCallback, useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDate, plural } from '../../shared/format.js'
import type { PointScope, PublicUser } from '../../shared/types.js'
import { Badge, Button, Card, EmptyState, ErrorNote, Loading, Modal } from '../components/ui'
import { Icon } from '../components/Icons'
import { UserForm } from './UserForm'

// Пользователи. Раздел доступен только администратору — сервер это проверяет.
// Права выдаются галочками по группам и готовыми наборами: продавец,
// кладовщик, управляющий. Список точек — часть тех же прав.

export function Users() {
  const { points } = useApp()
  const [users, setUsers] = useState<PublicUser[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<PublicUser | 'new' | null>(null)
  const [removing, setRemoving] = useState<PublicUser | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setUsers(await api.get<PublicUser[]>('/users'))
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Куда назначен пользователь: «все точки» или перечисление названий.
  function scopeLabel(scope: PointScope): string {
    if (scope === 'all') return 'Все точки'
    const names = scope
      .map((id) => points.find((point) => point.id === id)?.name)
      .filter((name): name is string => Boolean(name))
    return names.length > 0 ? names.join(', ') : 'Точки не назначены'
  }

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <div className="section-title">Пользователи</div>
          <div className="hint-line">
            {users.length} {plural(users.length, 'сотрудник', 'сотрудника', 'сотрудников')} · пароли
            хранятся в виде хеша, показать их нельзя
          </div>
        </div>
        <div className="toolbar">
          <Button icon="plus" onClick={() => setEditing('new')}>
            Новый пользователь
          </Button>
        </div>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}

      {loading ? (
        <Loading />
      ) : users.length === 0 ? (
        <Card>
          <EmptyState icon="users" title="Пользователей нет" description="Создайте первую учётную запись." />
        </Card>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Сотрудник</th>
                <th>Роль</th>
                <th>Точки</th>
                <th>Создан</th>
                <th>Статус</th>
                <th className="actions" />
              </tr>
            </thead>
            <tbody>
              {users.map((user) => (
                <tr key={user.id} className={user.active ? undefined : 'row-archived'}>
                  <td>
                    <div className="cell-title">{user.name}</div>
                    <div className="cell-sub">{user.login}</div>
                  </td>
                  <td>
                    {user.role === 'admin' ? (
                      <Badge tone="blue">администратор</Badge>
                    ) : (
                      <Badge>сотрудник</Badge>
                    )}
                  </td>
                  <td className="muted">{scopeLabel(user.permissions.points)}</td>
                  <td className="muted">{formatDate(user.createdAt)}</td>
                  <td>
                    {user.active ? <Badge tone="green">активен</Badge> : <Badge tone="red">заблокирован</Badge>}
                  </td>
                  <td className="actions">
                    <button
                      className="icon-btn"
                      onClick={() => setEditing(user)}
                      aria-label={`Изменить ${user.name}`}
                      title="Изменить"
                    >
                      <Icon name="edit" size={16} />
                    </button>
                    <button
                      className="icon-btn"
                      onClick={() => setRemoving(user)}
                      aria-label={`Удалить ${user.name}`}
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

      {editing && (
        <UserForm
          user={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            void load()
          }}
        />
      )}

      {removing && (
        <DeleteUser
          user={removing}
          onClose={() => setRemoving(null)}
          onRemoved={() => {
            setRemoving(null)
            void load()
          }}
        />
      )}
    </div>
  )
}

// Удаление необратимо: история документов остаётся, но автор в ней хранится
// отдельно, поэтому список сотрудников очищается без потери накладных.
function DeleteUser({
  user,
  onClose,
  onRemoved,
}: {
  user: PublicUser
  onClose: () => void
  onRemoved: () => void
}) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function remove() {
    setError('')
    setBusy(true)
    try {
      await api.delete(`/users/${user.id}`)
      onRemoved()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="Удалить пользователя" onClose={onClose}>
      <div className="hint-line">
        Учётная запись <strong>{user.name}</strong> ({user.login}) будет удалена, активные сессии
        закроются. Документы, которые он проводил, останутся в журнале.
      </div>
      {error && (
        <div style={{ marginTop: 12 }}>
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}
      <div className="form-actions">
        <Button variant="ghost" onClick={onClose}>
          Отмена
        </Button>
        <Button variant="danger" icon="trash" onClick={() => void remove()} disabled={busy}>
          {busy ? 'Удаляем…' : 'Удалить'}
        </Button>
      </div>
    </Modal>
  )
}
