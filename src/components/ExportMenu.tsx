import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icons'
import { cx } from './ui'

// Единое меню выгрузок: в основной панели остаётся только компактная кнопка
// со значком скачивания и стрелкой. Так экспорт не спорит с рабочими
// действиями на экранах продаж, документов, клиентов и каталога.
export interface ExportItem {
  id: string
  label: string
  busy?: boolean
  disabled?: boolean
  onClick: () => void
}

export function ExportMenu({ items }: { items: ExportItem[] }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (items.length === 0) return null

  return (
    <div className="export-menu" ref={rootRef}>
      <button
        type="button"
        className={cx('icon-btn', 'export-menu-trigger', open && 'export-menu-trigger-open')}
        onClick={() => setOpen((value) => !value)}
        aria-label="Экспорт в Excel"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Экспорт в Excel"
      >
        <Icon name="download" size={16} />
        <span className="export-menu-caret">
          <Icon name="chevron-down" size={13} />
        </span>
      </button>
      {open && (
        <div className="export-menu-pop" role="menu" aria-label="Экспорт в Excel">
          <div className="export-menu-title">Скачать в Excel</div>
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className="export-menu-item"
              disabled={item.disabled || item.busy}
              onClick={() => {
                setOpen(false)
                item.onClick()
              }}
            >
              <Icon name="download" size={16} />
              <span>{item.busy ? 'Готовим…' : item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
