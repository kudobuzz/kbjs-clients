import { requestIdFrom, traceIdFrom } from './request-id'

export interface ApiErrorDetails {
  /** HTTP method, e.g. POST */
  method?: string
  /** The request path or full URL. The query and origin are dropped */
  url: string
  /** HTTP status, or none when the request never got a response */
  status?: number
  /** The API's own error message */
  message?: string
  /** The API's error code */
  code?: string | number
  /** The kbx-request-id the request was sent with; read from headers when left out */
  requestId?: string
  /** The trace the request was sent with; read from headers when left out */
  traceId?: string
  /** The headers the request was sent with, e.g. from withTrace() */
  headers?: Headers | Record<string, string>
  /** True when the user cancelled the request, e.g. by leaving the page */
  cancelled?: boolean
  /** Anything else to log with it */
  data?: Record<string, unknown>
}

interface WarnAndErrorLogger {
  warn(message: string, data?: Record<string, unknown> & { traceId?: string }): void
  error(message: string, data?: Record<string, unknown> & { traceId?: string }): void
}

const ID_SEGMENT = [
  /^\d+$/, // numeric IDs
  /^[0-9a-f]{24}$/i, // Mongo ObjectIds
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // UUIDs
  /^(?=.*\d)[\w-]{16,}$/, // long tokens with digits in them
  /^[^@/\s]+@[^@/\s]+\.[a-z]{2,}$/i, // emails
  /^(?:[a-z\d-]+\.)+[a-z]{2,}$/i // domains, e.g. a store domain
]

// Endpoint names that look like domains, e.g. /reviews/export.csv
const FILE_EXTENSION = /\.(?:csv|json|xml|txt|pdf|xlsx?|zip|html?|js|css|png|jpe?g|gif|svg|webp)$/i

/**
 * The path of a URL with its IDs replaced by :id, so one endpoint's errors
 * group under one message.
 * @example normalizeApiPath('https://api.x.com/businesses/5f1a…/profiles?page=2') // '/businesses/:id/profiles'
 */
export function normalizeApiPath(url: string): string {
  let path = url.split(/[?#]/)[0]
  const origin = path.match(/^[a-z][a-z\d+.-]*:\/\/[^/]*/i)
  if (origin) path = path.slice(origin[0].length)
  if (!path.startsWith('/')) path = `/${path}`
  return path
    .split('/')
    .map((segment) => {
      let decoded = segment
      try {
        decoded = decodeURIComponent(segment)
      } catch {}
      if (FILE_EXTENSION.test(decoded)) return segment
      return ID_SEGMENT.some((pattern) => pattern.test(decoded)) ? ':id' : segment
    })
    .join('/')
}

/**
 * Logs an API error the dashboard has no message of its own for: 5xx as
 * error, anything else as warn. 401s and cancelled requests are skipped.
 * The message is the same for every error of an endpoint and status, e.g.
 * `Unmapped API error: POST /businesses/:id/profiles 500`, so repeats group
 * together; the API's message, code and request ID go in fields.
 * @return whether it was logged
 */
export function logUnmappedApiError(logger: WarnAndErrorLogger, details: ApiErrorDetails): boolean {
  const { status, cancelled } = details
  if (cancelled || status === 401) return false

  const method = (details.method || 'GET').toUpperCase()
  const path = normalizeApiPath(details.url)
  const message = `Unmapped API error: ${method} ${path} ${status === undefined ? 'no response' : status}`
  const headers = details.headers
  const traceId = details.traceId || (headers ? traceIdFrom(headers) : undefined)
  const data: Record<string, unknown> & { traceId?: string } = {
    ...details.data,
    api: {
      method,
      path,
      status,
      message: details.message,
      code: details.code,
      requestId: details.requestId || (headers ? requestIdFrom(headers) : undefined)
    }
  }
  if (traceId) data.traceId = traceId
  if (status !== undefined && status >= 500) logger.error(message, data)
  else logger.warn(message, data)
  return true
}
