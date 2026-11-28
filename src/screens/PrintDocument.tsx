import { useEffect, useState } from 'react'
import { api, errorText } from '../api'
import { useApp } from '../context'
import { formatDate, formatDateTime, money, qty as fmtQty } from '../../shared/format.js'
import { DOCUMENT_TYPE_LABEL, DOCUMENT_TYPE_TITLE } from '../../shared/documents.js'
import type { StockDocumentDetail } from '../../shared/types.js'
import { Button, ErrorNote, Loading } from '../components/ui'
import { navigate } from '../router'

// Печатная форма документа. Открывается по адресу #/documents/print/:id —
// так ссылку на накладную можно сохранить и вернуться к ней позже. Кнопки
// «Назад» и «Печать» скрываются на бумаге через стили @media print.

export function PrintDocument({ id }: { id: string }) {
  const { can } = useApp()
  const [document, setDocument] = useState<StockDocumentDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!id) {
      setError('Документ не выбран')
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    api
      .get<StockDocumentDetail>(`/documents/${id}`, {
        query: { print: can('documentsPrint') ? 1 : undefined },
      })
      .then((data) => {
        if (alive) setDocument(data)
      })
      .catch((caught) => {
        if (alive) setError(errorText(caught))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [id, can])

  function back() {
    navigate({ name: 'documents', id: null })
  }

  if (loading) {
    return (
      <div className="print-screen">
        <div className="print-toolbar">
          <Button variant="outline" icon="chevron-left" onClick={back}>
            К документам
          </Button>
        </div>
        <Loading />
      </div>
    )
  }

  if (error || !document) {
    return (
      <div className="print-screen">
        <div className="print-toolbar">
          <Button variant="outline" icon="chevron-left" onClick={back}>
            К документам
          </Button>
        </div>
        <ErrorNote>{error || 'Документ не найден'}</ErrorNote>
      </div>
    )
  }

  return <PrintableDocument document={document} onBack={back} />
}

function PrintableDocument({
  document,
  onBack,
}: {
  document: StockDocumentDetail
  onBack: () => void
}) {
  const { company } = useApp()
  const isTransfer = document.type === 'transfer'
  const isAdjustment = document.type === 'adjustment'
  // Подписи под документом зависят от операции: в акте инвентаризации
  // расписываются ответственный и проверяющий, а не отправитель и получатель.
  const signLeft = isAdjustment ? 'Ответственный' : 'Отпустил'
  const signRight = isAdjustment
    ? 'Проверил'
    : isTransfer || document.type === 'receipt'
      ? 'Принял'
      : 'Получил'

  // У перемещения две стороны, у остальных документов — организация и точка.
  const leftLabel = isTransfer ? 'Откуда' : 'Организация'
  const leftName = isTransfer ? document.fromPointName : company.name || 'Реквизиты не заполнены'
  const rightLabel = isTransfer ? 'Куда' : 'Торговая точка'
  const rightName = isTransfer ? document.toPointName : document.fromPointName

  return (
    <div className="print-screen">
      <div className="print-toolbar">
        <Button variant="outline" icon="chevron-left" onClick={onBack}>
          К документам
        </Button>
        <Button variant="ghost" icon="refresh" onClick={() => window.location.reload()}>
          Обновить
        </Button>
        <span className="print-toolbar-spacer" />
        <Button icon="print" onClick={() => window.print()}>
          Печать
        </Button>
      </div>

      <div className="print-page">
        <div className="print-company">{company.name || 'Организация'}</div>
        <div className="print-company-meta">
          {[company.inn && `ИНН ${company.inn}`, company.kpp && `КПП ${company.kpp}`, company.address]
            .filter(Boolean)
            .join(' · ')}
        </div>
        {!company.inn && !company.kpp && !company.address && (
          <div className="print-company-meta">
            Реквизиты можно заполнить в разделе «Настройки»
          </div>
        )}

        <div className="print-head">
          <div>
            <div className="print-title">{DOCUMENT_TYPE_TITLE[document.type]}</div>
            <div className="print-number">
              {DOCUMENT_TYPE_LABEL[document.type]} № {document.number}
            </div>
          </div>
          <div className="print-date">от {formatDate(document.date)}</div>
        </div>

        {isTransfer && (
          <div className={`print-status print-status-${document.transferStatus}`}>
            {document.transferStatus === 'draft'
              ? 'Черновик: товар ещё не отправлен, остатки на складах не изменены.'
              : document.transferStatus === 'in_transit'
                ? 'Товар в пути: остатки изменятся только после подтверждения приёмки.'
                : document.transferStatus === 'cancelled'
                  ? 'Перемещение отменено: остатки на складах не изменены.'
                  : `Принято${document.confirmedAt ? ` ${formatDateTime(document.confirmedAt)}` : ''}${
                      document.confirmedByName ? ` · ${document.confirmedByName}` : ''
                    }. Остатки изменены на обоих складах.`}
          </div>
        )}

        <div className="print-parties">
          <div>
            <div className="print-party-label">{leftLabel}</div>
            <div className="print-party-name">{leftName}</div>
            {!isTransfer && company.phone && (
              <div className="print-party-name" style={{ fontWeight: 400 }}>
                {company.phone}
              </div>
            )}
          </div>
          <div>
            <div className="print-party-label">{rightLabel}</div>
            <div className="print-party-name">{rightName}</div>
          </div>
        </div>

        <table className="print-table">
          <thead>
            <tr>
              <th style={{ width: 34 }}>№</th>
              <th>Наименование</th>
              <th style={{ width: 60 }}>Ед.</th>
              {isAdjustment ? (
                <>
                  <th className="num" style={{ width: 80 }}>Было</th>
                  <th className="num" style={{ width: 80 }}>Стало</th>
                  <th className="num" style={{ width: 90 }}>Изменение</th>
                </>
              ) : (
                <>
                  <th className="num" style={{ width: 80 }}>Кол-во</th>
                  <th className="num" style={{ width: 100 }}>Цена</th>
                  <th className="num" style={{ width: 110 }}>Сумма</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {document.items.map((item, index) => (
              <tr key={`${item.productId}-${index}`}>
                <td>{index + 1}</td>
                <td>{item.name}</td>
                <td>{item.unit}</td>
                {isAdjustment ? (
                  <>
                    <td className="num">{fmtQty(item.stockBefore)}</td>
                    <td className="num">{fmtQty(item.stockAfter)}</td>
                    <td className="num">
                      {item.delta > 0 ? '+' : ''}
                      {fmtQty(item.delta)}
                    </td>
                  </>
                ) : (
                  <>
                    <td className="num">{fmtQty(item.qty)}</td>
                    <td className="num">{money(item.price)}</td>
                    <td className="num">{money(item.qty * item.price)}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              {/* В акте корректировки «Итого» по деньгам не имеет смысла:
                  сумма считается от фактического остатка, а не от расхода. */}
              {isAdjustment ? (
                <td colSpan={6}>Позиций: {document.itemsCount}</td>
              ) : (
                <>
                  <td colSpan={5}>Итого</td>
                  <td className="num">{money(document.total)}</td>
                </>
              )}
            </tr>
          </tfoot>
        </table>

        {document.comment && <div className="print-comment">Комментарий: {document.comment}</div>}

        <div className="print-signs">
          <div>
            <div>
              {signLeft}: {document.authorName}
            </div>
            <div className="print-sign-line">подпись</div>
          </div>
          <div>
            <div>{signRight}</div>
            <div className="print-sign-line">подпись</div>
          </div>
        </div>

        <div className="print-note">
          Документ сформирован {formatDateTime(new Date().toISOString())}. Позиций:{' '}
          {document.itemsCount}.
        </div>
      </div>
    </div>
  )
}
