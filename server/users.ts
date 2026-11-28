import type { DatabaseSync } from 'node:sqlite'
import { normalizePermissions } from '../shared/permissions.js'
import type { PublicUser, Role, UserPermissions } from '../shared/types.js'
import { nowIso, uid } from './util.js'

// Пользователи: запись в базе и «публичное» представление для браузера.
// Хеш пароля наружу не отдаётся никогда — PublicUser его не содержит.

export interface UserRecord {
  id: string
  login: string
  name: string
  password: string
  role: Role
  permissions: UserPermissions
  active: boolean
  createdAt: string
}

type Row = Record<string, unknown>

export function mapUserRow(row: Row): UserRecord {
  const role: Role = row.role === 'admin' ? 'admin' : 'user'
  return {
    id: String(row.id),
    login: String(row.login),
    name: String(row.name),
    password: String(row.password),
    role,
    permissions: normalizePermissions(parseJson(row.permissions)),
    active: Number(row.active) === 1,
    createdAt: String(row.created_at),
  }
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return {}
  try {
    return JSON.parse(value)
  } catch {
    return {}
  }
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    login: user.login,
    name: user.name,
    role: user.role,
    permissions: user.permissions,
    active: user.active,
    createdAt: user.createdAt,
  }
}

export function getUserById(db: DatabaseSync, id: string): UserRecord | null {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined
  return row ? mapUserRow(row) : null
}

export function getUserByLogin(db: DatabaseSync, login: string): UserRecord | null {
  const row = db.prepare('SELECT * FROM users WHERE login = ?').get(login) as Row | undefined
  return row ? mapUserRow(row) : null
}

export function listUsers(db: DatabaseSync): UserRecord[] {
  const rows = db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as Row[]
  return rows.map(mapUserRow)
}

export function countUsers(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }
  return Number(row.count)
}

// Сколько активных администраторов останется без указанного пользователя.
// Проверка не даёт запереть себя снаружи: последнего админа нельзя удалить
// или разжаловать.
export function countOtherAdmins(db: DatabaseSync, userId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND active = 1 AND id <> ?")
    .get(userId) as { count: number }
  return Number(row.count)
}

export interface CreateUserInput {
  login: string
  name: string
  passwordHash: string
  role: Role
  permissions: UserPermissions
}

export function insertUser(db: DatabaseSync, input: CreateUserInput): UserRecord {
  const id = uid()
  const createdAt = nowIso()
  db.prepare(
    `INSERT INTO users (id, login, name, password, role, permissions, active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run(
    id,
    input.login,
    input.name,
    input.passwordHash,
    input.role,
    JSON.stringify(input.permissions),
    createdAt,
  )
  return {
    id,
    login: input.login,
    name: input.name,
    password: input.passwordHash,
    role: input.role,
    permissions: input.permissions,
    active: true,
    createdAt,
  }
}

export interface UpdateUserInput {
  login?: string
  name?: string
  passwordHash?: string
  role?: Role
  permissions?: UserPermissions
  active?: boolean
}

export function updateUser(db: DatabaseSync, id: string, patch: UpdateUserInput): UserRecord | null {
  const current = getUserById(db, id)
  if (!current) return null
  const next: UserRecord = {
    ...current,
    login: patch.login ?? current.login,
    name: patch.name ?? current.name,
    password: patch.passwordHash ?? current.password,
    role: patch.role ?? current.role,
    permissions: patch.permissions ?? current.permissions,
    active: patch.active ?? current.active,
  }
  db.prepare(
    `UPDATE users SET login = ?, name = ?, password = ?, role = ?, permissions = ?, active = ?
     WHERE id = ?`,
  ).run(
    next.login,
    next.name,
    next.password,
    next.role,
    JSON.stringify(next.permissions),
    next.active ? 1 : 0,
    id,
  )
  return next
}

export function deleteUser(db: DatabaseSync, id: string): void {
  db.prepare('DELETE FROM users WHERE id = ?').run(id)
}
