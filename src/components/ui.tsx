import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  TextareaHTMLAttributes,
} from 'react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from './Icons'

// Мелкие элементы интерфейса: кнопки, поля, таблицы, модальные окна.
// Классы те же, что в SelfCRM (btn, input, card, badge), поэтому стили
// и привычки пользователя переносятся без переучивания.

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost' | 'outline'
  size?: 'sm' | 'md'
  icon?: IconName
}

export function Button({
  variant = 'primary',
  size = 'md',
  icon,
  className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button className={cx('btn', `btn-${variant}`, `btn-${size}`, className)} {...rest}>
      {icon && <Icon name={icon} size={size === 'sm' ? 16 : 18} />}
      {children}
    </button>
  )
}

export function Field({
  label,
  error,
  hint,
  children,
}: {
  label: string
  error?: string
  hint?: string
  children: ReactNode
}) {
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      {children}
      {error ? (
        <span className="field-error">{error}</span>
      ) : hint ? (
        <span className="field-hint">{hint}</span>
      ) : null}
    </div>
  )
}

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cx('input', className)} {...rest} />
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cx('input', 'textarea', className)} {...rest} />
}

export interface SelectOption {
  value: string
  label: string
  hint?: string
  disabled?: boolean
}

interface SelectProps {
  value: string
  onChange: (value: string) => void
  options: SelectOption[]
  placeholder?: string
  className?: string
  disabled?: boolean
  searchable?: boolean
  ariaLabel?: string
  id?: string
}

export function Select({
  value,
  onChange,
  options,
  placeholder = 'Выберите…',
  className,
  disabled,
  searchable,
  ariaLabel,
  id,
}: SelectProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  const [rect, setRect] = useState<{ top: number; left: number; width: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const selected = options.find((option) => option.value === value)
  const filtered = useMemo(() => {
    const text = query.trim().toLowerCase()
    if (!text) return options
    return options.filter(
      (option) =>
        option.label.toLowerCase().includes(text) ||
        (option.hint ?? '').toLowerCase().includes(text) ||
        option.value.toLowerCase().includes(text),
    )
  }, [options, query])

  function position() {
    const node = triggerRef.current
    if (!node) return
    const box = node.getBoundingClientRect()
    const maxWidth = Math.max(120, window.innerWidth - 16)
    const width = Math.min(Math.max(box.width, 220), maxWidth)
    const left = Math.min(Math.max(8, box.left), Math.max(8, window.innerWidth - width - 8))
    const below = window.innerHeight - box.bottom
    const estimated = Math.min(
      320,
      Math.max(90, filtered.length * 52 + (searchable ? 46 : 0) + 12),
    )
    setRect({
      top: below >= estimated + 8 ? box.bottom + 6 : Math.max(8, box.top - estimated - 6),
      left,
      width,
    })
  }

  useLayoutEffect(() => {
    if (!open) return
    position()
    // Позиция пересчитывается при прокрутке и изменении размера: меню
    // остаётся привязанным к кнопке, а не к странице.
    const update = () => position()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [open, filtered.length, searchable]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return
    setQuery('')
    const index = options.findIndex((option) => option.value === value)
    setHighlight(index >= 0 ? index : 0)
    window.setTimeout(() => searchable && searchRef.current?.focus(), 0)
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent) => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])

  useEffect(() => {
    if (!open) return
    const node = menuRef.current?.querySelector<HTMLElement>(
      `[data-option-index="${highlight}"]`,
    )
    node?.scrollIntoView({ block: 'nearest' })
  }, [highlight, open])

  function choose(option: SelectOption) {
    if (option.disabled) return
    onChange(option.value)
    setOpen(false)
    triggerRef.current?.focus()
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (disabled) return
    if (!open) {
      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Enter' ||
        event.key === ' '
      ) {
        event.preventDefault()
        setOpen(true)
      }
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false)
      triggerRef.current?.focus()
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setHighlight((index) => (filtered.length ? Math.min(index + 1, filtered.length - 1) : 0))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlight((index) => Math.max(0, index - 1))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const option = filtered[highlight]
      if (option) choose(option)
    }
  }

  return (
    <div className={cx('select', className)}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className={cx('select-trigger', open && 'select-trigger-open')}
        onClick={() => !disabled && setOpen((next) => !next)}
        onKeyDown={onKeyDown}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={selected?.label ?? placeholder}
      >
        <span className={cx('select-value', !selected && 'select-placeholder')}>
          {selected?.label ?? placeholder}
        </span>
        <Icon name="chevron-down" size={16} />
      </button>

      {open &&
        rect &&
        createPortal(
          <div
            ref={menuRef}
            className="select-menu"
            style={{ top: rect.top, left: rect.left, width: rect.width }}
            role="listbox"
            aria-label={ariaLabel}
            onKeyDown={onKeyDown}
          >
            {searchable && (
              <div className="select-search">
                <Icon name="search" size={16} />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value)
                    setHighlight(0)
                  }}
                  placeholder="Найти…"
                  aria-label="Поиск в списке"
                />
              </div>
            )}
            <div className="select-options">
              {filtered.length === 0 ? (
                <div className="select-empty">Ничего не найдено</div>
              ) : (
                filtered.map((option, index) => (
                  <button
                    key={option.value}
                    type="button"
                    data-option-index={index}
                    className={cx(
                      'select-option',
                      index === highlight && 'select-option-active',
                      option.value === value && 'select-option-selected',
                      option.disabled && 'select-option-disabled',
                    )}
                    onMouseEnter={() => setHighlight(index)}
                    onClick={() => choose(option)}
                    disabled={option.disabled}
                    role="option"
                    aria-selected={option.value === value}
                  >
                    <span className="select-option-text">
                      <span className="select-option-label">{option.label}</span>
                      {option.hint && <span className="select-option-hint">{option.hint}</span>}
                    </span>
                    {option.value === value && <Icon name="check" size={16} />}
                  </button>
                ))
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}

export type BadgeTone = 'neutral' | 'blue' | 'green' | 'red' | 'amber'

export function Badge({ tone = 'neutral', children }: { tone?: BadgeTone; children: ReactNode }) {
  return <span className={cx('badge', `badge-${tone}`)}>{children}</span>
}

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cx('card', className)}>{children}</div>
}

export function EmptyState({
  icon = 'box',
  title,
  description,
  action,
}: {
  icon?: IconName
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Icon name={icon} size={28} />
      </div>
      <div className="empty-title">{title}</div>
      {description && <div className="empty-desc">{description}</div>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  )
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  wide,
  scrollable,
}: {
  title: string
  onClose: () => void
  children: ReactNode
  // Кнопки в подвале остаются на месте, пока тело прокручивается: длинную
  // форму не приходится листать до конца, чтобы нажать «Сохранить».
  footer?: ReactNode
  wide?: boolean
  // Окно фиксированной высоты: заголовок и подвал не двигаются, скачет
  // только содержимое. Без флага модалка растёт по контенту, как раньше.
  scrollable?: boolean
}) {
  // Окно закрывается только явной кнопкой: случайный клик по затемнённому фону
  // или Esc не должны сбрасывать заполненную форму.
  return (
    <div className="modal-overlay">
      <div
        className={cx('modal', wide && 'modal-wide', scrollable && 'modal-scrollable')}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="modal-header">
          <div className="modal-title">{title}</div>
          <button className="icon-btn" onClick={onClose} aria-label="Закрыть">
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  )
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return <div className="error-note">{children}</div>
}

export function Loading({ text = 'Загрузка…' }: { text?: string }) {
  return <div className="loading">{text}</div>
}
