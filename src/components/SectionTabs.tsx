import type { RouteName } from '../router'
import { routeHref } from '../router'
import { cx } from './ui'

// Вкладки внутри раздела. Меню не разрастается: «Журнал кассы» живёт в
// «Кассе», перемещения — в «Каталоге и складе», отчёты — в «Документах».
// Ссылки настоящие (hash), поэтому вкладку можно открыть в новой вкладке
// браузера, а адрес остаётся прежним для закладок.
export interface SectionTabItem {
  name: RouteName
  label: string
}

export function SectionTabs({
  items,
  active,
  label = 'Разделы',
}: {
  items: SectionTabItem[]
  active: RouteName
  label?: string
}) {
  // Одна вкладка — это просто заголовок: полоска переключателя тут лишняя.
  if (items.length <= 1) {
    return <div className="section-title">{items[0]?.label ?? label}</div>
  }

  return (
    <div className="section-tabs">
      <div className="segmented" role="tablist" aria-label={label}>
        {items.map((item) => (
          <a
            key={item.name}
            role="tab"
            aria-selected={item.name === active}
            className={cx('segmented-item', item.name === active && 'segmented-item-active')}
            href={routeHref({ name: item.name, id: null })}
          >
            {item.label}
          </a>
        ))}
      </div>
    </div>
  )
}
