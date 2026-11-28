import type { DatabaseSync } from 'node:sqlite'
import { ADMIN_PERMISSIONS } from '../shared/permissions.js'
import { emptyCompany } from '../shared/types.js'
import type { CompanyInfo } from '../shared/types.js'
import { hashPassword, validateLogin, validatePassword } from './auth.js'
import { transaction } from './db.js'
import { countUsers, insertUser, type UserRecord } from './users.js'
import { createPoint, setCompany } from './store.js'
import { HttpError, badRequest, requireString } from './util.js'

// Первичная установка: администратор, первая торговая точка (со складом)
// и реквизиты организации. Вызывается из трёх мест — веб-мастера, командной
// строки контейнера и переменных окружения, поэтому правила одни и те же.

export interface SetupInput {
  adminName: string
  adminLogin: string
  adminPassword: string
  pointName: string
  pointCode?: string
  pointAddress?: string
  pointPhone?: string
  company?: Partial<CompanyInfo>
}

export function isInitialized(db: DatabaseSync): boolean {
  return countUsers(db) > 0
}

export function runSetup(db: DatabaseSync, input: SetupInput): UserRecord {
  if (isInitialized(db)) {
    throw new HttpError(409, 'Система уже настроена: войдите под администратором')
  }
  const adminName = requireString(input.adminName, 'Имя администратора', 100)
  const login = validateLogin(input.adminLogin)
  const password = validatePassword(input.adminPassword)
  const pointName = requireString(input.pointName, 'Название торговой точки', 100)

  const admin = transaction(db, () => {
    const user = insertUser(db, {
      login,
      name: adminName,
      passwordHash: hashPassword(password),
      role: 'admin',
      permissions: ADMIN_PERMISSIONS,
    })
    createPoint(db, {
      name: pointName,
      code: (input.pointCode ?? '').trim().slice(0, 30),
      address: (input.pointAddress ?? '').trim().slice(0, 300),
      phone: (input.pointPhone ?? '').trim().slice(0, 40),
    })
    const company: CompanyInfo = {
      ...emptyCompany(),
      ...(input.company ?? {}),
    }
    setCompany(db, company)
    return user
  })
  return admin
}

// Установка без вопросов: docker run -e SELCRM_ADMIN_LOGIN=... -e SELCRM_ADMIN_PASSWORD=...
// Если пароль не задан, установка остаётся веб-мастеру в браузере.
export function setupFromEnv(db: DatabaseSync, env: NodeJS.ProcessEnv): UserRecord | null {
  if (isInitialized(db)) return null
  const login = env.SELCRM_ADMIN_LOGIN?.trim()
  const password = env.SELCRM_ADMIN_PASSWORD
  if (!login || !password) return null
  return runSetup(db, {
    adminLogin: login,
    adminPassword: password,
    adminName: env.SELCRM_ADMIN_NAME?.trim() || 'Администратор',
    pointName: env.SELCRM_POINT_NAME?.trim() || 'Основная точка',
    pointCode: env.SELCRM_POINT_CODE?.trim() || '',
    pointAddress: env.SELCRM_POINT_ADDRESS?.trim() || '',
    company: {
      name: env.SELCRM_COMPANY_NAME?.trim() || '',
      inn: env.SELCRM_COMPANY_INN?.trim() || '',
      address: env.SELCRM_COMPANY_ADDRESS?.trim() || '',
      phone: env.SELCRM_COMPANY_PHONE?.trim() || '',
    },
  })
}

// Проверка входных данных веб-мастера до создания записей: пустая форма
// должна вернуть понятную ошибку, а не «неверный логин» на середине.
export function validateSetupInput(body: Record<string, unknown>): SetupInput {
  const value = (key: string): string => (typeof body[key] === 'string' ? (body[key] as string) : '')
  const adminPassword = value('adminPassword')
  const repeat = value('adminPasswordRepeat')
  if (repeat && repeat !== adminPassword) throw badRequest('Пароли не совпадают')
  return {
    adminName: value('adminName'),
    adminLogin: value('adminLogin'),
    adminPassword,
    pointName: value('pointName'),
    pointCode: value('pointCode'),
    pointAddress: value('pointAddress'),
    pointPhone: value('pointPhone'),
    company: {
      name: value('companyName'),
      inn: value('companyInn'),
      address: value('companyAddress'),
      phone: value('companyPhone'),
    },
  }
}
