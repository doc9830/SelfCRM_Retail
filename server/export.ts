import type { DatabaseSync } from 'node:sqlite'
import { DOCUMENT_TYPES, DOCUMENT_TYPE_LABEL } from '../shared/documents.js'
import {
  formatDate,
  formatDateTime,
  money,
  plural,
  qty as formatQty,
  round2,
} from '../shared/format.js'
import type {
  CashJournalEntry,
  CashJournalSummary,
  Customer,
  PeriodReport,
  PointStats,
  Product,
  Sale,
  SaleDetail,
  SaleStatus,
  StockDocument,
  StockRow,
} from '../shared/types.js'
import { getSale } from './sales.js'

// Экспорт в Excel. Отдельной библиотеки для BIFF-файлов в проекте нет,
// поэтому формируется HTML-таблица с MIME-типом Excel: её открывают Excel,
// LibreOffice и «МойОфис», а данные и суммы остаются настоящими числами.
// Файл получает расширение .xls — это привычный формат для бухгалтерии.
//
// Оформление повторяет интерфейс CRM: синяя шапка, карточки показателей,
// сгруппированные заголовки, объединённые строки разделов и итогов.

export const EXPORT_RESOURCES = [
  'sales',
  'orders',
  'stats',
  'stock',
  'documents',
  'products',
  'customers',
  // Отчёт за период и журнал кассы: те же данные, что видит интерфейс,
  // выгружаются в Excel для бухгалтерии.
  'period',
  'cash-journal',
] as const

export type ExportResource = (typeof EXPORT_RESOURCES)[number]

export function isExportResource(value: unknown): value is ExportResource {
  return typeof value === 'string' && (EXPORT_RESOURCES as readonly string[]).includes(value)
}

export type ExportValue = string | number | null | undefined
export type ExportAlign = 'left' | 'right' | 'center'
export type ExportTone = 'muted' | 'strong' | 'success' | 'warning' | 'danger' | 'primary'
export type ExportFormat = 'money' | 'int' | 'qty'

// Ячейка может быть простым значением или объектом с оформлением.
// Число остаётся числом, чтобы в Excel работали суммы и автофильтры.
export interface ExportCell {
  value: ExportValue
  colspan?: number
  align?: ExportAlign
  tone?: ExportTone
  format?: ExportFormat
}

export type ExportCellInput = ExportValue | ExportCell

export interface ExportGroupRow {
  kind: 'group'
  title: string
  note?: string
}

export interface ExportTotalRow {
  kind: 'total'
  label: string
  values?: ExportCellInput[]
  note?: string
}

export interface ExportNoteRow {
  kind: 'note'
  label?: string
  text: string
  tone?: 'info' | 'warning' | 'summary'
}

export interface ExportSpacerRow {
  kind: 'spacer'
}

export type ExportRow =
  | ExportCellInput[]
  | ExportGroupRow
  | ExportTotalRow
  | ExportNoteRow
  | ExportSpacerRow

export interface ExportColumn {
  label: string
  width?: number
  align?: ExportAlign
  format?: ExportFormat
}

export interface ExportHeaderGroup {
  label: string
  span: number
}

export interface ExportSummaryItem {
  label: string
  value: ExportValue
  hint?: string
  tone?: 'primary' | 'success' | 'warning' | 'danger' | 'neutral'
  format?: ExportFormat
}

export interface ExportTable {
  title: string
  subtitle?: string
  summary?: ExportSummaryItem[]
  headerGroups?: ExportHeaderGroup[]
  columns: ExportColumn[]
  rows: ExportRow[]
}

const SALE_STATUS_LABEL: Record<SaleStatus, string> = {
  new: 'Не оплачен',
  preorder: 'Предзаказ',
  paid: 'Проведён',
  cancelled: 'Отменён',
}

const SALE_STATUS_TONE: Record<SaleStatus, ExportTone> = {
  new: 'warning',
  preorder: 'warning',
  paid: 'success',
  cancelled: 'muted',
}

// Цвета дублируются в CSS-классах и в legacy-атрибутах bgcolor/color:
// Excel читает классы и mso-number-format, а LibreOffice Calc при импорте
// HTML понимает только старые атрибуты таблицы. Так выгрузка выглядит
// одинаково аккуратно в обеих программах.
const TONE_BG: Record<ExportTone, string> = {
  muted: '#ffffff',
  strong: '#ffffff',
  success: '#f0fdf4',
  warning: '#fffbeb',
  danger: '#fef2f2',
  primary: '#eff6ff',
}

const TONE_FG: Record<ExportTone, string> = {
  muted: '#9ca3af',
  strong: '#111827',
  success: '#15803d',
  warning: '#b45309',
  danger: '#b91c1c',
  primary: '#1d4ed8',
}

const SUMMARY_BG: Record<NonNullable<ExportSummaryItem['tone']>, string> = {
  primary: '#eff6ff',
  success: '#f0fdf4',
  warning: '#fffbeb',
  danger: '#fef2f2',
  neutral: '#fafafb',
}

