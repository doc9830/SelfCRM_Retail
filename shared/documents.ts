import type { DocumentType } from './types.js'

// Виды складских документов: подписи для интерфейса и печати, префиксы номеров.
// Номер сквозной внутри вида: ПР-000001, СП-000001, ПМ-000001, КР-000001.
// Так накладную легко найти в бумажном архиве, а нумерация не зависит от даты.

export const DOCUMENT_TYPES: DocumentType[] = [
  'receipt',
  'writeoff',
  'transfer',
  'adjustment',
  'sale',
  'return',
  'shift',
]

// Документы, которые оформляются вручную в разделе «Склад». Продажа
// создаётся на кассе, поэтому в форме документа её нет.
export const MANUAL_DOCUMENT_TYPES: DocumentType[] = [
  'receipt',
  'writeoff',
  'transfer',
  'adjustment',
]

export const DOCUMENT_TYPE_LABEL: Record<DocumentType, string> = {
  receipt: 'Приход',
  writeoff: 'Списание',
  transfer: 'Перемещение',
  adjustment: 'Корректировка',
  sale: 'Продажа',
  return: 'Возврат',
  shift: 'Отчёт смены',
}

// Название документа для печати: накладная или акт.
export const DOCUMENT_TYPE_TITLE: Record<DocumentType, string> = {
  receipt: 'Приходная накладная',
  writeoff: 'Расходная накладная',
  transfer: 'Накладная на перемещение',
  adjustment: 'Акт корректировки остатков',
  sale: 'Товарный чек',
  return: 'Накладная на возврат',
  shift: 'Отчёт по кассовой смене',
}

export const DOCUMENT_TYPE_PREFIX: Record<DocumentType, string> = {
  receipt: 'ПР',
  writeoff: 'СП',
  transfer: 'ПМ',
  adjustment: 'КР',
  sale: 'ПРД',
  return: 'ВЗ',
  shift: 'СМ',
}

export function isDocumentType(value: unknown): value is DocumentType {
  return typeof value === 'string' && (DOCUMENT_TYPES as string[]).includes(value)
}

export function formatDocumentNumber(type: DocumentType, seq: number): string {
  return `${DOCUMENT_TYPE_PREFIX[type]}-${String(seq).padStart(6, '0')}`
}

// Мутирующее ли операция склад: у прихода и списания движение в одной точке,
// у перемещения — сразу в двух.
export function isTransfer(type: DocumentType): boolean {
  return type === 'transfer'
}

// Заголовок документа в списке: для перемещения полезно видеть обе точки.
export function documentRouteLabel(input: {
  type: DocumentType
  fromPointName: string
  toPointName: string
}): string {
  if (input.type === 'transfer') {
    return `${input.fromPointName} → ${input.toPointName}`
  }
  return input.fromPointName
}
