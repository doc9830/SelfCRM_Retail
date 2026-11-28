import { Icon } from './Icons'

// Шапка экранов входа и мастера установки: знак, название, подпись.
export function AuthBrand({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="auth-brand">
      <span className="brand-mark">
        <Icon name="warehouse" size={20} />
      </span>
      <div>
        <div className="auth-title">{title}</div>
        {subtitle && <div className="auth-sub">{subtitle}</div>}
      </div>
    </div>
  )
}