const SUMMARY_FG: Record<NonNullable<ExportSummaryItem['tone']>, string> = {
  primary: '#1d4ed8',
  success: '#15803d',
  warning: '#b45309',
  danger: '#b91c1c',
  neutral: '#111827',
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeText(value: string): string {
  // Формулы Excel начинаются с =, +, - или @. Апостроф оставляет текст
  // текстом и не меняет внешний вид ячейки.
  return /^\s*[=+\-@]/.test(value) ? `'${value}` : value
}

function isExportCell(value: ExportCellInput): value is ExportCell {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'value' in value
}

function numberText(value: number, format?: ExportFormat): string {
  if (!Number.isFinite(value)) return ''
  if (format === 'money') return value.toFixed(2)
  if (format === 'int') return String(Math.round(value))
  return String(value)
}

function renderCell(
  input: ExportCellInput,
  column: ExportColumn | undefined,
  alternate: boolean,
  options: { bg?: string; bold?: boolean } = {},
  physicalSpan = 0,
): string {
  const cell: ExportCell = isExportCell(input) ? input : { value: input }
  const format = cell.format ?? column?.format
  const align = cell.align ?? column?.align ?? (typeof cell.value === 'number' ? 'right' : 'left')
  const classes = ['cell', `align-${align}`]
  const isNumber = typeof cell.value === 'number' && Number.isFinite(cell.value)
  if (isNumber) classes.push('num')
  if (format) classes.push(`fmt-${format}`)
  if (cell.tone) classes.push(`tone-${cell.tone}`)
  if (alternate) classes.push('alt')

  let content = ''
  if (cell.value !== null && cell.value !== undefined && cell.value !== '') {
    content = isNumber
      ? numberText(cell.value as number, format)
      : escapeHtml(safeText(String(cell.value)))
    if (cell.tone) {
      const bold = cell.tone !== 'muted' ? '<b>' : ''
      const boldEnd = cell.tone !== 'muted' ? '</b>' : ''
      content = `<font color="${TONE_FG[cell.tone]}">${bold}${content}${boldEnd}</font>`
    }
    // Неразрывные пробелы дают отступы: LibreOffice Calc при импорте HTML
    // игнорирует CSS padding и иначе «склеивает» соседние текстовые ячейки.
    // На числа это не влияет — они остаются числами.
    if (!isNumber) content = `&nbsp;${content}&nbsp;`
    if (options.bold) content = `<b>${content}</b>`
  }

  const bg = options.bg ?? (cell.tone ? TONE_BG[cell.tone] : alternate ? '#fbfcfe' : '#ffffff')
  const span = Math.max(physicalSpan, cell.colspan ?? 0)
  const colspan = span > 1 ? ` colspan="${span}"` : ''
  const nowrap = isNumber ? ' nowrap' : ''
  return `<td class="${classes.join(' ')}"${colspan}${nowrap} align="${align}" valign="top" bgcolor="${bg}">${content}</td>`
}

function summaryValue(item: ExportSummaryItem): string {
  if (item.value === null || item.value === undefined || item.value === '') return '—'
  if (typeof item.value !== 'number' || !Number.isFinite(item.value)) {
    return escapeHtml(safeText(String(item.value)))
  }
  if (item.format === 'money') return escapeHtml(money(item.value))
  if (item.format === 'int') return new Intl.NumberFormat('ru-RU').format(Math.round(item.value))
  if (item.format === 'qty') return escapeHtml(formatQty(item.value))
  return String(item.value)
}

// Карточки показателей живут в той же таблице, что и отчёт: у Excel и
// LibreOffice общая сетка колонок на лист, и отдельные таблицы ломают ширины.
function summarySpan(total: number, parts: number, index: number): number {
  const base = Math.floor(total / parts)
  const extra = total % parts
  return base + (index < extra ? 1 : 0)
}

// LibreOffice Calc при импорте HTML не применяет ширины <col> и даёт каждой
// колонке ~90 px. Чтобы отчёт читался и там, каждая логическая колонка
// разбивается на несколько физических: ширина из <col> делится между ними,
// а объединённые ячейки получают сумму таких колонок. Excel видит прежнюю
// суммарную ширину, LibreOffice — достаточное число колонок.
const VISUAL_COLUMN_WIDTH = 90

function columnSpanCount(column: ExportColumn): number {
  return Math.max(1, Math.round((column.width ?? 100) / VISUAL_COLUMN_WIDTH))
}

function spanWidth(spans: number[], from: number, count: number): number {
  return spans.slice(from, from + count).reduce((total, span) => total + span, 0)
}

// Ширина логической колонки делится между её физическими колонками, чтобы
// суммарная ширина в Excel осталась прежней, а сливов в 1 px не было.
function distributeWidth(width: number, span: number): number[] {
  const base = Math.floor(width / span)
  const remainder = width - base * span
  return Array.from({ length: span }, (_, index) => base + (index < remainder ? 1 : 0))
}

function renderSummary(
  summary: ExportSummaryItem[] | undefined,
  columnCount: number,
  columnSpans: number[],
): string {
  if (!summary || summary.length === 0 || columnCount <= 0) return ''
  const perRow = columnCount >= 8 ? 4 : columnCount >= 4 ? 2 : 1
  const rows: string[] = []
  for (let index = 0; index < summary.length; index += perRow) {
    const chunk = summary.slice(index, index + perRow)
    let logicalOffset = 0
    const cards = chunk
      .map((item, cardIndex) => {
        const tone = item.tone ?? 'neutral'
        // Границы карточек считаем по логическим колонкам, а colspan — по
        // физическим, иначе в Excel карточка может «схлопнуться» в 1–2 px.
        const logicalSpan = summarySpan(columnCount, chunk.length, cardIndex)
        const span = spanWidth(columnSpans, logicalOffset, logicalSpan)
        logicalOffset += logicalSpan
        const hint = item.hint
          ? `<br><font class="kpi-hint" color="#6b7280" size="1">${escapeHtml(item.hint)}</font>`
          : ''
        return `<td class="kpi-card kpi-${tone}" colspan="${span}" align="left" valign="top" bgcolor="${
          SUMMARY_BG[tone]
        }"><font class="kpi-label" color="#6b7280" size="1"><b>${escapeHtml(
          item.label,
        )}</b></font><br><font class="kpi-value" color="${
          SUMMARY_FG[tone]
        }" size="5"><b>${summaryValue(item)}</b></font>${hint}&nbsp;</td>`
      })
      .join('')
    rows.push(`<tr class="kpi-row">${cards}</tr>`)
  }
  return rows.join('')
}

// Шапка и подвал — строки основной таблицы. В узких отчётах (1–3 колонки)
// текст не растягиваем на всю строку: LibreOffice Calc считает ширину колонки
// по содержимому обычных ячеек и обрезает объединённые. Пустые ячейки
// сохраняют прямоугольную сетку, а CSS-рамка подчёркивания проходит по всем.
function docRow(className: string, columnCount: number, attrs: string, content: string): string {
  const narrow = columnCount <= 3
  const span = narrow ? 1 : columnCount
  const colspan = span > 1 ? ` colspan="${span}"` : ''
  const filler = narrow ? '<td bgcolor="#ffffff"></td>'.repeat(columnCount - 1) : ''
  return `<tr class="${className}"><td${colspan} ${attrs}>${content}</td>${filler}</tr>`
}

function renderHead(table: ExportTable, columnCount: number, stamp: string): string {
  const rows = [
    docRow(
      'doc-brand',
      columnCount,
      'bgcolor="#ffffff"',
      '<font color="#2563eb" size="1"><b>SELFCRM RETAIL</b></font>&nbsp;',
    ),
    docRow(
      'doc-title',
      columnCount,
      'bgcolor="#ffffff"',
      `<font color="#111827" size="6"><b>${escapeHtml(table.title)}</b></font>&nbsp;`,
    ),
  ]
  if (table.subtitle) {
    rows.push(
      docRow(
        'doc-subtitle',
        columnCount,
        'bgcolor="#ffffff"',
        `<font color="#6b7280">${escapeHtml(table.subtitle)}</font>&nbsp;`,
      ),
    )
  }
  rows.push(
    docRow(
      'doc-stamp',
      columnCount,
      'bgcolor="#ffffff"',
      `<font color="#9ca3af" size="1">Сформировано: ${escapeHtml(stamp)}</font>&nbsp;`,
    ),
    `<tr class="row-gap"><td colspan="${columnCount}" height="8" bgcolor="#ffffff"></td></tr>`,
  )
  return rows.join('\n  ')
}

function renderFooter(columnCount: number, stamp: string): string {
  return docRow(
    'doc-footer',
    columnCount,
    'align="left" bgcolor="#ffffff"',
    `<font color="#9ca3af" size="1">SelfCRM Retail · документ сформирован автоматически · ${escapeHtml(
      stamp,
    )}</font>&nbsp;`,
  )
}

function renderHeaderGroups(
  groups: ExportHeaderGroup[] | undefined,
  columnCount: number,
  columnSpans: number[],
): string {
  if (!groups || groups.length === 0) return ''
  const span = groups.reduce((total, group) => total + group.span, 0)
  if (span !== columnCount) return ''
  let logicalOffset = 0
  return `<tr class="header-groups">${groups
    .map((group) => {
      const physicalSpan = spanWidth(columnSpans, logicalOffset, group.span)
      logicalOffset += group.span
      return `<th colspan="${physicalSpan}" align="center" valign="middle" bgcolor="#dbeafe"><font color="#1d4ed8" size="2"><b>${escapeHtml(
        group.label,
      )}</b></font>&nbsp;</th>`
    })
    .join('')}</tr>`
}

function renderRows(rows: ExportRow[], columns: ExportColumn[], columnSpans: number[]): string {
  const columnCount = columns.length
  const physicalCount = columnSpans.reduce((total, span) => total + span, 0)
  let dataIndex = 0

  return rows
    .map((row) => {
      if (Array.isArray(row)) {
        const cells = [...row]
        while (cells.length < columnCount) cells.push(null)
        const alternate = dataIndex % 2 === 1
        dataIndex += 1
        return `<tr class="row-data">${cells
          .map((cell, index) => renderCell(cell, columns[index], alternate, {}, columnSpans[index]))
          .join('')}</tr>`
      }

      if (row.kind === 'group') {
        dataIndex = 0
        const noteLogicalSpan = row.note
          ? Math.min(3, Math.max(1, Math.floor(columnCount / 2)))
          : 0
        const titleLogicalSpan = columnCount - noteLogicalSpan
        const titleSpan = spanWidth(columnSpans, 0, titleLogicalSpan)
        const noteSpan = spanWidth(columnSpans, titleLogicalSpan, noteLogicalSpan)
        const note = row.note
          ? `<td class="group-note" colspan="${noteSpan}" align="right" valign="middle" bgcolor="#eff6ff"><font color="#2563eb" size="1"><b>${escapeHtml(
              row.note,
            )}</b></font>&nbsp;</td>`
          : ''
        return `<tr class="row-group"><td class="group-title" colspan="${titleSpan}" align="left" valign="middle" bgcolor="#eff6ff"><font color="#1d4ed8" size="4"><b>${escapeHtml(
          row.title,
        )}</b></font>&nbsp;</td>${note}</tr>`
      }

      if (row.kind === 'total') {
        const values = row.values ?? []
        if (values.length > 0) {
          const labelLogicalSpan = Math.max(1, columnCount - values.length)
          const labelSpan = spanWidth(columnSpans, 0, labelLogicalSpan)
          const cells = values
            .map((cell, index) =>
              renderCell(cell, columns[labelLogicalSpan + index], false, {
                bg: '#eff6ff',
                bold: true,
              }, columnSpans[labelLogicalSpan + index]),
            )
            .join('')
          return `<tr class="row-total"><td class="total-label" colspan="${labelSpan}" align="left" valign="middle" bgcolor="#eff6ff"><font color="#1d4ed8"><b>${escapeHtml(
            row.label,
          )}</b></font>&nbsp;</td>${cells}</tr>`
        }
        if (row.note) {
          const labelLogicalSpan = Math.min(3, Math.max(1, Math.floor(columnCount / 2)))
          const labelSpan = spanWidth(columnSpans, 0, labelLogicalSpan)
          const noteSpan = spanWidth(columnSpans, labelLogicalSpan, columnCount - labelLogicalSpan)
          return `<tr class="row-total"><td class="total-label" colspan="${labelSpan}" align="left" valign="middle" bgcolor="#eff6ff"><font color="#1d4ed8"><b>${escapeHtml(
            row.label,
          )}</b></font>&nbsp;</td><td class="total-note" colspan="${noteSpan}" align="right" valign="middle" bgcolor="#eff6ff"><font color="#2563eb" size="1"><b>${escapeHtml(
            row.note,
          )}</b></font>&nbsp;</td></tr>`
        }
        return `<tr class="row-total"><td class="total-label" colspan="${physicalCount}" align="left" valign="middle" bgcolor="#eff6ff"><font color="#1d4ed8"><b>${escapeHtml(
          row.label,
        )}</b></font>&nbsp;</td></tr>`
      }

      if (row.kind === 'note') {
        const tone = row.tone ?? 'info'
        const bg = tone === 'warning' ? '#fffbeb' : tone === 'summary' ? '#f0fdf4' : '#f8fafc'
        const fg = tone === 'warning' ? '#b45309' : tone === 'summary' ? '#15803d' : '#4b5563'
        const labelLogicalSpan = row.label
          ? Math.min(3, Math.max(1, Math.floor(columnCount / 3)))
          : 0
        const labelSpan = spanWidth(columnSpans, 0, labelLogicalSpan)
        const textSpan = spanWidth(columnSpans, labelLogicalSpan, columnCount - labelLogicalSpan)
        const label = row.label
          ? `<td class="note-label" colspan="${labelSpan}" align="left" valign="middle" bgcolor="${bg}"><font color="#6b7280" size="1"><b>${escapeHtml(
              row.label,
            )}</b></font>&nbsp;</td>`
          : ''
        return `<tr class="row-note note-${tone}">${label}<td class="note-text" colspan="${textSpan}" align="left" valign="middle" bgcolor="${bg}"><font color="${fg}">${escapeHtml(
          row.text,
        )}</font>&nbsp;</td></tr>`
      }

      return `<tr class="row-spacer"><td colspan="${physicalCount}" height="6" bgcolor="#ffffff"></td></tr>`
    })
    .join('')
}

const XLS_STYLE = `
  @page { size: 29.7cm 21cm; margin: 0.8cm; mso-page-orientation: landscape; }
  body { margin: 0; padding: 0; font-family: 'Segoe UI', Calibri, Arial, sans-serif; color: #111827; font-size: 10pt; background: #ffffff; }
  .report { width: 100%; border-collapse: collapse; }
  .report th, .report td { border: 1px solid #e6e8ec; padding: 6px 8px; vertical-align: top; }
  .report tr.doc-brand td, .report tr.doc-title td, .report tr.doc-subtitle td, .report tr.doc-stamp td { border: 0; padding: 0 2px; }
  .report tr.doc-brand td { padding-top: 2px; }
  .report tr.doc-title td { padding: 2px 2px 9px; border-bottom: 2px solid #2563eb; }
  .report tr.doc-subtitle td { padding: 3px 2px 0; }
  .report tr.doc-stamp td { padding: 2px 2px 0; }
  .row-gap td { border: 0; padding: 0; }
  .kpi-card { vertical-align: top; padding: 9px 11px; border: 1px solid #e6e8ec; border-top: 3px solid #2563eb; }
  .kpi-success { border-top-color: #16a34a; }
  .kpi-warning { border-top-color: #d97706; }
  .kpi-danger { border-top-color: #dc2626; }
  .kpi-primary { border-top-color: #2563eb; }
  .kpi-neutral { border-top-color: #9ca3af; }
  .kpi-label { color: #6b7280; font-size: 8pt; font-weight: bold; text-transform: uppercase; letter-spacing: 0.4px; }
  .kpi-value { color: #111827; font-size: 15pt; font-weight: bold; }
  .kpi-hint { color: #6b7280; font-size: 8pt; }
  .report thead th { font-size: 8.5pt; font-weight: bold; }
  .report tr.header-groups th { background: #dbeafe; color: #1d4ed8; border-color: #bfdbfe; text-align: center; text-transform: uppercase; letter-spacing: 0.4px; }
  .report tr.cols th { background: #2563eb; color: #ffffff; border-color: #1d4ed8; }
  .report td.cell { font-size: 9.5pt; }
  .report td.num { white-space: nowrap; font-variant-numeric: tabular-nums; }
  .report td.tone-success { background: #f0fdf4; color: #15803d; font-weight: bold; }
  .report td.tone-warning { background: #fffbeb; color: #b45309; font-weight: bold; }
  .report td.tone-danger { background: #fef2f2; color: #b91c1c; font-weight: bold; }
  .report td.tone-muted { color: #9ca3af; }
  .report td.tone-primary { color: #1d4ed8; font-weight: bold; }
  .report td.tone-strong { color: #111827; font-weight: bold; }
  .align-left { text-align: left; }
  .align-right { text-align: right; }
  .align-center { text-align: center; }
  .fmt-money { mso-number-format: "#,##0.00"; }
  .fmt-int { mso-number-format: "0"; }
  .fmt-qty { mso-number-format: "0.###"; }
  .report tr.row-group td { background: #eff6ff; border-top: 2px solid #bfdbfe; border-bottom: 1px solid #bfdbfe; border-left: 3px solid #2563eb; padding: 7px 8px; }
  .group-title { color: #1d4ed8; font-size: 10.5pt; font-weight: bold; }
  .group-note { color: #2563eb; font-size: 9pt; font-weight: bold; text-align: right; }
  .report tr.row-total td { background: #eff6ff; border-top: 2px solid #2563eb; border-bottom: 2px solid #2563eb; color: #111827; font-weight: bold; }
  .total-label { color: #1d4ed8; }
  .total-note { color: #1d4ed8; font-weight: bold; }
  .report tr.row-note td { padding: 6px 8px; font-size: 9pt; background: #f8fafc; color: #374151; }
  .note-label { color: #6b7280; font-weight: bold; }
  .report tr.row-note.note-warning td { background: #fffbeb; border-color: #fde68a; color: #92400e; }
  .report tr.row-note.note-summary td { background: #f0fdf4; border-color: #bbf7d0; color: #166534; }
  .report tr.row-spacer td { border: 0; height: 7px; }
  .empty-state { padding: 22px 10px; text-align: center; color: #6b7280; font-style: italic; background: #fafafb; }
  .report tr.doc-footer td { border: 0; border-top: 1px solid #e6e8ec; padding: 8px 2px 0; color: #9ca3af; font-size: 8pt; }
`

export function buildXls(table: ExportTable): string {
  const columns: ExportColumn[] = table.columns.length > 0 ? table.columns : [{ label: '' }]
  const columnCount = columns.length
  const columnSpans = columns.map(columnSpanCount)
  const physicalCount = columnSpans.reduce((total, span) => total + span, 0)
  const colgroup = columns
    .map((column, index) =>
      distributeWidth(column.width ?? 100, columnSpans[index])
        .map((width) => `<col width="${width}">`)
        .join(''),
    )
    .join('')
  const headerGroups = renderHeaderGroups(table.headerGroups, columnCount, columnSpans)
  const headers = columns
    .map((column, index) => {
      const align = column.align ?? (column.format ? 'right' : 'left')
      const colspan = columnSpans[index] > 1 ? ` colspan="${columnSpans[index]}"` : ''
      return `<th${colspan} class="align-${align}" align="${align}" valign="middle" bgcolor="#2563eb"><font color="#ffffff"><b>${escapeHtml(
        column.label,
      )}</b></font>&nbsp;</th>`
    })
    .join('')
  const body =
    table.rows.length > 0
      ? renderRows(table.rows, columns, columnSpans)
      : `<tr><td class="empty-state" colspan="${physicalCount}" align="center" bgcolor="#fafafb"><font color="#6b7280"><i>Нет данных за выбранный период</i></font>&nbsp;</td></tr>`
  const summary = renderSummary(table.summary, columnCount, columnSpans)
  const stamp = formatDateTime(new Date().toISOString())

  // BOM в начале помогает Excel и LibreOffice правильно определить UTF-8
  // даже в старых версиях, где кодировка HTML иногда игнорируется.
  return `\uFEFF<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office"
      xmlns:x="urn:schemas-microsoft-com:office:excel">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Type" content="text/html; charset=utf-8" />
<meta name="ProgId" content="Excel.Sheet" />
<meta name="Generator" content="SelfCRM Retail" />
<title>${escapeHtml(table.title)}</title>
<style>${XLS_STYLE}</style>
</head>
<body>
<table class="report" cellspacing="0" cellpadding="0" border="0">
  <colgroup>${colgroup}</colgroup>
  <tbody>
    ${renderHead(table, physicalCount, stamp)}
    ${summary}
    ${summary ? `<tr class="row-gap"><td colspan="${physicalCount}" height="8" bgcolor="#ffffff"></td></tr>` : ''}
    ${headerGroups}
    <tr class="cols">${headers}</tr>
    ${body}
    <tr class="row-gap"><td colspan="${physicalCount}" height="10" bgcolor="#ffffff"></td></tr>
    ${renderFooter(physicalCount, stamp)}
  </tbody>
</table>
</body>
</html>`
}

function sumBy<T>(items: T[], pick: (item: T) => number): number {
  let total = 0
  for (const item of items) {
    const value = pick(item)
    if (Number.isFinite(value)) total += value
  }
  return round2(total)
}

function groupBy<T>(items: T[], key: (item: T) => string): Array<{ key: string; items: T[] }> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const groupKey = key(item)
    const bucket = groups.get(groupKey)
    if (bucket) bucket.push(item)
    else groups.set(groupKey, [item])
  }
  return [...groups.entries()].map(([groupKey, groupItems]) => ({
    key: groupKey,
    items: groupItems,
  }))
}

