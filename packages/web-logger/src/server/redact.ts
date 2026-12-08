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

// A URL followed by its query or hash: absolute, a host and path without a
// scheme (api.kudobuzz.com/x), or a path. A host or path must start the
// string or follow a space, quote, bracket or =, so "and/or?" in prose is
// left alone
const URL_WITH_QUERY =
  /(https?:\/\/[^\s?#"'<>()]+|(?:^|(?<=[\s"'(=]))(?:(?:[a-z\d-]+\.)+[a-z]{2,}(?::\d+)?)?\/[^\s?#"'<>()]*)[?#][^\s"'<>()]*/gi

/**
 * The text with the query and hash removed from every URL in it, e.g.
 * "fetch https://a.com/x?access_token=1 failed" → "fetch https://a.com/x failed"
 */
export function stripUrls(text: string): string {
  // A stack frame's :line:column follows the query, e.g. chunk.js?dpl=abc:1:2
  return text.replace(URL_WITH_QUERY, (match, url: string) => {
    const position = match.match(/(?::\d+){1,2}$/)
    return url + (position ? position[0] : '')
  })
}

/**
 * A copy of the value with sensitive keys' values replaced, at any depth,
 * and the query and hash removed from URLs in any string
 */
export function redact<T>(value: T, depth = 0): T {
  if (typeof value === 'string') return stripUrls(value) as unknown as T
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
