import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { emptyCompany } from '../shared/types.js'
import type { FiscalPrintSettings, FiscalReceiptPayload } from '../shared/types.js'
import {
  atolDeviceInfoFrom,
  atolLegacyBase,
  atolUnitCode,
  atolV2Base,
  buildAtolTask,
  checkAtolConnection,
  defaultAtolSettings,
  normalizeFnDate,
  printAtolReceipt,
  readAtolDeviceInfo,
  taxationFromAtol,
  taxationLabel,
} from '../src/atolWeb.js'

// Клиент веб-сервера АТОЛ: сборка задания, автоопределение версии API и разбор
// ответа. Тесты не требуют реальной ККТ: HTTP-сервер имитирует ДТО 10, поэтому
// проверяется протокол, а не железо. Старый WEB-сервер отвечает по путям
// /requests и /stat/requests, новый — по /api/v2/...

function settings(overrides: Partial<FiscalPrintSettings> = {}): FiscalPrintSettings {
  return {
    ...defaultAtolSettings(),
    taxationType: 'usnIncome',
    cashier: 'Иванов И.И.',
    ...overrides,
  }
}

function payload(overrides: Partial<FiscalReceiptPayload> = {}): FiscalReceiptPayload {
  return {
    saleNumber: '100',
    saleDate: '2026-11-06T12:00:00.000Z',
    pointName: 'Точка',
    company: emptyCompany(),
    cashier: 'Петров П.П.',
    customer: '',
    items: [{ name: 'Кофе', unit: 'шт', qty: 2, price: 1000, sum: 2000 }],
    payments: [{ method: 'cash', amount: 2000 }],
    total: 2000,
    operation: 'sale',
    ...overrides,
  }
}

interface FakeRequest {
  method: string
  url: string
  body: string
}

interface FakeResponse {
  statusCode: number
  setHeader: (name: string, value: string) => void
  end: (body?: string) => void
}

let server: Server | null = null

afterEach(async () => {
  if (!server) return
  await new Promise<void>((resolve, reject) => {
    server?.close((error) => (error ? reject(error) : resolve()))
  })
  server = null
})

// basePath позволяет отдать адрес так, как его вводят в настройках ККТ:
// без суффикса /api/v2 или с ним.
async function startFakeAtol(
  handler: (request: FakeRequest, response: FakeResponse) => void,
  basePath = '',
): Promise<string> {
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += String(chunk)
    })
    request.on('end', () => {
      const responder: FakeResponse = {
        statusCode: 200,
        setHeader: (name, value) => response.setHeader(name, value),
        end: (data) => {
          response.statusCode = responder.statusCode
          response.end(data)
        },
      }
      handler({ method: request.method ?? 'GET', url: request.url ?? '', body }, responder)
    })
  })
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return `http://127.0.0.1:${address.port}${basePath}`
}

function json(results: unknown[]): string {
  return JSON.stringify({ results })
}

