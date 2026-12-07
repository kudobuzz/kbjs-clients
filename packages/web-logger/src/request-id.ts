export const REQUEST_ID_HEADER = 'kbx-request-id'

/**
 * A new request ID, a v4 UUID like the ones the API generates when a
 * request has none.
 */
export function newRequestId(): string {
  const cryptoApi: Crypto | undefined = typeof crypto === 'undefined' ? undefined : crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID()

  const bytes = new Uint8Array(16)
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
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
export function withRequestId(
  headers: Headers | Record<string, string> = {}
): Headers | Record<string, string> {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    if (!headers.has(REQUEST_ID_HEADER)) headers.set(REQUEST_ID_HEADER, newRequestId())
    return headers
  }
  const plain = headers as Record<string, string>
  const existing = Object.keys(plain).find((key) => key.toLowerCase() === REQUEST_ID_HEADER)
  return existing ? { ...plain } : { ...plain, [REQUEST_ID_HEADER]: newRequestId() }
}
