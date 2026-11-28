import type { CompanyInfo, Point } from '../shared/types.js'

// Реквизиты для печати на конкретной точке. Юрлицо задаётся в карточке точки;
// если оно там не заполнено, используются общие реквизиты из «Настроек».
// Название — признак заполненности: без него печатать шапку нечем.
export function companyForPoint(
  company: CompanyInfo,
  points: Point[],
  pointId: string | null | undefined,
): CompanyInfo {
  const point = pointId ? points.find((item) => item.id === pointId) : undefined
  return point?.company.name ? point.company : company
}