describe('сборка задания АТОЛ', () => {
  it('продажа: позиции, НДС, оплата и кассир', () => {
    const task = buildAtolTask(settings(), payload())
    expect(task.type).toBe('sell')
    expect(task.taxationType).toBe('usnIncome')
    expect(task.total).toBe(2000)
    expect(task.operator).toEqual({ name: 'Иванов И.И.' })
    const items = task.items as Array<Record<string, unknown>>
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      type: 'position',
      name: 'Кофе',
      price: 1000,
      quantity: 2,
      amount: 2000,
      measurementUnit: 'piece',
      paymentMethod: 'fullPayment',
      paymentObject: 'commodity',
      tax: { type: 'none' },
    })
    // Поля sum/vat ККТ не понимает: чек без amount/tax отклоняется.
    expect(items[0].sum).toBeUndefined()
    expect(items[0].vat).toBeUndefined()
    expect(task.payments).toEqual([{ type: 'cash', sum: 2000 }])
  })

  it('возврат печатается как sellReturn, карта — electronically', () => {
    const task = buildAtolTask(
      settings({ vatType: 'vat20', paymentObject: 'service' }),
      payload({
        operation: 'refund',
        payments: [{ method: 'card', amount: 2000 }],
      }),
    )
    expect(task.type).toBe('sellReturn')
    expect(task.payments).toEqual([{ type: 'electronically', sum: 2000 }])
    const items = task.items as Array<Record<string, unknown>>
    expect(items[0].tax).toEqual({ type: 'vat20' })
    expect(items[0].paymentObject).toBe('service')
  })

  it('Z-отчёт закрывает смену и не содержит позиций', () => {
    const task = buildAtolTask(settings(), payload({ operation: 'z_report', items: [] }))
    expect(task).toEqual({ type: 'closeShift', operator: { name: 'Иванов И.И.' } })
  })

  it('возврат без оплаты закрывается наличными', () => {
    const task = buildAtolTask(
      settings(),
      payload({ operation: 'refund', payments: [], total: 1500 }),
    )
    expect(task.payments).toEqual([{ type: 'cash', sum: 1500 }])
  })

  it('кассир берётся из продажи, если в настройках пусто', () => {
    const task = buildAtolTask(settings({ cashier: '' }), payload())
    expect(task.operator).toEqual({ name: 'Петров П.П.' })
  })

  it('единицы измерения переводятся в коды АТОЛ', () => {
    expect(atolUnitCode('шт')).toBe('piece')
    expect(atolUnitCode('кг')).toBe('kilogram')
    expect(atolUnitCode('л')).toBe('liter')
    expect(atolUnitCode('упак')).toBe('package')
    expect(atolUnitCode('неизвестно')).toBe('piece')
  })

  it('адрес приводится к базе нужной версии API', () => {
    expect(atolLegacyBase('http://127.0.0.1:16732/api/v2/')).toBe('http://127.0.0.1:16732')
    expect(atolV2Base('http://127.0.0.1:16732')).toBe('http://127.0.0.1:16732/api/v2')
    expect(atolV2Base('http://127.0.0.1:16732/api/v2')).toBe('http://127.0.0.1:16732/api/v2')
  })
})

// Очередь заданий как у настоящего ДТО 10: POST /requests кладёт задание,
// GET /requests/{uuid} отдаёт заранее заданный результат по типу задания.
async function startQueue(
  results: Record<string, Record<string, unknown>>,
  options: { rejectObject?: boolean; pendingPolls?: number } = {},
): Promise<{ url: string; posted: Array<Record<string, unknown>> }> {
  const tasks = new Map<string, string>()
  const pending = new Map<string, number>()
  const posted: Array<Record<string, unknown>> = []
  const url = await startFakeAtol((request, response) => {
    if (request.method === 'GET' && request.url === '/stat/requests') {
      response.end('{"ready_count":0}')
      return
    }
    if (request.method === 'POST' && request.url === '/requests') {
      const body = JSON.parse(request.body) as Record<string, unknown>
      const raw = body.request
      // Одна из сборок принимает только массив: клиент пробует объект первым
      // и повторяет запрос массивом после отказа.
      if (options.rejectObject && !Array.isArray(raw)) {
        response.statusCode = 400
        response.end('request: expected array')
        return
      }
      const task = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown>
      tasks.set(String(body.uuid), String(task.type))
      posted.push(body)
      response.end(json([{ status: 'inProgress' }]))
      return
    }
    if (request.method === 'GET' && request.url.startsWith('/requests/')) {
      const uuid = request.url.replace('/requests/', '')
      const type = tasks.get(uuid)
      const result = type ? results[type] : undefined
      // Задание уже принято, но ещё не попало в очередь: сервер отвечает 404.
      const left = pending.get(uuid) ?? options.pendingPolls ?? 0
      if (!result || left > 0) {
        if (result) pending.set(uuid, left - 1)
        response.statusCode = 404
        response.end('')
        return
      }
      response.end(json([{ status: 'ready', errorCode: 0, errorDescription: '', ...result }]))
      return
    }
    response.statusCode = 404
    response.end('')
  })
  return { url, posted }
}

function taskTypes(posted: Array<Record<string, unknown>>): string[] {
  return posted.map((body) => {
    const raw = body.request
    return String(((Array.isArray(raw) ? raw[0] : raw) as { type: string }).type)
  })
}

