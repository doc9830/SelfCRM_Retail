import { useState } from 'react'
import { useApp } from '../context'
import { formatDateTime, money, plural } from '../../shared/format.js'
import { documentRouteLabel } from '../../shared/documents.js'
import type { DocumentType, StockDocument } from '../../shared/types.js'
import { Badge, Button, Card, EmptyState, ErrorNote, Input, Loading } from '../components/ui'
import { Icon } from '../components/Icons'
import { SectionTabs, type SectionTabItem } from '../components/SectionTabs'
import { ExportMenu } from '../components/ExportMenu'
import { Pagination } from '../components/Pagination'
import { navigate } from '../router'
import { useDownload } from '../download'
import { useDebouncedValue, usePagedList } from '../usePagedList'

// Журнал документов точки. Это только список: накладные и акты создаются
// в разделе «Каталог и склад», чеки и возвраты — при работе с заказом,
// отчёт смены — при закрытии кассы. Категории повторяют бухгалтерский порядок, чтобы
// нужный документ было легко найти без лишних фильтров.

const CATEGORIES: Array<{ type: DocumentType | 'all'; label: string }> = [
  { type: 'all', label: 'Все' },
  { type: 'sale', label: 'Чеки' },
  { type: 'return', label: 'Возвраты' },
  { type: 'shift', label: 'Смены' },
  { type: 'receipt', label: 'Приходы' },
  { type: 'writeoff', label: 'Списания' },
  { type: 'transfer', label: 'Перемещения' },
  { type: 'adjustment', label: 'Корректировка' },
]

const TYPE_LABEL: Record<DocumentType, string> = {
  sale: 'Чек',
  return: 'Возврат',
  shift: 'Отчёт смены',
  receipt: 'Приход',
  writeoff: 'Списание',
  transfer: 'Перемещение',
  adjustment: 'Корректировка',
}

const TYPE_TONE: Record<DocumentType, 'green' | 'red' | 'blue' | 'amber'> = {
  sale: 'green',
  return: 'red',
  shift: 'blue',
  receipt: 'green',
  writeoff: 'red',
  transfer: 'blue',
  adjustment: 'amber',
}

// Статус перемещения в журнале документов: черновик и товар в пути ещё не
// изменили остатки, поэтому это важно видеть прямо в списке.
const TRANSFER_STATUS_LABEL: Record<StockDocument['transferStatus'], string> = {
  draft: 'Черновик — ждёт отправки',
  in_transit: 'В пути — ждёт приёмки',
  done: 'Принято',
  cancelled: 'Отменено',
}