function saleStatusCell(status: SaleStatus): ExportCell {
  return {
    value: SALE_STATUS_LABEL[status],
    tone: SALE_STATUS_TONE[status],
    align: 'center',
  }
}

const SALES_COLUMNS: ExportColumn[] = [
  { label: 'Дата', width: 105 },
  { label: 'Номер', width: 95 },
  { label: 'Статус', width: 95, align: 'center' },
  { label: 'Покупатель', width: 150 },
  { label: 'Телефон', width: 125 },
  { label: 'Точка', width: 110 },
  { label: 'Продавец', width: 110 },
  { label: 'Позиций', width: 60, align: 'right', format: 'int' },
  { label: 'Сумма позиций', width: 95, align: 'right', format: 'money' },
  { label: 'Скидка', width: 80, align: 'right', format: 'money' },
  { label: 'К оплате', width: 95, align: 'right', format: 'money' },
  { label: 'Оплачено', width: 95, align: 'right', format: 'money' },
  { label: 'Наличные', width: 85, align: 'right', format: 'money' },
  { label: 'Карта', width: 85, align: 'right', format: 'money' },
  { label: 'Предоплата', width: 90, align: 'right', format: 'money' },
  { label: 'Возвращено товаров', width: 95, align: 'right', format: 'money' },
  { label: 'Возврат денег', width: 95, align: 'right', format: 'money' },
  { label: 'Выручка', width: 95, align: 'right', format: 'money' },
  { label: 'Себестоимость', width: 95, align: 'right', format: 'money' },
  { label: 'Прибыль', width: 90, align: 'right', format: 'money' },
  { label: 'Промокод', width: 85 },
  { label: 'Комментарий', width: 180 },
]