describe('протокол веб-сервера АТОЛ', () => {
  it('старый WEB-сервер: открывает смену и печатает чек', async () => {
    const { url, posted } = await startQueue({
      getShiftStatus: { result: { shiftStatus: { state: 'closed' } } },
      openShift: { result: {} },
      sell: {
        result: {
          fiscalParams: {
            fiscalDocumentNumber: 42,
            fiscalDocumentSign: '7777777777',
            shiftNumber: 3,
          },
        },
      },
    })

    const result = await printAtolReceipt({ ...settings(), url, timeoutMs: 5_000 }, payload())
    expect(result.fdNumber).toBe('42')
    expect(result.fiscalSign).toBe('7777777777')
    expect(result.shiftNumber).toBe('3')

    // Смена закрыта — перед продажей клиент открывает её на ККТ.
    expect(taskTypes(posted)).toEqual(['getShiftStatus', 'openShift', 'sell'])
    const sell = posted[2]
    expect(typeof sell.uuid).toBe('string')
    // У старого WEB-сервера устройство выбирается в его настройках.
    expect(sell.deviceID).toBeUndefined()
    expect((sell.request as Record<string, unknown>).total).toBe(2000)
  })

  it('открытую смену не переоткрывает', async () => {
    const { url, posted } = await startQueue({
      getShiftStatus: { result: { shiftStatus: { state: 'opened' } } },
      sell: { result: { fiscalParams: { fiscalDocumentNumber: 11, fiscalDocumentSign: '5' } } },
    })
    const result = await printAtolReceipt({ ...settings(), url, timeoutMs: 5_000 }, payload())
    expect(result.fdNumber).toBe('11')
    expect(taskTypes(posted)).toEqual(['getShiftStatus', 'sell'])
  })

  it('Z-отчёт закрывает смену без дополнительных заданий', async () => {
    const { url, posted } = await startQueue({ closeShift: { result: { fiscalDocumentNumber: 12 } } })
    const result = await printAtolReceipt(
      { ...settings(), url, timeoutMs: 5_000 },
      payload({ operation: 'z_report', items: [] }),
    )
    expect(result.fdNumber).toBe('12')
    expect(taskTypes(posted)).toEqual(['closeShift'])
  })

  it('ошибку ККТ показывает текстом из errorDescription', async () => {
    const { url } = await startQueue({
      getShiftStatus: { result: { shiftStatus: { state: 'opened' } } },
      sell: { status: 'error', errorCode: 2, errorDescription: 'Нет связи с ОФД' },
    })
    await expect(
      printAtolReceipt({ ...settings(), url, timeoutMs: 5_000 }, payload()),
    ).rejects.toThrowError('Нет связи с ОФД')
  })

  it('реквизиты читаются и без обёртки fiscalParams', async () => {
    const { url } = await startQueue({
      getShiftStatus: { result: { shiftStatus: { state: 'opened' } } },
      sell: { result: { fiscalDocumentNumber: 9, fiscalDocumentSign: '555', shiftNumber: 1 } },
    })
    const result = await printAtolReceipt({ ...settings(), url, timeoutMs: 5_000 }, payload())
    expect(result.fdNumber).toBe('9')
    expect(result.fiscalSign).toBe('555')
  })

  it('если сервер не принял задание объектом, повторяет массивом', async () => {
    const { url, posted } = await startQueue(
      {
        getShiftStatus: { result: { shiftStatus: { state: 'opened' } } },
        sell: { result: { fiscalParams: { fiscalDocumentNumber: 21 } } },
      },
      { rejectObject: true },
    )
    const result = await printAtolReceipt({ ...settings(), url, timeoutMs: 5_000 }, payload())
    expect(result.fdNumber).toBe('21')
    expect(Array.isArray(posted[posted.length - 1].request)).toBe(true)
  })

  it('если задание ещё не в очереди, опрос повторяется', async () => {
    const { url } = await startQueue(
      {
        getShiftStatus: { result: { shiftStatus: { state: 'opened' } } },
        sell: { result: { fiscalParams: { fiscalDocumentNumber: 31 } } },
      },
      { pendingPolls: 2 },
    )
    const result = await printAtolReceipt({ ...settings(), url, timeoutMs: 5_000 }, payload())
    expect(result.fdNumber).toBe('31')
  })

  it('проверка связи со старым WEB-сервером: модель ККТ и статус смены', async () => {
    const { url } = await startQueue({
      getDeviceStatus: { result: { deviceStatus: { model: 'АТОЛ 30Ф' } } },
      getShiftStatus: { result: { shiftStatus: { state: 'opened', shiftNumber: 5 } } },
    })

    const result = await checkAtolConnection({ ...settings(), url })
    expect(result).toEqual({
      device: 'АТОЛ 30Ф',
      shiftOpened: true,
      shiftNumber: '5',
      api: 'legacy',
    })
  })

  it('новый API /api/v2 определяется, если старых путей нет', async () => {
    let posted = ''
    const url = await startFakeAtol((request, response) => {
      if (request.url === '/stat/requests') {
        response.statusCode = 404
        response.end('')
        return
      }
      if (request.url === '/api/v2/serverInfo') {
        response.end('{}')
        return
      }
      if (request.method === 'POST' && request.url === '/api/v2/requests') {
        posted = request.body
        response.end('{}')
        return
      }
      if (request.url.startsWith('/api/v2/requests/')) {
        response.end(
          json([
            {
              status: 'ready',
              error: { code: 0 },
              result: { fiscalDocumentNumber: 7, fiscalDocumentSign: '123', shiftNumber: 1 },
            },
          ]),
        )
        return
      }
      response.statusCode = 404
      response.end('')
    })

    const result = await printAtolReceipt(
      { ...settings(), url, deviceId: '00106106074403', timeoutMs: 5_000 },
      payload(),
    )
    expect(result.fdNumber).toBe('7')
    const body = JSON.parse(posted) as Record<string, unknown>
    expect(body.deviceID).toBe('00106106074403')
  })

  it('проверка связи с API /api/v2', async () => {
    const url = await startFakeAtol((request, response) => {
      if (request.url === '/stat/requests') {
        response.statusCode = 404
        response.end('')
        return
      }
      if (request.url === '/api/v2/serverInfo') {
        response.end(JSON.stringify({ name: 'АТОЛ' }))
        return
      }
      if (request.url.endsWith('/queryDeviceStatus')) {
        response.end(
          json([{ status: 'ready', error: { code: 0 }, result: { deviceModel: 'АТОЛ 30Ф' } }]),
        )
        return
      }
      response.end(
        json([
          { status: 'ready', error: { code: 0 }, result: { shiftStatus: { state: 'opened', shiftNumber: 5 } } },
        ]),
      )
    })

    const result = await checkAtolConnection({ ...settings(), url })
    expect(result).toEqual({
      device: 'АТОЛ 30Ф',
      shiftOpened: true,
      shiftNumber: '5',
      api: 'v2',
    })
  })

  it('недоступный веб-сервер даёт понятную ошибку', async () => {
    await expect(
      printAtolReceipt({ ...settings(), url: 'http://127.0.0.1:1', timeoutMs: 2_000 }, payload()),
    ).rejects.toThrowError(/Не удалось подключиться к веб-серверу АТОЛ/)
  })
})

