import { describe, expect, it } from 'vitest'
import { paidMethods } from '../src/payment.js'

describe('способы оплаты в журнале продаж', () => {
  it('показывает наличные', () => {
    expect(paidMethods({ paidCash: 1500, paidCard: 0 })).toEqual([
      { method: 'cash', amount: 1500 },
    ])
  })

  it('показывает карту', () => {
    expect(paidMethods({ paidCash: 0, paidCard: 800 })).toEqual([
      { method: 'card', amount: 800 },
    ])
  })

  it('показывает оба способа при смешанной оплате', () => {
    expect(paidMethods({ paidCash: 500, paidCard: 700 })).toEqual([
      { method: 'cash', amount: 500 },
      { method: 'card', amount: 700 },
    ])
  })

  it('не показывает способ, пока денег не принято', () => {
    expect(paidMethods({ paidCash: 0, paidCard: 0 })).toEqual([])
  })
})
