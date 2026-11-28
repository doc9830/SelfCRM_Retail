import { Icon } from './Icons'

// Переключатель страниц под таблицей. Кнопки остаются на месте и просто
// становятся неактивными на первой и последней странице.
export function Pagination({
  page,
  pageCount,
  from,
  to,
  total,
  onChange,
}: {
  page: number
  pageCount: number
  from: number
  to: number
  total: number
  onChange: (page: number) => void
}) {
  return (
    <nav className="pagination" aria-label="Страницы журнала продаж">
      <span className="pagination-info">
        Показано {from}–{to} из {total}
      </span>
      <div className="pagination-controls">
        <button
          type="button"
          className="btn btn-outline btn-sm"
          onClick={() => onChange(page - 1)}
          disabled={page <= 1}
          aria-label="Предыдущая страница"
        >
          <Icon name="chevron-left" size={16} />
          Назад
        </button>
        <span className="pagination-page" aria-live="polite">
          Страница {page} из {pageCount}
        </span>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          onClick={() => onChange(page + 1)}
          disabled={page >= pageCount}
          aria-label="Следующая страница"
        >
          Вперёд
          <Icon name="chevron-right" size={16} />
        </button>
      </div>
    </nav>
  )
}
