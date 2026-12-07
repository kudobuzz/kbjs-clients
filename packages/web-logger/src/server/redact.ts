// The keys @kudobuzz/logger redacts (it is private, so they are copied
// here), plus ones that reach a browser: Shopify puts id_token and hmac in
// the embedded app's URL, and a cookie header may be logged with a request.
// shop.token and the like are covered since nested keys are matched too.
export const REDACTED_KEYS = [
  'token',
  'authorization',
  'access_token',
  'password',
  'secret',
  'refresh_token',
  'id_token',
  'hmac',
  'cookie',
  'client_secret',
  'api_key'
]

export const REDACTED = '[REDACTED]'

const MAX_DEPTH = 8

const isRedactedKey = (key: string) => REDACTED_KEYS.includes(key.toLowerCase())

/** The URL with the values of its sensitive query parameters replaced */
export function redactUrl(url: string): string {
  const queryStart = url.indexOf('?')
  if (queryStart < 0) return url
  const hashStart = url.indexOf('#', queryStart)
  const query = url.slice(queryStart + 1, hashStart < 0 ? undefined : hashStart)
  const redacted = query
    .split('&')
    .map((pair) => {
      const name = pair.split('=')[0]
      let decoded = name
      try {
        decoded = decodeURIComponent(name)
      } catch {}
      return isRedactedKey(decoded) ? `${name}=${REDACTED}` : pair
    })
    .join('&')
  return url.slice(0, queryStart + 1) + redacted + (hashStart < 0 ? '' : url.slice(hashStart))
}

const looksLikeUrl = (value: string) => /^(https?:\/\/|\/)[^\s]*\?/i.test(value)

/**
 * A copy of the value with sensitive keys' values replaced, at any depth,
 * and sensitive query parameters replaced in any string that is a URL.
 */
export function redact<T>(value: T, depth = 0): T {
  if (typeof value === 'string') return (looksLikeUrl(value) ? redactUrl(value) : value) as unknown as T
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DEPTH) return '[Truncated]' as unknown as T
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1)) as unknown as T
  const copy: Record<string, unknown> = {}
  Object.keys(value).forEach((key) => {
    const child = (value as Record<string, unknown>)[key]
    copy[key] = isRedactedKey(key) ? REDACTED : redact(child, depth + 1)
  })
  return copy as T
}