export function Documents() {
  const { can, currentPoint } = useApp()
  const [type, setType] = useState<DocumentType | 'all'>('all')
  const [allPoints, setAllPoints] = useState(false)
  const [query, setQuery] = useState('')
  const debouncedQuery = useDebouncedValue(query, 250)
  const downloads = useDownload()
  const list = usePagedList<StockDocument>({
    path: '/documents',
    params: {
      type: type === 'all' ? undefined : type,
      all: allPoints ? 1 : undefined,
      // Журнал «Документы» показывает и чеки; сервер по умолчанию
      // отдаёт только накладные для остальных экранов.
      includeSales: 1,
      query: debouncedQuery.trim() || undefined,
    },
    pageSize: 25,
    reloadKey: currentPoint?.id,
  })

  // Отчёты — вкладка бухгалтерского раздела: журнал документов и сводки за
  // период стоят рядом, потому что проверяют одно и то же — движение денег.
  const tabs: SectionTabItem[] = [
    { name: 'documents', label: 'Документы' },
    ...(can('reportsView') ? [{ name: 'reports' as const, label: 'Отчёты' }] : []),
  ]

  return (
    <div className="section">
      <div className="section-head">
        <div>
          <SectionTabs items={tabs} active="documents" label="Документы" />
          <div className="hint-line">
            Чеки, возвраты, отчёты смен, приходы, списания, перемещения и корректировки по
            точке. Складские документы оформляются в разделе «Каталог и склад».
          </div>
        </div>
        <div className="toolbar">
          {can('stockView') && (
            <a className="btn btn-outline btn-sm" href="#/products">
              <Icon name="box" size={16} /> В каталог
            </a>
          )}
          {can('canSwitchPoints') && (
            <Button
              variant={allPoints ? 'secondary' : 'outline'}
              size="sm"
              icon="map-pin"
              onClick={() => setAllPoints((value) => !value)}
              title="Показать документы всех доступных точек"
            >
              Все точки
            </Button>
          )}
          <ExportMenu
            items={[
              {
                id: 'documents',
                label: 'Документы XLS',
                busy: downloads.busyKey === 'documents',
                disabled: downloads.busyKey !== null,
                onClick: () =>
                  void downloads.run(
                    'documents',
                    '/export/documents',
                    {
                      type: type === 'all' ? undefined : type,
                      all: allPoints ? 1 : undefined,
                      query: query.trim() || undefined,
                    },
                    'selfcrm-documents.xls',
                  ),
              },
            ]}
          />
        </div>
      </div>

      <div className="chips">
        {CATEGORIES.map((item) => (
          <button
            key={item.type}
            className={type === item.type ? 'chip chip-active' : 'chip'}
            onClick={() => setType(item.type)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="toolbar">
        <div className="search">
          <Icon name="search" size={16} />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Номер, комментарий, точка или автор"
            aria-label="Поиск документа"
          />
        </div>
        <span className="hint-line">
          {list.total} {plural(list.total, 'документ', 'документа', 'документов')}
        </span>
      </div>

      {list.error && <ErrorNote>{list.error}</ErrorNote>}
      {downloads.error && <ErrorNote>{downloads.error}</ErrorNote>}

      {list.loading ? (
        <Loading />
      ) : list.total === 0 ? (
        <Card>
          <EmptyState
            icon="doc"
            title={query.trim() ? 'Ничего не найдено' : 'Документов пока нет'}
            description={
              query.trim()
                ? 'Попробуйте другой номер, комментарий, точку или автора.'
                : type === 'sale'
                ? 'Чеки появляются после проведения заказа на кассе.'
                : type === 'return'
                  ? 'Возвраты оформляются из карточки проведённого заказа.'
                  : type === 'shift'
                    ? 'Отчёт появляется автоматически после закрытия кассовой смены.'
                    : 'Создайте первый документ в разделе «Каталог и склад»: приход, списание, перемещение или корректировку.'
            }
            action={
              can('stockView') && type !== 'sale' && type !== 'return' && type !== 'shift' ? (
                <a className="btn btn-primary" href="#/products">
                  Перейти в каталог и склад
                </a>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Номер</th>
                <th>Вид</th>
                <th>Дата</th>
                <th>Точка</th>
                <th className="num">Позиций</th>
                <th className="num">Сумма</th>
                <th>Автор</th>
                <th className="actions" />
              </tr>
            </thead>
            <tbody>
              {list.items.map((doc) => {
                const canOpenSale =
                  (doc.type === 'sale' || doc.type === 'return') &&
                  Boolean(doc.saleId) &&
                  (can('salesView') || can('salesCreate'))
                const canOpenShift =
                  doc.type === 'shift' &&
                  Boolean(doc.shiftId) &&
                  (can('salesView') || can('salesCreate') || can('reportsView'))
                return (
                  <tr key={doc.id}>
                    <td>
                      <div className="cell-title">{doc.number}</div>
                      {doc.comment && <div className="cell-sub">{doc.comment}</div>}
                    </td>
                    <td>
                      <Badge tone={TYPE_TONE[doc.type]}>{TYPE_LABEL[doc.type]}</Badge>
                      {doc.type === 'transfer' && (
                        <div className="cell-sub">{TRANSFER_STATUS_LABEL[doc.transferStatus]}</div>
                      )}
                    </td>
                    <td className="muted nowrap">{formatDateTime(doc.date)}</td>
                    <td className="nowrap">{documentRouteLabel(doc)}</td>
                    <td className="num muted nowrap">
                      {doc.itemsCount} {plural(doc.itemsCount, 'позиция', 'позиции', 'позиций')}
                    </td>
                    <td className="num">{money(doc.total)}</td>
                    <td className="muted nowrap">{doc.authorName}</td>
                    <td className="actions">
                      {canOpenSale && (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            icon="doc"
                            onClick={() => navigate({ name: 'saleCard', id: doc.saleId as string })}
                          >
                            Заказ
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            icon="receipt"
                            onClick={() => navigate({ name: 'saleReceipt', id: doc.saleId as string })}
                          >
                            Чек
                          </Button>
                        </>
                      )}
                      {canOpenShift && (
                        <Button
                          variant="outline"
                          size="sm"
                          icon="doc"
                          onClick={() => navigate({ name: 'shiftReport', id: doc.shiftId as string })}
                        >
                          Отчёт
                        </Button>
                      )}
                      {!canOpenSale && !canOpenShift && can('documentsPrint') && (
                        <Button
                          variant="outline"
                          size="sm"
                          icon="print"
                          onClick={() => navigate({ name: 'print', id: doc.id })}
                        >
                          Печать
                        </Button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {!list.loading && list.total > 0 && (
        <Pagination
          page={list.page}
          pageCount={list.pageCount}
          from={list.from}
          to={list.to}
          total={list.total}
          onChange={list.setPage}
        />
      )}
    </div>
  )
}