const SALES_HEADER_GROUPS: ExportHeaderGroup[] = [
  { label: 'Заказ', span: 7 },
  { label: 'Состав', span: 2 },
  { label: 'Сумма', span: 3 },
  { label: 'Оплаты', span: 3 },
  { label: 'Возвраты', span: 2 },
  { label: 'Финансы', span: 3 },
  { label: 'Прочее', span: 2 },
]

export function buildSalesTable(
  sales: Sale[],
  subtitle = 'Продажи',
  title = 'Продажи',
): ExportTable {
  const paid = sales.filter((sale) => sale.status === 'paid')
  const revenue = sumBy(paid, (sale) => sale.netTotal)
  const due = sumBy(
    sales.filter((sale) => sale.status === 'new' || sale.status === 'preorder'),
    (sale) => sale.due,
  )
  const returned = sumBy(sales, (sale) => sale.refundedTotal)
  const today = formatDate(new Date().toISOString())
  const rows: ExportRow[] = []

  for (const day of groupBy(sales, (sale) => formatDate(sale.date))) {
    const dayRevenue = sumBy(
      day.items.filter((sale) => sale.status === 'paid'),
      (sale) => sale.netTotal,
    )
    rows.push({
      kind: 'group',
      title: day.key === today ? `${day.key} · сегодня` : day.key,
      note: `${plural(day.items.length, 'продажа', 'продажи', 'продаж')} · выручка ${money(
        dayRevenue,
      )}`,
    })
    for (const sale of day.items) {
      rows.push([
        formatDateTime(sale.date),
        { value: sale.number, tone: 'primary' },
        saleStatusCell(sale.status),
        sale.customerName || '—',
        sale.customerPhone || '—',
        sale.pointName,
        sale.authorName,
        sale.itemsCount,
        sale.subtotal,
        sale.discountTotal,
        sale.total,
        sale.paidTotal,
        sale.paidCash,
        sale.paidCard,
        sale.prepaidTotal,
        sale.returnedTotal,
        sale.refundedTotal,
        sale.netTotal,
        sale.costTotal,
        round2(sale.netTotal - sale.costTotal),
        sale.promoCode,
        sale.comment,
      ])
    }
  }

  rows.push({
    kind: 'total',
    label: 'Итого за период',
    values: [
      sumBy(sales, (sale) => sale.itemsCount),
      sumBy(sales, (sale) => sale.subtotal),
      sumBy(sales, (sale) => sale.discountTotal),
      sumBy(sales, (sale) => sale.total),
      sumBy(sales, (sale) => sale.paidTotal),
      sumBy(sales, (sale) => sale.paidCash),
      sumBy(sales, (sale) => sale.paidCard),
      sumBy(sales, (sale) => sale.prepaidTotal),
      sumBy(sales, (sale) => sale.returnedTotal),
      sumBy(sales, (sale) => sale.refundedTotal),
      revenue,
      sumBy(sales, (sale) => sale.costTotal),
      sumBy(sales, (sale) => round2(sale.netTotal - sale.costTotal)),
      null,
      null,
    ],
  })

  return {
    title,
    subtitle,
    summary: [
      {
        label: 'Проведено продаж',
        value: paid.length,
        hint: `${plural(sales.length, 'продажа', 'продажи', 'продаж')} в журнале · к оплате ${money(
          due,
        )}`,
        tone: 'primary',
        format: 'int',
      },
      {
        label: 'Выручка',
        value: revenue,
        hint: 'после возвратов',
        tone: 'success',
        format: 'money',
      },
      {
        label: 'Средний чек',
        value: paid.length > 0 ? round2(revenue / paid.length) : 0,
        hint: `${plural(paid.length, 'проведённая продажа', 'проведённые продажи', 'проведённых продаж')}`,
        format: 'money',
      },
      {
        label: 'Возвраты',
        value: returned,
        hint: 'деньги, возвращённые клиентам',
        tone: returned > 0 ? 'danger' : 'neutral',
        format: 'money',
      },
    ],
    headerGroups: SALES_HEADER_GROUPS,
    columns: SALES_COLUMNS,
    rows,
  }
}

