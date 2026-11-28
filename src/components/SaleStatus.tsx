import type { SaleStatus } from '../../shared/types.js'
import { Badge, type BadgeTone } from './ui'

// Одно место для подписей состояний заказа: журнал, оплата и предзаказы
// показывают одинаковые слова и цвета.

const STATUS: Record<SaleStatus, { label: string; tone: BadgeTone }> = {
  new: { label: 'Ждёт оплаты', tone: 'amber' },
  preorder: { label: 'Предзаказ', tone: 'blue' },
  paid: { label: 'Оплачен', tone: 'green' },
  cancelled: { label: 'Отменён', tone: 'red' },
}

export function SaleStatusBadge({ status }: { status: SaleStatus }) {
  const info = STATUS[status] ?? STATUS.new
  return <Badge tone={info.tone}>{info.label}</Badge>
}

export function saleStatusLabel(status: SaleStatus): string {
  return (STATUS[status] ?? STATUS.new).label
}
