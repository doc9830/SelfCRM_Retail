import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ImportJob, ImportJobDetail, ImportRow, ImportType } from '../../shared/types.js'
import { formatDateTime } from '../../shared/format.js'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { Icon } from '../components/Icons'
import { Badge, Button, Card, EmptyState, ErrorNote, Field, Input, Loading, cx } from '../components/ui'

// Импорт данных: файл сначала проверяется целиком и показывается в
// предпросмотре. В базу он попадает только после кнопки «Применить».
// Экран не показывает содержимое applied-заданий: строки после успеха
// удаляются, а история хранит только итог.

const TYPE_LABEL: Record<ImportType, string> = {
  products: 'Товары',
  customers: 'Клиенты',
  stock: 'Остатки',
}

const TYPE_HINT: Record<ImportType, string> = {
  products: 'Наименование и цена обязательны; нужен артикул или штрихкод. Существующие товары обновляются по артикулу, затем по штрихкоду.',
  customers: 'Нужно имя или телефон. Клиент с тем же телефоном обновляется, а не создаётся заново.',
  stock: 'Артикул или штрихкод и целое количество. Применяется к текущей торговой точке документом корректировки.',
}

const COLUMNS: Record<ImportType, Array<{ key: string; label: string }>> = {
  products: [
    { key: 'name', label: 'Наименование' },
    { key: 'sku', label: 'Артикул' },
    { key: 'barcode', label: 'Штрихкод' },
    { key: 'unit', label: 'Ед.' },
    { key: 'price', label: 'Цена' },
    { key: 'cost', label: 'Закупка' },
    { key: 'min_stock', label: 'Мин. остаток' },
    { key: 'kind', label: 'Тип' },
  ],
  customers: [
    { key: 'name', label: 'Имя' },
    { key: 'phone', label: 'Телефон' },
    { key: 'email', label: 'Email' },
    { key: 'address', label: 'Адрес' },
    { key: 'note', label: 'Заметка' },
  ],
  stock: [
    { key: 'sku', label: 'Артикул' },
    { key: 'barcode', label: 'Штрихкод' },
    { key: 'quantity', label: 'Количество' },
  ],
}

const STATUS_LABEL: Record<ImportJob['status'], string> = {
  preview: 'Проверен',
  applied: 'Применён',
  failed: 'Ошибка',
}

const STATUS_TONE: Record<ImportJob['status'], 'neutral' | 'blue' | 'green' | 'red' | 'amber'> = {
  preview: 'blue',
  applied: 'green',
  failed: 'red',
}

