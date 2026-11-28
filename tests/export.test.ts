import { describe, expect, it } from 'vitest'
import {
  buildCustomersTable,
  buildXls,
  exportFileName,
  isExportResource,
  type ExportCellInput,
} from '../server/export.js'
import type { Customer } from '../shared/types.js'

// Выгрузка должна оставаться таблицей Excel, а не JSON: числа — числами,
// русский текст — читаемым, пользовательские строки — без исполняемых формул.

describe('Excel-выгрузка', () => {
  it('формирует оформленную HTML-таблицу с карточками, группами и BOM', () => {
    const html = buildXls({
      title: 'Проверка',
      subtitle: 'Точка & склад',
      summary: [
        {
          label: 'Выручка',
          value: 123.45,
          hint: 'за день',
          tone: 'success',
          format: 'money',
        },
      ],
      headerGroups: [{ label: 'Заказ', span: 2 }],
      columns: [
        { label: 'Товар', width: 120 },
        { label: 'Сумма', align: 'right', format: 'money' },
      ],
      rows: [
        { kind: 'group', title: 'Сегодня', note: '1 продажа' },
        ['Чай', 123.45],
        { kind: 'total', label: 'Итого', values: [123.45] },
      ],
    })

    expect(html.startsWith('\uFEFF')).toBe(true)
    expect(html).toContain(
      '<tr class="doc-title"><td bgcolor="#ffffff"><font color="#111827" size="6"><b>Проверка</b></font>',
    )
    expect(html).toContain('Точка &amp; склад')
    expect(html).toContain('class="kpi-card kpi-success" colspan="2"')
    expect(html).toContain('bgcolor="#f0fdf4"')
    expect(html).toContain('bgcolor="#dbeafe"')
    expect(html).toContain('>Заказ')
    expect(html).toContain('<td class="group-title" colspan="1"')
    expect(html).toContain('>Сегодня')
    expect(html).toContain(
      '<td class="cell align-right num fmt-money" nowrap align="right" valign="top" bgcolor="#ffffff">123.45</td>',
    )
    expect(html).toContain('class="row-total"')
    expect(html).toContain('<col width="120">')
    expect(html).toContain('mso-number-format')
  })

  it('делит широкую колонку на физические, сохраняя суммарную ширину', () => {
    const html = buildXls({
      title: 'Ширины',
      columns: [
        { label: 'Товар', width: 260 },
        { label: 'Цена', width: 90, align: 'right', format: 'money' },
      ],
      rows: [['Чай', 100]],
    })

    // LibreOffice Calc даёт каждой колонке ~90 px, поэтому широкая колонка
    // делится на несколько физических, а сумма остаётся равной 260 px.
    expect(html).toContain(
      '<colgroup><col width="87"><col width="87"><col width="86"><col width="90"></colgroup>',
    )
    expect(html).not.toContain('<col width="1">')
    expect(html).toContain(
      '<td class="cell align-left" colspan="3" align="left" valign="top" bgcolor="#ffffff">&nbsp;Чай&nbsp;</td>',
    )
  })

  it('экранирует разметку и нейтрализует формулы в пользовательских строках', () => {
    const html = buildXls({
      title: 'Безопасность',
      columns: [{ label: 'Комментарий' }],
      rows: [['<script>alert(1)</script>'], ['=SUM(A1:A2)'], ['+7 (999) 000-00-00']],
    })

    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')
    // Апостроф экранируется как HTML-сущность, но Excel получает текст,
    // начинающийся с апострофа, и не выполняет формулу.
    expect(html).toContain('&#39;=SUM(A1:A2)')
    expect(html).toContain('&#39;+7 (999) 000-00-00')
  })

  it('собирает справочник клиентов и безопасное имя файла', () => {
    const customer: Customer = {
      id: 'c1',
      name: 'Иван',
      phone: '+7 999 123-45-67',
      email: 'ivan@example.ru',
      address: 'Москва',
      note: '',
      archived: false,
      archivedAt: null,
      createdAt: '2026-11-06T09:00:00.000Z',
    }
    const table = buildCustomersTable([customer], 'Точка')
    const dataRow = table.rows.find((row): row is ExportCellInput[] => Array.isArray(row))

    expect(table.columns.map((column) => column.label)).toContain('Телефон')
    expect(dataRow?.[1]).toBe(customer.phone)
    expect(table.summary?.length).toBe(4)
    expect(exportFileName('customers')).toMatch(
      /^selfcrm-customers-\d{4}-\d{2}-\d{2}-\d{4}\.xls$/,
    )
    expect(exportFileName('orders', 'Заказ 12/7')).toMatch(
      /^selfcrm-orders-12-7-\d{4}-\d{2}-\d{2}-\d{4}\.xls$/,
    )
    expect(isExportResource('sales')).toBe(true)
    expect(isExportResource('secrets')).toBe(false)
  })
})
