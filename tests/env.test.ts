import { describe, expect, it } from 'vitest'
import { loadConfig } from '../server/env'

// Настройки читаются из окружения, поэтому проверяем разбор переменных, а не
// сам сервер. Ошибка здесь ломает запуск контейнера, а не отдельную функцию.
describe('настройки сервера', () => {
  it('по умолчанию работает по HTTP без сертификата', () => {
    const config = loadConfig({})
    expect(config.port).toBe(3000)
    expect(config.tls).toBeNull()
    expect(config.secureCookie).toBe(false)
    expect(config.healthPort).toBe(0)
  })

  it('включает HTTPS, когда заданы сертификат и ключ', () => {
    const config = loadConfig({
      PORT: '3000',
      TLS_CERT_FILE: '/etc/letsencrypt/live/crm.example.ru/fullchain.pem',
      TLS_KEY_FILE: '/etc/letsencrypt/live/crm.example.ru/privkey.pem',
    })
    expect(config.tls).toEqual({
      certFile: '/etc/letsencrypt/live/crm.example.ru/fullchain.pem',
      keyFile: '/etc/letsencrypt/live/crm.example.ru/privkey.pem',
    })
    // Cookie сразу помечается Secure: сайт открывается только по HTTPS.
    expect(config.secureCookie).toBe(true)
  })

  it('не включает HTTPS без одного из файлов', () => {
    expect(loadConfig({ TLS_CERT_FILE: '/cert.pem' }).tls).toBeNull()
    expect(loadConfig({ TLS_KEY_FILE: '/key.pem' }).tls).toBeNull()
    expect(loadConfig({ TLS_CERT_FILE: '  ', TLS_KEY_FILE: '/key.pem' }).tls).toBeNull()
  })

  it('явная настройка cookie главнее автоматической', () => {
    const config = loadConfig({
      TLS_CERT_FILE: '/cert.pem',
      TLS_KEY_FILE: '/key.pem',
      SELCRM_SECURE_COOKIE: '0',
    })
    expect(config.secureCookie).toBe(false)
  })

  it('healthcheck получает отдельный порт, но не совпадающий с основным', () => {
    expect(loadConfig({ SELCRM_HEALTH_PORT: '3001' }).healthPort).toBe(3001)
    expect(loadConfig({ PORT: '3001', SELCRM_HEALTH_PORT: '3001' }).healthPort).toBe(0)
    expect(loadConfig({ SELCRM_HEALTH_PORT: 'не число' }).healthPort).toBe(0)
  })

  it('некорректный порт заменяется на 3000', () => {
    expect(loadConfig({ PORT: 'abc' }).port).toBe(3000)
    expect(loadConfig({ PORT: '70000' }).port).toBe(3000)
  })
})
