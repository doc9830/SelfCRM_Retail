import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { useApp } from '../context'
import type { CashShiftState } from '../../shared/types.js'
import { navigate } from '../router'
import { Icon } from './Icons'

// Уведомление о кассовой смене. Оно видно на всех экранах: продавец не должен
// узнать о незакрытой смене только в конце дня. Если смена идёт больше
// 24 часов, полоса становится красной и напоминает закрыть кассу.
export const SHIFT_CHANGED_EVENT = 'selfcrm:cash-shift-changed'

export function notifyShiftChanged(): void {
  window.dispatchEvent(new Event(SHIFT_CHANGED_EVENT))
}

export function ShiftBanner({ hidden }: { hidden?: boolean }) {
  const { can, currentPoint, setCurrentPoint } = useApp()
  const [state, setState] = useState<CashShiftState | null>(null)

  const load = useCallback(async () => {
    if (!currentPoint || !can('salesCreate')) {
      setState(null)
      return
    }
    try {
      setState(await api.get<CashShiftState>('/cash/shift/current'))
    } catch {
      setState(null)
    }
  }, [currentPoint, can])

  useEffect(() => {
    void load()
    window.addEventListener(SHIFT_CHANGED_EVENT, load)
    return () => window.removeEventListener(SHIFT_CHANGED_EVENT, load)
  }, [load])

  if (hidden || !currentPoint || !can('salesCreate')) return null
  if (!state) return null

  const ownElsewhere = Boolean(
    state.userShift && state.userShift.pointId !== currentPoint.id,
  )
  const foreignShift = Boolean(state.shift && !state.userShift)

  if (ownElsewhere) {
    return (
      <button
        type="button"
        className="shift-banner shift-banner-warn"
        onClick={() => {
          if (state.userShift) setCurrentPoint(state.userShift.pointId)
          navigate({ name: 'cash', id: null })
        }}
      >
        <Icon name="alert" size={17} />
        <span>
          Смена открыта на точке «{state.userShift?.pointName}», а выбрана «{currentPoint.name}».
          Заказы, оплата и склад доступны только в смене.
        </span>
        <span className="shift-banner-link">Перейти к смене</span>
      </button>
    )
  }

  if (foreignShift) {
    return (
      <button
        type="button"
        className="shift-banner shift-banner-warn"
        onClick={() => navigate({ name: 'cash', id: null })}
      >
        <Icon name="alert" size={17} />
        <span>
          Смена на точке «{currentPoint.name}» открыта другим сотрудником. Денежные операции
          доступны только её кассиру.
        </span>
        <span className="shift-banner-link">Касса</span>
      </button>
    )
  }

  if (!state.shift) {
    return (
      <button type="button" className="shift-banner" onClick={() => navigate({ name: 'cash', id: null })}>
        <Icon name="cash" size={17} />
        <span>
          Кассовая смена на точке «{currentPoint.name}» не открыта. Откройте её, чтобы принимать
          оплату.
        </span>
        <span className="shift-banner-link">Открыть смену</span>
      </button>
    )
  }

  return (
    <button
      type="button"
      className={state.expired ? 'shift-banner shift-banner-warn' : 'shift-banner'}
      onClick={() => navigate({ name: 'cash', id: null })}
    >
      <Icon name={state.expired ? 'alert' : 'clock'} size={17} />
      <span>
        {state.expired
          ? 'Смена длится больше 24 часов — закройте кассу, оплата и денежные операции заблокированы.'
          : `Смена на точке «${currentPoint.name}» открыта ${new Date(state.shift.openedAt).toLocaleString('ru-RU', {
              day: '2-digit',
              month: '2-digit',
              hour: '2-digit',
              minute: '2-digit',
            })}. В кассе: `}
        {!state.expired && <b>{new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' }).format(state.shift.expectedCash)}</b>}
      </span>
      <span className="shift-banner-link">Касса</span>
    </button>
  )
}