function paymentSummary(sale: SaleDetail): string {
  if (sale.payments.length === 0) return 'Оплат пока нет'
  // «Предоплата» — только у предзаказа, который ещё не выдан. Обычная
  // продажа на кассе остаётся «Оплатой», даже если деньги приняли до
  // нажатия «Провести».
  const prepayment = sale.status === 'preorder'
  return sale.payments
    .map(
      (payment) =>
        `${prepayment && payment.kind === 'prepayment' ? 'Предоплата' : 'Оплата'} · ${
          payment.method === 'cash' ? 'наличные' : 'карта'
        } · ${money(payment.amount)} (${formatDateTime(payment.createdAt)})`,
    )
    .join('; ')
}

function returnsSummary(sale: SaleDetail): string {
  if (sale.returns.length === 0) return ''
  return sale.returns
    .map((ret) => {
      const refund =
        ret.refundMethod === 'none'
          ? 'без возврата денег'
          : `возврат ${money(ret.refundTotal)} ${
              ret.refundMethod === 'cash' ? 'наличными' : 'на карту'
            }`
      return `${ret.number}: ${money(ret.returnedTotal)}, ${refund}`
    })
    .join('; ')
}

const ORDER_COLUMNS: ExportColumn[] = [
  { label: 'Товар', width: 280 },
  { label: 'Кол-во', width: 65, align: 'right', format: 'qty' },
  { label: 'Ед.', width: 55, align: 'center' },
  { label: 'Цена', width: 95, align: 'right', format: 'money' },
  { label: 'Сумма', width: 100, align: 'right', format: 'money' },
  { label: 'Возвращено', width: 90, align: 'right', format: 'qty' },
  { label: 'Можно вернуть', width: 100, align: 'right', format: 'qty' },
]

export function buildOrdersTable(
  db: DatabaseSync,
  saleIds: string[],
  subtitle = 'Заказы',
  title = 'Заказы',
): ExportTable {
  const orders: SaleDetail[] = []
  for (const saleId of saleIds) {
    const sale = getSale(db, saleId)
    if (sale) orders.push(sale)
  }

  const paid = orders.filter((sale) => sale.status === 'paid')
  const due = sumBy(orders, (sale) => sale.due)
  const returned = sumBy(orders, (sale) => sale.refundedTotal)
  const total = sumBy(orders, (sale) => sale.total)
  const rows: ExportRow[] = []

  for (const sale of orders) {
    const customer = sale.customerName || 'Без клиента'
    const phone = sale.customerPhone ? ` · ${sale.customerPhone}` : ''
    rows.push({
      kind: 'group',
      title: `Заказ ${sale.number} · ${customer}${phone}`,
      note: `${formatDateTime(sale.date)} · ${sale.pointName} · ${SALE_STATUS_LABEL[sale.status]}`,
    })

    if (sale.items.length === 0) {
      rows.push({ kind: 'note', label: 'Состав', text: 'Позиции не добавлены' })
    } else {
      for (const item of sale.items) {
        rows.push([
          item.name,
          item.qty,
          item.unit,
          item.price,
          item.sum,
          item.returnedQty,
          item.returnableQty,
        ])
      }
    }

    const totals = [
      `Позиций: ${sale.itemsCount}`,
      `скидка: ${money(sale.discountTotal)}`,
      `к оплате: ${money(sale.total)}`,
      `оплачено: ${money(sale.paidTotal)}`,
      `осталось: ${money(sale.due)}`,
    ]
    if (sale.returnedTotal > 0) totals.push(`возвращено товаров: ${money(sale.returnedTotal)}`)
    rows.push({ kind: 'total', label: 'Итого по заказу', note: totals.join(' · ') })
    rows.push({ kind: 'note', label: 'Оплаты', text: paymentSummary(sale) })
    if (sale.returns.length > 0) {
      rows.push({ kind: 'note', label: 'Возвраты', text: returnsSummary(sale), tone: 'warning' })
    }
    if (sale.comment) {
      rows.push({ kind: 'note', label: 'Комментарий', text: sale.comment })
    }
    rows.push({ kind: 'spacer' })
  }

  return {
    title,
    subtitle,
    summary: [
      {
        label: 'Заказов',
        value: orders.length,
        hint: `${plural(paid.length, 'проведён', 'проведено', 'проведено')} из ${orders.length}`,
        tone: 'primary',
        format: 'int',
      },
      {
        label: 'Средний заказ',
        value: orders.length > 0 ? round2(total / orders.length) : 0,
        hint: `общая сумма ${money(total)}`,
        format: 'money',
      },
      {
        label: 'К оплате',
        value: due,
        hint: 'неоплаченные и предзаказы',
        tone: due > 0 ? 'warning' : 'neutral',
        format: 'money',
      },
      {
        label: 'Возвраты',
        value: returned,
        hint: 'деньги, возвращённые клиентам',
        tone: returned > 0 ? 'danger' : 'neutral',
        format: 'money',
      },
    ],
    columns: ORDER_COLUMNS,
    rows,
  }
}

