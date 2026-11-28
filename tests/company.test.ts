import { describe, expect, it } from 'vitest'
import { companyForPoint } from '../src/company.js'
import { emptyCompany, type CompanyInfo, type Point } from '../shared/types.js'

// Чек печатает юрлицо своей точки. Общие реквизиты — только запасной
// вариант, чтобы старые точки без юрлица не остались с пустой шапкой.

function makePoint(id: string, company: CompanyInfo): Point {
  return {
    id,
    name: `Точка ${id}`,
    code: id,
    address: '',
    phone: '',
    company,
    active: true,
    warehouseId: `warehouse-${id}`,
    createdAt: '2026-11-03T00:00:00.000Z',
  }
}

const general: CompanyInfo = {
  ...emptyCompany(),
  name: 'ИП Общий',
  inn: '500000000001',
  phone: '+7 900 000-00-00',
}

const pointCompany: CompanyInfo = {
  ...emptyCompany(),
  name: 'ООО «Точка»',
  inn: '507700256163',
  address: 'г. Серпухов',
}

describe('юрлицо для чека', () => {
  it('берёт реквизиты точки, если они заполнены', () => {
    const points = [makePoint('a', pointCompany)]
    expect(companyForPoint(general, points, 'a')).toEqual(pointCompany)
  })

  it('использует общие реквизиты, если у точки юрлицо не задано', () => {
    const points = [makePoint('b', emptyCompany())]
    expect(companyForPoint(general, points, 'b')).toBe(general)
  })

  it('использует общие реквизиты для чека без точки', () => {
    expect(companyForPoint(general, [makePoint('a', pointCompany)], null)).toBe(general)
  })
})
