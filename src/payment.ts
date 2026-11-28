import type { PaymentMethod, Sale } from '../shared/types.js'

export interface PaidMethod {
  method: PaymentMethod
  amount: number
}

// Заказ можно оплатить частями: часть наличными, часть картой. Журнал
// продаж показывает все способы, которыми реально приняты деньги.
export function paidMethods(
  sale: Pick<Sale, 'paidCash' | 'paidCard'>,
): PaidMethod[] {
  const methods: PaidMethod[] = []
  if (sale.paidCash > 0) methods.push({ method: 'cash', amount: sale.paidCash })
  if (sale.paidCard > 0) methods.push({ method: 'card', amount: sale.paidCard })
  return methods
}