export function buildStatsTable(stats: PointStats, pointName: string): ExportTable {
  return {
    title: 'Сводка точки',
    subtitle: pointName,
    summary: [
      {
        label: 'Выручка сегодня',
        value: stats.salesTodayTotal,
        hint: plural(
          stats.salesToday,
          'проведённая продажа',
          'проведённые продажи',
          'проведённых продаж',
        ),
        tone: 'success',
        format: 'money',
      },
      {
        label: 'Чеков сегодня',
        value: stats.salesToday,
        hint: 'продажи текущей смены',
        tone: 'primary',
        format: 'int',
      },
      {
        label: 'Товаров в каталоге',
        value: stats.products,
        hint: `${formatQty(stats.totalQty)} ед. на складе`,
        format: 'int',
      },
      {
        label: 'На минимуме',
        value: stats.lowStock,
        hint: 'позиций требуют внимания',
        tone: stats.lowStock > 0 ? 'warning' : 'neutral',
        format: 'int',
      },
    ],
    columns: [
      { label: 'Показатель', width: 480 },
      { label: 'Значение', width: 160, align: 'right' },
    ],
    rows: [
      { kind: 'group', title: 'Продажи', note: 'сегодня' },
      ['Чеков сегодня', { value: stats.salesToday, align: 'right', format: 'int' }],
      [
        'Выручка сегодня',
        { value: stats.salesTodayTotal, align: 'right', format: 'money', tone: 'success' },
      ],
      { kind: 'group', title: 'Склад', note: `${stats.products} позиций` },
      ['Товаров на складе, единиц', { value: stats.totalQty, align: 'right', format: 'qty' }],
      ['Себестоимость склада', { value: stats.stockValueCost, align: 'right', format: 'money' }],
      [
        'Стоимость склада по ценам продажи',
        { value: stats.stockValuePrice, align: 'right', format: 'money' },
      ],
      [
        'Позиций на минимуме или ниже',
        {
          value: stats.lowStock,
          align: 'right',
          format: 'int',
          tone: stats.lowStock > 0 ? 'warning' : undefined,
        },
      ],
      { kind: 'group', title: 'Документы', note: 'за месяц' },
      ['Документов за месяц', { value: stats.documentsThisMonth, align: 'right', format: 'int' }],
    ],
  }
}

const STOCK_COLUMNS: ExportColumn[] = [
  { label: 'Товар', width: 260 },
  { label: 'Артикул', width: 110 },
  { label: 'Ед.', width: 55, align: 'center' },
  { label: 'Остаток', width: 80, align: 'right', format: 'qty' },
  { label: 'Резерв', width: 80, align: 'right', format: 'qty' },
  { label: 'Доступно', width: 85, align: 'right', format: 'qty' },
  { label: 'Минимум', width: 80, align: 'right', format: 'qty' },
  { label: 'Статус', width: 125, align: 'center' },
  { label: 'Цена', width: 90, align: 'right', format: 'money' },
  { label: 'Себестоимость', width: 110, align: 'right', format: 'money' },
  { label: 'Сумма по цене', width: 110, align: 'right', format: 'money' },
  { label: 'Сумма по себестоимости', width: 125, align: 'right', format: 'money' },
]

export function buildStockTable(rows: StockRow[], subtitle = 'Склад'): ExportTable {
  const products = rows.filter((row) => row.kind === 'product')
  const services = rows.filter((row) => row.kind === 'service')
  const qtyTotal = sumBy(rows, (row) => row.qty)
  const reservedTotal = sumBy(rows, (row) => row.reserved)
  const availableTotal = sumBy(rows, (row) => row.available)
  const priceTotal = sumBy(rows, (row) => round2(row.qty * row.price))
  const costTotal = sumBy(rows, (row) => round2(row.qty * row.cost))
  const low = products.filter((row) => row.available <= row.minStock).length
  const exportRows: ExportRow[] = []

  const addGroup = (title: string, groupRows: StockRow[]) => {
    if (groupRows.length === 0) return
    const groupQty = sumBy(groupRows, (row) => row.qty)
    const groupPrice = sumBy(groupRows, (row) => round2(row.qty * row.price))
    exportRows.push({
      kind: 'group',
      title,
      note: `${plural(groupRows.length, 'позиция', 'позиции', 'позиций')} · ${formatQty(
        groupQty,
      )} ед. · ${money(groupPrice)}`,
    })
    for (const row of groupRows) {
      const status: ExportCell =
        row.kind === 'service'
          ? { value: 'Услуга', tone: 'primary', align: 'center' }
          : row.available <= 0
            ? { value: 'Нет в наличии', tone: 'danger', align: 'center' }
            : row.available <= row.minStock
              ? { value: 'Низкий остаток', tone: 'warning', align: 'center' }
              : { value: 'В норме', tone: 'success', align: 'center' }
      exportRows.push([
        row.name,
        row.sku,
        row.unit,
        row.qty,
        row.reserved,
        row.available,
        row.minStock,
        status,
        row.price,
        row.cost,
        round2(row.qty * row.price),
        round2(row.qty * row.cost),
      ])
    }
  }

  addGroup('Товары', products)
  addGroup('Услуги', services)
  exportRows.push({
    kind: 'total',
    label: 'Итого',
    values: [
      qtyTotal,
      reservedTotal,
      availableTotal,
      null,
      null,
      null,
      null,
      priceTotal,
      costTotal,
    ],
  })

  return {
    title: 'Остатки склада',
    subtitle,
    summary: [
      {
        label: 'Позиций',
        value: rows.length,
        hint: `${products.length} товаров · ${services.length} услуг`,
        tone: 'primary',
        format: 'int',
      },
      {
        label: 'Остаток на складе',
        value: qtyTotal,
        hint: `доступно ${formatQty(availableTotal)}`,
        format: 'qty',
      },
      {
        label: 'Стоимость по ценам',
        value: priceTotal,
        hint: `по себестоимости ${money(costTotal)}`,
        tone: 'success',
        format: 'money',
      },
      {
        label: 'Дефицит',
        value: low,
        hint: `из ${products.length} товаров`,
        tone: low > 0 ? 'warning' : 'neutral',
        format: 'int',
      },
    ],
    headerGroups: [
      { label: 'Товар', span: 3 },
      { label: 'Остатки', span: 5 },
      { label: 'Цены и стоимость', span: 4 },
    ],
    columns: STOCK_COLUMNS,
    rows: exportRows,
  }
}

const DOCUMENT_COLUMNS: ExportColumn[] = [
  { label: 'Номер', width: 100 },
  { label: 'Дата', width: 105 },
  { label: 'Точка', width: 150 },
  { label: 'Точка-получатель', width: 150 },
  { label: 'Позиций', width: 70, align: 'right', format: 'int' },
  { label: 'Сумма', width: 110, align: 'right', format: 'money' },
  { label: 'Автор', width: 140 },
  { label: 'Комментарий', width: 230 },
]

