import { useEffect, useState } from 'react'
import { api, errorText } from '../api'
import type { FiscalReceipt, FiscalReceiptPrintData, FiscalReceiptType } from '../../shared/types.js'
import { printAtolReceipt, type AtolPrintResult } from '../atolWeb'
import { describeAtolFailure } from '../atolDiagnostics'
import { Button, ErrorNote, Loading, Modal } from './ui'

// Печать чека из браузера через локальный веб-сервер АТОЛ. Сценарий повторяет
// привычный по старой CRM: после проведения заказа спрашиваем «напечатать?»,
// при отказе ККТ предлагаем повторить или закрыть заказ без чека.
//
// Важное правило: повторная печать не запускается автоматически после ошибки
// сохранения реквизитов. Если ККТ уже напечатала чек, а CRM не успела
// записать ФД, кнопка «Сохранить реквизиты» отправит только результат — без
// второго фискального документа.

const TITLE: Record<FiscalReceiptType, string> = {
  sale: 'Чек продажи',
  refund: 'Чек возврата',
  copy: 'Копия чека',
  z_report: 'Z-отчёт',
  test: 'Тестовый чек',
}

type Phase = 'loading' | 'ask' | 'printing' | 'printed' | 'error'

export function FiscalPrintDialog({
  receiptId,
  onClose,
  onUpdated,
}: {
  receiptId: string
  onClose: () => void
  onUpdated?: (receipt: FiscalReceipt) => void
}) {
  const [data, setData] = useState<FiscalReceiptPrintData | null>(null)
  const [phase, setPhase] = useState<Phase>('loading')
  const [error, setError] = useState('')
  // Результат печати хранится отдельно: он уже получен от ККТ и может быть
  // отправлен на сервер повторно без повторной печати.
  const [printed, setPrinted] = useState<AtolPrintResult | null>(null)
  const [saved, setSaved] = useState<FiscalReceipt | null>(null)

  useEffect(() => {
    let alive = true
    api
      .get<FiscalReceiptPrintData>(`/fiscal/receipts/${receiptId}/print`)
      .then((value) => {
        if (!alive) return
        setData(value)
        if (value.device.kind !== 'browser') {
          setPhase('error')
          setError('Устройство печатает на сервере — используйте повтор в журнале чеков.')
          return
        }
        setPhase('ask')
      })
      .catch((caught) => {
        if (!alive) return
        setPhase('error')
        setError(errorText(caught))
      })
    return () => {
      alive = false
    }
  }, [receiptId])

  async function saveResult(result: AtolPrintResult) {
    const updated = await api.post<FiscalReceipt>(`/fiscal/receipts/${receiptId}/printed`, {
      fdNumber: result.fdNumber,
      fiscalSign: result.fiscalSign,
      shiftNumber: result.shiftNumber,
      printedAt: result.printedAt,
    })
    setSaved(updated)
    setPhase('printed')
    onUpdated?.(updated)
  }

  async function print() {
    if (!data || phase === 'printing') return
    setPhase('printing')
    setError('')
    try {
      const result = await printAtolReceipt(data.device.printSettings, data.payload)
      setPrinted(result)
      await saveResult(result)
    } catch (caught) {
      setPhase('error')
      // Причину недоступности веб-сервера показываем сразу: кассир должен
      // понимать, что именно не так (CSP, CORS, локальная сеть, сервер).
      setError(await describeAtolFailure(data.device.printSettings.url, caught))
    }
  }

  async function saveOnly() {
    if (!printed || phase === 'printing') return
    setPhase('printing')
    setError('')
    try {
      await saveResult(printed)
    } catch (caught) {
      setPhase('error')
      setError(`Чек напечатан, но реквизиты не сохранены: ${errorText(caught)}`)
    }
  }

  async function skip() {
    if (phase === 'printing') return
    const confirmed = window.confirm(
      'Закрыть чек без печати? Продажа останется проведённой, а в журнале чек будет помечен «без чека».',
    )
    if (!confirmed) return
    setPhase('printing')
    setError('')
    try {
      const updated = await api.post<FiscalReceipt>(`/fiscal/receipts/${receiptId}/skip`, {
        reason: 'Чек не напечатан: закрыто вручную',
      })
      onUpdated?.(updated)
      onClose()
    } catch (caught) {
      setPhase('error')
      setError(errorText(caught))
    }
  }

  const title = data ? `Печать чека · ${TITLE[data.receipt.type]}` : 'Печать чека'
  const canPrint = Boolean(
    data && data.device.kind === 'browser' && data.receipt.status !== 'printed' &&
      data.receipt.status !== 'skipped',
  )

  return (
    <Modal title={title} onClose={onClose}>
      {phase === 'loading' && <Loading text="Готовим чек…" />}

      {phase === 'ask' && data && (
        <div className="fiscal-print">
          <div className="fiscal-print-summary">
            <span>К оплате</span>
            <b>{data.receipt.total.toFixed(2)} ₽</b>
          </div>
          <div className="hint-line">
            Чек будет напечатан на ККТ через веб-сервер АТОЛ по адресу{' '}
            <code>{data.device.printSettings.url}</code>. Продажа уже проведена, поэтому отказ от
            печати не отменяет расчёт.
          </div>
          <div className="form-actions">
            <Button type="button" variant="ghost" onClick={onClose}>
              Позже
            </Button>
            <Button type="button" variant="danger" onClick={() => void skip()}>
              Без чека
            </Button>
            <Button type="button" icon="receipt" onClick={() => void print()}>
              Напечатать чек
            </Button>
          </div>
        </div>
      )}

      {phase === 'printing' && (
        <div className="fiscal-print">
          <Loading text="ККТ печатает чек…" />
          <div className="hint-line">
            Не закрывайте вкладку: после ответа ККТ реквизиты чека сохранятся в CRM.
          </div>
        </div>
      )}

      {phase === 'printed' && saved && (
        <div className="fiscal-print">
          <div className="fiscal-print-done">
            <b>Чек напечатан</b>
            <span>
              ФД № {saved.fdNumber}
              {saved.fiscalSign ? ` · ФПД ${saved.fiscalSign}` : ''}
            </span>
          </div>
          <div className="form-actions">
            <Button type="button" icon="check" onClick={onClose}>
              Готово
            </Button>
          </div>
        </div>
      )}

      {phase === 'error' && (
        <div className="fiscal-print">
          <ErrorNote>{error}</ErrorNote>
          {printed && (
            <div className="hint-line">
              ККТ уже напечатала чек: ФД № {printed.fdNumber}. Повторная печать создаст второй
              фискальный документ — сначала сохраните реквизиты.
            </div>
          )}
          <div className="form-actions">
            <Button type="button" variant="ghost" onClick={onClose}>
              Позже
            </Button>
            {canPrint && !printed && (
              <Button type="button" variant="danger" onClick={() => void skip()}>
                Без чека
              </Button>
            )}
            {printed ? (
              <Button type="button" icon="save" onClick={() => void saveOnly()}>
                Сохранить реквизиты
              </Button>
            ) : canPrint ? (
              <Button type="button" icon="refresh" onClick={() => void print()}>
                Повторить
              </Button>
            ) : null}
          </div>
        </div>
      )}
    </Modal>
  )
}