describe('паспорт ККТ', () => {
  it('дата ФН приводится к YYYY-MM-DD из любого формата', () => {
    expect(normalizeFnDate('2027-03-12')).toBe('2027-03-12')
    expect(normalizeFnDate('2027-03-12T00:00:00')).toBe('2027-03-12')
    expect(normalizeFnDate('12.03.2027')).toBe('2027-03-12')
    expect(normalizeFnDate('12.03.27')).toBe('2027-03-12')
    expect(normalizeFnDate('')).toBe('')
    expect(normalizeFnDate('не дата')).toBe('')
  })

  it('СНО распознаётся по названию и по числовому коду регистрации', () => {
    expect(taxationFromAtol('usnIncome')).toBe('usnIncome')
    expect(taxationFromAtol('usnIncomeOutcome')).toBe('usnIncomeOutcome')
    expect(taxationFromAtol('patent')).toBe('patent')
    expect(taxationFromAtol('УСН доходы минус расходы')).toBe('usnIncomeOutcome')
    expect(taxationFromAtol('УСН доходы')).toBe('usnIncome')
    expect(taxationFromAtol('1')).toBe('usnIncome')
    expect(taxationFromAtol('5')).toBe('patent')
    // ЕНВД в CRM не поддерживается: пусто лучше, чем чужой режим.
    expect(taxationFromAtol('3')).toBe('')
    expect(taxationFromAtol('')).toBe('')
    expect(taxationLabel('patent')).toBe('Патент')
    expect(taxationLabel('')).toBe('не сообщена')
  })

  it('разбирает legacy-ответ: deviceStatus, shiftStatus и регистрацию', () => {
    const info = atolDeviceInfoFrom({
      device: { deviceStatus: { deviceModel: 'АТОЛ 30Ф', serialNumber: '0010123456' } },
      shift: { shiftStatus: { state: 'closed', shiftNumber: 305 } },
      registration: {
        fnNumber: '7380440800123456',
        fnEndDate: '12.03.2027',
        taxationType: 'usnIncome',
      },
    })
    expect(info.device).toBe('АТОЛ 30Ф')
    expect(info.serial).toBe('0010123456')
    expect(info.fnNumber).toBe('7380440800123456')
    expect(info.fnEndDate).toBe('2027-03-12')
    expect(info.taxationType).toBe('usnIncome')
    expect(info.shiftOpened).toBe(false)
    expect(info.shiftNumber).toBe('305')
  })

  it('разбирает ответ без вложенных объектов и с числовым кодом СНО', () => {
    const info = atolDeviceInfoFrom({
      device: { model: 'АТОЛ 11Ф', fnNumber: '9960440300123456', fnExpirationDate: '2027-01-09' },
      shift: { state: 'opened', shiftNumber: 306, documentsCount: 4 },
    })
    expect(info.device).toBe('АТОЛ 11Ф')
    expect(info.fnNumber).toBe('9960440300123456')
    expect(info.fnEndDate).toBe('2027-01-09')
    expect(info.shiftOpened).toBe(true)
    expect(info.documentsCount).toBe(4)
  })

  it('читает паспорт через старый WEB-сервер тремя заданиями', async () => {
    const { url, posted } = await startQueue({
      getDeviceStatus: {
        result: { deviceStatus: { deviceModel: 'АТОЛ 30Ф', serialNumber: '0010123456' } },
      },
      getShiftStatus: { result: { shiftStatus: { state: 'closed', shiftNumber: 305 } } },
      getRegistrationInfo: {
        result: {
          registrationInfo: {
            fnNumber: '7380440800123456',
            fnEndDate: '2027-03-12',
            taxationType: 'usnIncome',
          },
        },
      },
    })

    const info = await readAtolDeviceInfo({ ...settings(), url, timeoutMs: 5_000 })
    expect(info.device).toBe('АТОЛ 30Ф')
    expect(info.serial).toBe('0010123456')
    expect(info.fnNumber).toBe('7380440800123456')
    expect(info.fnEndDate).toBe('2027-03-12')
    expect(info.taxationType).toBe('usnIncome')
    expect(info.shiftOpened).toBe(false)
    expect(info.shiftNumber).toBe('305')
    expect(info.api).toBe('legacy')
    // Сырой ответ сохраняется для разбора спорных случаев.
    expect(info.raw).toContain('7380440800123456')
    expect(taskTypes(posted)).toEqual([
      'getDeviceStatus',
      'getShiftStatus',
      'getRegistrationInfo',
    ])
  })

  it('если WEB-сервер не отдаёт регистрацию, паспорт всё равно читается', async () => {
    const { url } = await startQueue({
      getDeviceStatus: { result: { deviceStatus: { deviceModel: 'АТОЛ 30Ф' } } },
      getShiftStatus: { result: { shiftStatus: { state: 'closed', shiftNumber: 305 } } },
    })

    const info = await readAtolDeviceInfo({ ...settings(), url, timeoutMs: 5_000 })
    expect(info.device).toBe('АТОЛ 30Ф')
    expect(info.fnNumber).toBe('')
    expect(info.taxationType).toBe('')
    expect(info.shiftNumber).toBe('305')
  })
})