export function buildDocumentsTable(
  documents: StockDocument[],
  subtitle = 'Документы',
): ExportTable {
  const byType = new Map<StockDocument['type'], StockDocument[]>()
  for (const document of documents) {
    const bucket = byType.get(document.type)
    if (bucket) bucket.push(document)
    else byType.set(document.type, [document])
  }

  const rows: ExportRow[] = []
  for (const type of DOCUMENT_TYPES) {
    const groupItems = byType.get(type)
    if (!groupItems || groupItems.length === 0) continue
    const groupTotal = sumBy(groupItems, (document) => document.total)
    rows.push({
      kind: 'group',
      title: DOCUMENT_TYPE_LABEL[type],
      note: `${plural(groupItems.length, 'документ', 'документа', 'документов')} · ${money(
        groupTotal,
      )}`,
    })
    for (const document of groupItems) {
      rows.push([
        { value: document.number, tone: 'primary' },
        formatDateTime(document.date),
        document.fromPointName,
        document.type === 'transfer' ? document.toPointName : '—',
        document.itemsCount,
        document.total,
        document.authorName,
        document.comment,
      ])
    }
  }

  rows.push({
    kind: 'total',
    label: 'Итого',
    values: [
      sumBy(documents, (document) => document.itemsCount),
      sumBy(documents, (document) => document.total),
      null,
      null,
    ],
  })

  const receipts = documents.filter((document) => document.type === 'receipt')
  const writeoffs = documents.filter((document) => document.type === 'writeoff')
  const transfers = documents.filter((document) => document.type === 'transfer')

  return {
    title: 'Документы склада',
    subtitle,
    summary: [
      {
        label: 'Документов',
        value: documents.length,
        hint: `${plural(
          sumBy(documents, (document) => document.itemsCount),
          'позиция',
          'позиции',
          'позиций',
        )} в составе`,
        tone: 'primary',
        format: 'int',
      },
      {
        label: 'Приход',
        value: sumBy(receipts, (document) => document.total),
        hint: `${plural(receipts.length, 'документ', 'документа', 'документов')}`,
        tone: 'success',
        format: 'money',
      },
      {
        label: 'Списания',
        value: sumBy(writeoffs, (document) => document.total),
        hint: `${plural(writeoffs.length, 'документ', 'документа', 'документов')}`,
        tone: 'warning',
        format: 'money',
      },
      {
        label: 'Перемещения',
        value: transfers.length,
        hint: `на сумму ${money(sumBy(transfers, (document) => document.total))}`,
        format: 'int',
      },
    ],
    headerGroups: [
      { label: 'Документ', span: 2 },
      { label: 'Маршрут', span: 2 },
      { label: 'Состав', span: 2 },
      { label: 'Оформление', span: 2 },
    ],
    columns: DOCUMENT_COLUMNS,
    rows,
  }
}

const PRODUCT_COLUMNS: ExportColumn[] = [
  { label: 'Товар', width: 260 },
  { label: 'Артикул', width: 110 },
  { label: 'Ед.', width: 55, align: 'center' },
  { label: 'Цена', width: 95, align: 'right', format: 'money' },
  { label: 'Себестоимость', width: 110, align: 'right', format: 'money' },
  { label: 'Минимальный остаток', width: 100, align: 'right', format: 'qty' },
  { label: 'Остаток', width: 80, align: 'right', format: 'qty' },
  { label: 'Резерв', width: 80, align: 'right', format: 'qty' },
  { label: 'Доступно', width: 85, align: 'right', format: 'qty' },
  { label: 'Статус', width: 125, align: 'center' },
]

function productStatusCell(product: Product): ExportCell {
  if (product.archived) return { value: 'В архиве', tone: 'muted', align: 'center' }
  if (product.kind === 'service') return { value: 'Услуга', tone: 'primary', align: 'center' }
  const stock = product.stock ?? 0
  if (stock <= 0) return { value: 'Нет в наличии', tone: 'danger', align: 'center' }
  if (stock <= product.minStock) return { value: 'Низкий остаток', tone: 'warning', align: 'center' }
  return { value: 'В продаже', tone: 'success', align: 'center' }
}

export function buildProductsTable(products: Product[], subtitle = 'Каталог'): ExportTable {
  const goods = products.filter((product) => product.kind === 'product')
  const services = products.filter((product) => product.kind === 'service')
  const active = products.filter((product) => !product.archived)
  const archived = products.filter((product) => product.archived)
  const low = products.filter(
    (product) =>
      product.kind === 'product' && !product.archived && (product.stock ?? 0) <= product.minStock,
  ).length
  const rows: ExportRow[] = []

  const addGroup = (title: string, groupProducts: Product[]) => {
    if (groupProducts.length === 0) return
    const activeCount = groupProducts.filter((product) => !product.archived).length
    rows.push({
      kind: 'group',
      title,
      note: `${plural(groupProducts.length, 'позиция', 'позиции', 'позиций')} · ${activeCount} в продаже`,
    })
    for (const product of groupProducts) {
      rows.push([
        product.name,
        product.sku,
        product.unit,
        product.price,
        product.cost,
        product.minStock,
        product.stock ?? 0,
        product.reserved ?? 0,
        product.available ?? 0,
        productStatusCell(product),
      ])
    }
  }

  addGroup('Товары', goods)
  addGroup('Услуги', services)
  rows.push({
    kind: 'total',
    label: 'Итого',
    values: [
      null,
      null,
      null,
      sumBy(goods, (product) => product.stock ?? 0),
      sumBy(goods, (product) => product.reserved ?? 0),
      sumBy(goods, (product) => product.available ?? 0),
      null,
    ],
  })

  return {
    title: 'Каталог товаров и услуг',
    subtitle,
    summary: [
      {
        label: 'Всего позиций',
        value: products.length,
        hint: `${goods.length} товаров · ${services.length} услуг`,
        tone: 'primary',
        format: 'int',
      },
      {
        label: 'В продаже',
        value: active.length,
        hint: `${plural(archived.length, 'позиция', 'позиции', 'позиций')} в архиве`,
        tone: 'success',
        format: 'int',
      },
      {
        label: 'В архиве',
        value: archived.length,
        hint: 'не показываются на кассе',
        tone: archived.length > 0 ? 'warning' : 'neutral',
        format: 'int',
      },
      {
        label: 'На минимуме',
        value: low,
        hint: 'активных товаров',
        tone: low > 0 ? 'warning' : 'neutral',
        format: 'int',
      },
    ],
    headerGroups: [
      { label: 'Товар', span: 3 },
      { label: 'Цены', span: 2 },
      { label: 'Остатки', span: 4 },
      { label: 'Статус', span: 1 },
    ],
    columns: PRODUCT_COLUMNS,
    rows,
  }
}

const CUSTOMER_COLUMNS: ExportColumn[] = [
  { label: 'Клиент', width: 220 },
  { label: 'Телефон', width: 150 },
  { label: 'Email', width: 200 },
  { label: 'Адрес', width: 240 },
  { label: 'Комментарий', width: 240 },
  { label: 'Создан', width: 125 },
]

