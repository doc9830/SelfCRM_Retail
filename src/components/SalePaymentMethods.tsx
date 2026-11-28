import { money } from '../../shared/format.js'
import type { Sale } from '../../shared/types.js'
import { paidMethods } from '../payment'
import { Icon } from './Icons'

// Компактный статус оплаты для журнала продаж: купюра — наличные,
// карта — безнал. Если клиент платил двумя способами, видны оба значка.
export function SalePaymentMethods({
  sale,
}: {
  sale: Pick<Sale, 'paidCash' | 'paidCard' | 'paidTotal'>
}) {
  const methods = paidMethods(sale)
  if (sale.paidTotal <= 0) return <span className="muted">—</span>
  if (methods.length === 0) {
    return (
      <span className="muted" title="Способ оплаты не указан">
        ?
      </span>
    )
  }

  return (
    <span className="sale-payment-methods">
      {methods.map(({ method, amount }) => {
        const label = method === 'cash' ? 'Наличные' : 'Карта'
        const title = `${label}: ${money(amount)}`
        return (
          <span
            key={method}
            className={`sale-payment-method sale-payment-method-${method}`}
            title={title}
            aria-label={title}
            role="img"
          >
            <Icon name={method} size={15} />
          </span>
        )
      })}
    </span>
  )
}
