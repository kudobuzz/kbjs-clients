export const REQUEST_ID_HEADER = 'kbx-request-id'
/** W3C Trace Context */
export const TRACEPARENT_HEADER = 'traceparent'
/** Google Cloud's own trace header, which its load balancers read */
export const CLOUD_TRACE_HEADER = 'x-cloud-trace-context'

type HeaderBag = Headers | Record<string, string>

function randomBytes(count: number): Uint8Array {
  const bytes = new Uint8Array(count)
  const cryptoApi: Crypto | undefined = typeof crypto === 'undefined' ? undefined : crypto
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  return bytes
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * A new request ID, a v4 UUID like the ones the API generates when a
 * request has none.
 */
export function newRequestId(): string {
  const cryptoApi: Crypto | undefined = typeof crypto === 'undefined' ? undefined : crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID()

  const bytes = randomBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = toHex(bytes)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** A new trace ID: 32 hex characters, as Cloud Trace and W3C Trace Context use */
export function newTraceId(): string {
  return toHex(randomBytes(16))
}

function getHeader(headers: HeaderBag, name: string): string | undefined {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) return headers.get(name) ?? undefined
  const plain = headers as Record<string, string>
  const key = Object.keys(plain).find((candidate) => candidate.toLowerCase() === name)
  return key === undefined ? undefined : plain[key]
}

function addHeaders(headers: HeaderBag, added: Record<string, string>): HeaderBag {
  const missing = Object.keys(added).filter((name) => getHeader(headers, name) === undefined)
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    missing.forEach((name) => headers.set(name, added[name]))
    return headers
  }
  const copy: Record<string, string> = { ...(headers as Record<string, string>) }
  missing.forEach((name) => {
    copy[name] = added[name]
  })
  return copy
}

/**
 * Adds a kbx-request-id header, so the API logs the call under an ID the
 * dashboard can log too. An ID already in the headers is kept.
 * @example
 * const headers = withRequestId({ Accept: 'application/json' })
 * await fetch(url, { headers })
 * const requestId = headers[REQUEST_ID_HEADER]
 */
export function withRequestId(headers?: Headers): Headers
export function withRequestId(headers?: Record<string, string>): Record<string, string>
export function withRequestId(headers: HeaderBag = {}): HeaderBag {
  return addHeaders(headers, { [REQUEST_ID_HEADER]: newRequestId() })
}

/**
 * Adds kbx-request-id and a new trace, as traceparent and as Google's
 * X-Cloud-Trace-Context, so the call's load balancer log, and the API's
 * logs once it records the trace, share it with the dashboard's own entries.
 * Headers already there are kept. Pass the same headers to
 * logUnmappedApiError, or traceIdFrom(headers) as traceId to a log call.
 * @example
 * const headers = withTrace({ Accept: 'application/json' })
 * const response = await fetch(url, { headers })
 */
export function withTrace(headers?: Headers): Headers
export function withTrace(headers?: Record<string, string>): Record<string, string>
export function withTrace(headers: HeaderBag = {}): HeaderBag {
  const traceId = traceIdFrom(headers) || newTraceId()
  // Below 2^53, so it is exact as a number: X-Cloud-Trace-Context wants it in decimal
  const spanNumber = Math.floor(Math.random() * 2 ** 52) + 1
  const spanHex = spanNumber.toString(16).padStart(16, '0')
  return addHeaders(headers, {
    [REQUEST_ID_HEADER]: newRequestId(),
    [TRACEPARENT_HEADER]: `00-${traceId}-${spanHex}-01`,
    [CLOUD_TRACE_HEADER]: `${traceId}/${spanNumber};o=1`
  })
}

const TRACE_ID = /^[0-9a-f]{32}$/

export const isTraceId = (value: unknown): value is string =>
  typeof value === 'string' && TRACE_ID.test(value) && !/^0+$/.test(value)

/** The trace ID in traceparent or X-Cloud-Trace-Context, if either is there */
export function traceIdFrom(headers: HeaderBag | Record<string, string | string[] | undefined>): string | undefined {
  const read = (name: string) => {
    const value = getHeader(headers as HeaderBag, name) as string | string[] | undefined
    return Array.isArray(value) ? value[0] : value
  }
  const parent = read(TRACEPARENT_HEADER)
  const fromParent = parent ? parent.split('-')[1] : undefined
  if (isTraceId(fromParent)) return fromParent
  const cloud = read(CLOUD_TRACE_HEADER)
  const fromCloud = cloud ? cloud.split('/')[0].toLowerCase() : undefined
  return isTraceId(fromCloud) ? fromCloud : undefined
}

/** The kbx-request-id in the headers, if there is one */
export function requestIdFrom(headers: HeaderBag): string | undefined {
  return getHeader(headers, REQUEST_ID_HEADER)
}
