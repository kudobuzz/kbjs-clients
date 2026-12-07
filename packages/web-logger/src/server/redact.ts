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

// accessToken, access_token and Access-Token all become accesstoken
const normalize = (key: string) => key.replace(/[_\-\s]/g, '').toLowerCase()

const NORMALIZED_KEYS = REDACTED_KEYS.map(normalize)

// Any key ending in one of these, e.g. csrfToken or clientSecret
const SENSITIVE_SUFFIXES = ['token', 'secret', 'password', 'apikey']

export function isRedactedKey(key: string): boolean {
  const normalized = normalize(key)
  return NORMALIZED_KEYS.includes(normalized) || SENSITIVE_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

/**
 * The URL without its query and hash, which can hold tokens under any name:
 * the dashboard's /external-auth?t=<access token>, Shopify's session, and so on
 */
export function stripQuery(url: string): string {
  return url.split(/[?#]/)[0]
}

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
 * Fields known to hold URLs, such as the page URL, are logged without their
 * query instead, using stripQuery.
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
