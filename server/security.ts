import type { RequestHandler } from 'express'
import type { ServerConfig } from './env.js'

// Заголовки безопасности ставятся для всех ответов: и для API, и для
// собранного клиента. CSP здесь строже, чем в index.html: meta-тег нужен
// dev-серверу Vite, а production-сервер выключает inline-скрипты полностью.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  // Печать чеков идёт из браузера в локальный веб-сервер АТОЛ, адрес
  // которого администратор задаёт в карточке ККТ.
  "connect-src 'self' http: https:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

export const PERMISSIONS_POLICY = [
  'camera=()',
  'microphone=()',
  'geolocation=()',
  'payment=()',
  'usb=()',
  'magnetometer=()',
  'gyroscope=()',
  'accelerometer=()',
].join(', ')

export function securityHeaders(
  config: Pick<ServerConfig, 'tls' | 'secureCookie'>,
): RequestHandler {
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY)
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none')
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY)
    // HSTS имеет смысл только на HTTPS: браузеры игнорируют его по HTTP,
    // но включаем осознанно — при TLS или Secure-cookie за прокси.
    if (config.tls || config.secureCookie || req.secure) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
    }
    next()
  }
}