function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`
}

export function ImportData() {
  const { can } = useApp()
  const allowedTypes = useMemo(
    () =>
      (['products', 'customers', 'stock'] as ImportType[]).filter((type) =>
        type === 'products'
          ? can('catalogManage')
          : type === 'customers'
            ? can('customersManage')
            : can('stockAdjust'),
      ),
    [can],
  )
  const [active, setActive] = useState<ImportType>(() => allowedTypes[0] ?? 'products')
  const [file, setFile] = useState<File | null>(null)
  const [fileKey, setFileKey] = useState(0)
  const [preview, setPreview] = useState<ImportJobDetail | null>(null)
  const [history, setHistory] = useState<ImportJob[]>([])
  const [historyLoading, setHistoryLoading] = useState(true)
  const [historyError, setHistoryError] = useState('')
  const [busy, setBusy] = useState<'template' | 'preview' | 'apply' | null>(null)
  const [error, setError] = useState('')
  const [result, setResult] = useState('')

  const allowedKey = allowedTypes.join(',')

  useEffect(() => {
    if (!allowedTypes.includes(active) && allowedTypes[0]) setActive(allowedTypes[0])
  }, [allowedKey, active]) // eslint-disable-line react-hooks/exhaustive-deps

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true)
    try {
      const items = await api.get<ImportJob[]>('/imports', { query: { limit: 50 } })
      setHistory(items)
      setHistoryError('')
    } catch (caught) {
      setHistoryError(errorText(caught))
    } finally {
      setHistoryLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadHistory()
  }, [loadHistory])

  function selectType(type: ImportType) {
    if (type === active) return
    setActive(type)
    setFile(null)
    setFileKey((value) => value + 1)
    setPreview(null)
    setResult('')
    setError('')
  }

  function chooseFile(next: File | null) {
    setFile(next)
    setPreview(null)
    setResult('')
    setError('')
  }

  async function downloadTemplate() {
    setBusy('template')
    setError('')
    try {
      await api.download(
        '/imports/template',
        { query: { type: active } },
        `import-${active}-template.csv`,
      )
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(null)
    }
  }

  async function checkFile() {
    if (!file) return
    setBusy('preview')
    setError('')
    setResult('')
    try {
      const job = await api.upload<ImportJobDetail>('/imports/preview', file, {
        query: { type: active, filename: file.name },
      })
      setPreview(job)
      await loadHistory()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(null)
    }
  }

  async function applyPreview() {
    if (!preview || preview.errors > 0 || preview.status !== 'preview') return
    setBusy('apply')
    setError('')
    try {
      const job = await api.post<ImportJobDetail>(`/imports/${preview.id}/apply`)
      setPreview(job)
      setResult(job.summary || 'Импорт применён')
      setFile(null)
      setFileKey((value) => value + 1)
      await loadHistory()
    } catch (caught) {
      setError(errorText(caught))
      try {
        setPreview(await api.get<ImportJobDetail>(`/imports/${preview.id}`))
      } catch {
        // Если задание уже нельзя прочитать, оставляем предпросмотр как был.
      }
      await loadHistory()
    } finally {
      setBusy(null)
    }
  }

  const columns = COLUMNS[active]

  return (
    <div className="section import-screen">
      <div className="section-head">
        <div>
          <div className="section-title">Импорт данных</div>
          <div className="hint-line">
            CSV или XLSX до 10 МБ и 10 000 строк. Файл сначала проверяется, затем применяется.
          </div>
        </div>
        <div className="toolbar">
          <Button
            variant="outline"
            icon="download"
            disabled={busy !== null}
            onClick={() => void downloadTemplate()}
          >
            {busy === 'template' ? 'Готовим…' : 'Скачать шаблон'}
          </Button>
        </div>
      </div>

      <div className="segmented import-tabs" role="tablist" aria-label="Тип импорта">
        {allowedTypes.map((type) => (
          <button
            key={type}
            type="button"
            role="tab"
            aria-selected={type === active}
            className={cx('segmented-item', type === active && 'segmented-item-active')}
            onClick={() => selectType(type)}
          >
            {TYPE_LABEL[type]}
          </button>
        ))}
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}

      <div className="import-grid">
        <Card className="import-main">
          <div className="import-card-head">
            <div>
              <div className="import-card-title">Файл для импорта: {TYPE_LABEL[active]}</div>
              <div className="hint-line">{TYPE_HINT[active]}</div>
            </div>
          </div>

          <div className="import-upload">
            <Field
              label="Файл .csv или .xlsx"
              hint={
                active === 'stock'
                  ? 'Количество — фактический остаток на текущей точке. Если всё совпадает, документ не создаётся.'
                  : 'Заголовки можно брать из шаблона или использовать привычные названия столбцов.'
              }
            >
              <Input
                key={fileKey}
                className="import-file-input"
                type="file"
                accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                onChange={(event) => chooseFile(event.target.files?.[0] ?? null)}
              />
            </Field>
            <div className="toolbar import-upload-actions">
              <Button
                icon="upload"
                disabled={!file || busy !== null}
                onClick={() => void checkFile()}
              >
                {busy === 'preview' ? 'Проверяем…' : 'Загрузить и проверить'}
              </Button>
              {file && (
                <span className="import-file-name">
                  {file.name} · {fileSize(file.size)}
                </span>
              )}
            </div>
          </div>

          {busy === 'preview' && <Loading text="Читаем файл и проверяем строки…" />}

          {preview && (
            <>
              <div className="import-stats">
                <div className="import-stat">
                  <span className="import-stat-label">Всего строк</span>
                  <span className="import-stat-value">{preview.total}</span>
                </div>
                <div className="import-stat import-stat-valid">
                  <span className="import-stat-label">Без ошибок</span>
                  <span className="import-stat-value">{preview.valid}</span>
                </div>
                <div className={cx('import-stat', preview.errors > 0 && 'import-stat-error')}>
                  <span className="import-stat-label">Ошибок</span>
                  <span className="import-stat-value">{preview.errors}</span>
                </div>
              </div>

              <div className="import-apply-row">
                <Button
                  icon="check"
                  disabled={
                    busy !== null ||
                    preview.errors > 0 ||
                    preview.status !== 'preview' ||
                    preview.total === 0
                  }
                  onClick={() => void applyPreview()}
                >
                  {busy === 'apply' ? 'Применяем…' : 'Применить'}
                </Button>
                <span className="hint-line">
                  {preview.status === 'applied'
                    ? `Импорт применён ${preview.appliedAt ? formatDateTime(preview.appliedAt) : ''}`
                    : preview.errors > 0
                      ? 'Исправьте ошибки в файле и загрузите его снова.'
                      : 'Проверка пройдена — можно применить.'}
                </span>
              </div>

              {preview.errors > 0 && (
                <ErrorNote>
                  В файле есть ошибки. Применение заблокировано, данные не изменены.
                </ErrorNote>
              )}

              {preview.rows.length > 0 && (
                <>
                  <div className="import-table-title">
                    Предпросмотр{preview.total > preview.rows.length ? ` · первые ${preview.rows.length} строк` : ''}
                  </div>
                  <PreviewTable type={active} rows={preview.rows} columns={columns} />
                </>
              )}
            </>
          )}

          {result && (
            <div className="import-result">
              <Icon name="check" size={18} />
              <span>{result}</span>
            </div>
          )}
        </Card>

        <Card className="import-history">
          <div className="import-card-head import-history-head">
            <div>
              <div className="import-card-title">История импортов</div>
              <div className="hint-line">Последние 50 проверок и применений.</div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              icon="refresh"
              disabled={historyLoading}
              onClick={() => void loadHistory()}
            >
              Обновить
            </Button>
          </div>

          {historyError && <ErrorNote>{historyError}</ErrorNote>}
          {historyLoading ? (
            <Loading />
          ) : history.length === 0 ? (
            <EmptyState
              icon="upload"
              title="Импортов пока нет"
              description="Скачайте шаблон, заполните его и загрузите файл — проверка появится здесь."
            />
          ) : (
            <div className="import-table-wrap import-history-table">
              <table className="table">
                <thead>
                  <tr>
                    <th>Дата</th>
                    <th>Тип</th>
                    <th>Файл</th>
                    <th>Статус</th>
                    <th className="num">Строк</th>
                    <th>Итог</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((job) => (
                    <tr key={job.id}>
                      <td className="nowrap">{formatDateTime(job.createdAt)}</td>
                      <td>{TYPE_LABEL[job.type]}</td>
                      <td className="import-history-file" title={job.filename}>
                        {job.filename}
                      </td>
                      <td>
                        <Badge tone={STATUS_TONE[job.status]}>{STATUS_LABEL[job.status]}</Badge>
                      </td>
                      <td className="num">
                        {job.valid}/{job.total}
                        {job.errors > 0 && <span className="import-history-errors"> · {job.errors} ош.</span>}
                      </td>
                      <td className="import-history-summary">{job.summary || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </div>
  )
}

function PreviewTable({
  type,
  rows,
  columns,
}: {
  type: ImportType
  rows: ImportRow[]
  columns: Array<{ key: string; label: string }>
}) {
  return (
    <div className="import-table-wrap">
      <table className="table import-table">
        <thead>
          <tr>
            <th>Строка</th>
            {columns.map((column) => (
              <th key={column.key}>{column.label}</th>
            ))}
            <th>Ошибка</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.rowNumber} className={cx(row.error && 'import-row-error')}>
              <td className="num">{row.rowNumber}</td>
              {columns.map((column) => (
                <td key={column.key} title={row.data[column.key] ?? ''}>
                  {row.data[column.key] ?? '—'}
                </td>
              ))}
              <td className="import-error">{row.error || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {type === 'stock' && (
        <div className="hint-line import-table-note">
          Количество в файле — это фактический остаток, а не прибавка к текущему.
        </div>
      )}
    </div>
  )
}