export function buildCustomersTable(customers: Customer[], subtitle = 'Клиенты'): ExportTable {
  const active = customers.filter((customer) => !customer.archived)
  const archived = customers.filter((customer) => customer.archived)
  const withContacts = customers.filter(
    (customer) => customer.phone.trim() !== '' || customer.email.trim() !== '',
  ).length
  const rows: ExportRow[] = []

  const addGroup = (title: string, groupCustomers: Customer[]) => {
    if (groupCustomers.length === 0) return
    rows.push({
      kind: 'group',
      title,
      note: plural(groupCustomers.length, 'клиент', 'клиента', 'клиентов'),
    })
    for (const customer of groupCustomers) {
      rows.push([
        customer.name,
        customer.phone,
        customer.email,
        customer.address,
        customer.note,
        formatDateTime(customer.createdAt),
      ])
    }
  }

  addGroup('Активные клиенты', active)
  addGroup('Архив', archived)

  return {
    title: 'Клиенты',
    subtitle,
    summary: [
      {
        label: 'Всего клиентов',
        value: customers.length,
        hint: `${plural(active.length, 'активный', 'активных', 'активных')} · ${archived.length} в архиве`,
        tone: 'primary',
        format: 'int',
      },
      {
        label: 'Активные',
        value: active.length,
        hint: 'доступны на кассе',
        tone: 'success',
        format: 'int',
      },
      {
        label: 'В архиве',
        value: archived.length,
        hint: 'история сохранена',
        tone: archived.length > 0 ? 'warning' : 'neutral',
        format: 'int',
      },
      {
        label: 'С контактами',
        value: withContacts,
        hint: 'телефон или email',
        format: 'int',
      },
    ],
    headerGroups: [
      { label: 'Клиент', span: 2 },
      { label: 'Контакты', span: 2 },
      { label: 'Прочее', span: 2 },
    ],
    columns: CUSTOMER_COLUMNS,
    rows,
  }
}

// Отчёт за период: по дням, с итоговой строкой и карточками ключевых сумм.
// Бухгалтерии нужен именно такой лист — выручка, возвраты, прибыль по дням.
export function buildPeriodTable(report: PeriodReport, subtitle: string): ExportTable {
  const totals = report.totals
  const columns: ExportColumn[] = [
    { label: 'Дата', width: 95, align: 'center' },
    { label: 'Чеков', width: 70, align: 'right', format: 'int' },
    { label: 'Выручка', width: 110, align: 'right', format: 'money' },
    { label: 'Наличные', width: 105, align: 'right', format: 'money' },
    { label: 'Карта', width: 105, align: 'right', format: 'money' },
    { label: 'Возвраты', width: 105, align: 'right', format: 'money' },
    { label: 'Скидки', width: 100, align: 'right', format: 'money' },
    { label: 'Прибыль', width: 110, align: 'right', format: 'money' },
    { label: 'Внесения', width: 105, align: 'right', format: 'money' },
    { label: 'Расходы', width: 105, align: 'right', format: 'money' },
  ]
  const rows: ExportRow[] = report.days.map((day) => [
    day.date,
    { value: day.salesCount, align: 'right', format: 'int' },
    { value: day.revenue, align: 'right', format: 'money' },
    { value: day.cashRevenue, align: 'right', format: 'money' },
    { value: day.cardRevenue, align: 'right', format: 'money' },
    {
      value: day.returnsTotal,
      align: 'right',
      format: 'money',
      tone: day.returnsTotal > 0 ? 'warning' : undefined,
    },
    { value: day.discountTotal, align: 'right', format: 'money' },
    {
      value: day.profit,
      align: 'right',
      format: 'money',
      tone: day.profit < 0 ? 'danger' : undefined,
    },
    { value: day.cashIn, align: 'right', format: 'money' },
    { value: day.cashOut, align: 'right', format: 'money' },
  ])
  rows.push({
    kind: 'total',
    label: 'Итого за период',
    values: [
      { value: totals.salesCount, align: 'right', format: 'int', tone: 'strong' },
      { value: totals.revenue, align: 'right', format: 'money', tone: 'strong' },
      { value: totals.cashRevenue, align: 'right', format: 'money', tone: 'strong' },
      { value: totals.cardRevenue, align: 'right', format: 'money', tone: 'strong' },
      { value: totals.returnsTotal, align: 'right', format: 'money', tone: 'strong' },
      { value: totals.discountTotal, align: 'right', format: 'money', tone: 'strong' },
      { value: totals.profit, align: 'right', format: 'money', tone: 'strong' },
      { value: totals.cashIn, align: 'right', format: 'money', tone: 'strong' },
      { value: totals.cashOut, align: 'right', format: 'money', tone: 'strong' },
    ],
  })

  return {
    title: 'Сводка за период',
    subtitle,
    summary: [
      { label: 'Выручка', value: totals.revenue, tone: 'primary', format: 'money' },
      { label: 'Возвраты', value: totals.returnsTotal, tone: 'warning', format: 'money' },
      { label: 'Прибыль', value: totals.profit, tone: 'success', format: 'money' },
      { label: 'Средний чек', value: totals.averageCheck, format: 'money' },
      { label: 'Чеков', value: totals.salesCount, format: 'int' },
      { label: 'Расхождения кассы', value: totals.discrepancyCash, format: 'money' },
    ],
    columns,
    rows,
  }
}

const JOURNAL_KIND_LABEL: Record<string, string> = {
  sale: 'Оплата',
  prepayment: 'Предоплата',
  refund: 'Возврат',
  cash_in: 'Внесение',
  cash_out: 'Расход',
  opening: 'Корректировка смены',
}

const JOURNAL_METHOD_LABEL: Record<string, string> = {
  cash: 'Наличные',
  card: 'Карта',
  none: 'Без денег',
}

export function buildCashJournalTable(
  entries: CashJournalEntry[],
  summary: CashJournalSummary,
  subtitle: string,
): ExportTable {
  return {
    title: 'Журнал кассы',
    subtitle,
    summary: [
      { label: 'Приход наличными', value: summary.cashIn, tone: 'success', format: 'money' },
      { label: 'Приход по карте', value: summary.cardIn, tone: 'success', format: 'money' },
      { label: 'Расход наличными', value: summary.cashOut, tone: 'danger', format: 'money' },
      { label: 'Расход по карте', value: summary.cardOut, tone: 'danger', format: 'money' },
      { label: 'Итог', value: summary.net, tone: 'primary', format: 'money' },
      { label: 'Операций', value: summary.count, format: 'int' },
    ],
    columns: [
      { label: 'Дата и время', width: 135 },
      { label: 'Операция', width: 140 },
      { label: 'Направление', width: 110, align: 'center' },
      { label: 'Способ', width: 100, align: 'center' },
      { label: 'Сумма', width: 105, align: 'right', format: 'money' },
      { label: 'Заказ', width: 100, align: 'center' },
      { label: 'Документ', width: 100, align: 'center' },
      { label: 'Точка', width: 130 },
      { label: 'Сотрудник', width: 130 },
      { label: 'Комментарий', width: 240 },
    ],
    rows: entries.map((entry) => [
      formatDateTime(entry.createdAt),
      JOURNAL_KIND_LABEL[entry.kind] ?? entry.kind,
      { value: entry.direction === 'in' ? 'Приход' : 'Расход', align: 'center' },
      { value: JOURNAL_METHOD_LABEL[entry.method] ?? entry.method, align: 'center' },
      {
        value: entry.amount,
        align: 'right',
        format: 'money',
        tone: entry.direction === 'in' ? 'success' : 'danger',
      },
      entry.saleNumber || '—',
      entry.documentNumber || '—',
      entry.pointName,
      entry.authorName,
      entry.comment,
    ]),
  }
}


// друга в папке загрузок. Для карточки заказа добавляется короткий id.
export function exportFileName(resource: ExportResource, suffix = ''): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}`
  const safeSuffix = suffix
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return `selfcrm-${resource}${safeSuffix ? `-${safeSuffix}` : ''}-${stamp}.xls`
}











