import { DEFAULT_LEVEL, envLevel, isEnabled, isLevel, Level } from '../levels'
import { isTraceId } from '../request-id'
import { Breadcrumb, LogContext, SerializedError, WireEntry } from '../types'
import { createRateLimiter } from './rate-limit'
import { redact, stripQuery } from './redact'
import { createStackRewriter } from './stack'
import { envProjectId, formatLine, stdoutWriter, Writer } from './write'

export interface LogRouteOptions {
  /** The app's name, e.g. dashboard-mini. It is the service in Error Reporting */
  app: string
  /** The server's build, used when an entry has none */
  release?: string
  /** Entries below this level are dropped. Default: NEXT_PUBLIC_LOG_LEVEL, else info */
  level?: Level
  /**
   * The Next.js build directory holding the browser source maps, e.g.
   * path.join(process.cwd(), '.next'). Without it stacks are not rewritten
   */
  sourceMapDir?: string
  /**
   * How many proxies append to X-Forwarded-For after the client's address.
   * The client IP is read that many entries from the end, since anything
   * before it is whatever the browser sent. Default: 1, for Google's load
   * balancer, which appends the client's address and then its own
   */
  trustedProxies?: number
  /** Most entries one client IP may send a minute. Default: 120 */
  perClientPerMinute?: number
  /** Most entries this server instance takes a minute. Default: 3000 */
  totalPerMinute?: number
  /** Largest request body, in bytes. Default: 65536 */
  maxBodyBytes?: number
  /** The Google Cloud project, to link entries to their trace. Default: GOOGLE_CLOUD_PROJECT or GCLOUD_PROJECT */
  projectId?: string
  /** Where lines go. Default: stdout, which GKE ships to Cloud Logging */
  write?: Writer
}

const MAX_ENTRIES = 50
const MAX_BREADCRUMBS = 30
const MAX_BREADCRUMB_DATA_BYTES = 1000
const MAX_MESSAGE = 2000
const MAX_STACK = 16000
const MAX_FIELD = 500
const MAX_DATA_BYTES = 8000
// Further from the server's clock than this, an entry's time is replaced
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000
const CONTEXT_KEYS: Array<keyof LogContext> = ['release', 'businessId', 'storeDomain', 'url']

const str = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length > 0 ? (value.length > max ? `${value.slice(0, max)}…` : value) : undefined

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function readError(value: unknown): SerializedError | undefined {
  if (!isObject(value)) return undefined
  const message = str(value.message, MAX_MESSAGE)
  if (message === undefined) return undefined
  const error: SerializedError = { name: str(value.name, MAX_FIELD) || 'Error', message }
  const stack = str(value.stack, MAX_STACK)
  if (stack) error.stack = stack
  const digest = str(value.digest, MAX_FIELD)
  if (digest) error.digest = digest
  return error
}

function readBreadcrumbs(value: unknown): Breadcrumb[] | undefined {
  if (!Array.isArray(value)) return undefined
  const crumbs: Breadcrumb[] = []
  value.slice(-MAX_BREADCRUMBS).forEach((raw) => {
    if (!isObject(raw)) return
    const category = str(raw.category, 40)
    const message = str(raw.message, 300)
    if (!category || !message) return
    const time = str(raw.time, 40)
    const crumb: Breadcrumb = { time: time && !Number.isNaN(Date.parse(time)) ? time : '', category, message }
    if (isObject(raw.data)) {
      const data = redact(raw.data)
      try {
        if (JSON.stringify(data).length <= MAX_BREADCRUMB_DATA_BYTES) crumb.data = data
      } catch {}
    }
    crumbs.push(crumb)
  })
  return crumbs.length > 0 ? crumbs : undefined
}

function readData(value: unknown): Record<string, unknown> | undefined {
  if (!isObject(value)) return undefined
  // Before truncating: the preview is a string, which redact can't look into
  const redacted = redact(value)
  let json: string
  try {
    json = JSON.stringify(redacted)
  } catch {
    return undefined
  }
  return json.length > MAX_DATA_BYTES ? { truncated: true, preview: json.slice(0, MAX_DATA_BYTES) } : redacted
}

/** The entry if it is valid, with oversized fields cut down; otherwise undefined */
export function readEntry(value: unknown): WireEntry | undefined {
  if (!isObject(value) || !isLevel(value.level)) return undefined
  const message = str(value.message, MAX_MESSAGE)
  if (message === undefined) return undefined

  const context: LogContext = {}
  if (isObject(value.context)) {
    const raw = value.context
    CONTEXT_KEYS.forEach((key) => {
      const field = str(raw[key], key === 'url' ? MAX_MESSAGE : MAX_FIELD)
      if (field) context[key] = key === 'url' ? stripQuery(field) : field
    })
  }
  // Cloud Logging files entries by this time, and a browser's clock can be
  // wrong; a time like "1" even parses, as 2001
  const time = str(value.time, 40)
  const parsed = time ? Date.parse(time) : NaN
  const entry: WireEntry = {
    level: value.level,
    message,
    time: Math.abs(parsed - Date.now()) <= MAX_CLOCK_SKEW_MS ? new Date(parsed).toISOString() : new Date().toISOString(),
    context
  }
  const data = readData(value.data)
  if (data) entry.data = data
  const error = readError(value.error)
  if (error) entry.error = error
  if (typeof value.repeats === 'number' && value.repeats > 0) entry.repeats = Math.floor(value.repeats)
  if (isTraceId(value.trace)) entry.trace = value.trace
  const breadcrumbs = readBreadcrumbs(value.breadcrumbs)
  if (breadcrumbs) entry.breadcrumbs = breadcrumbs
  return entry
}

function clientIp(request: Request, trustedProxies: number): string {
  const forwarded = request.headers.get('x-forwarded-for')
  if (forwarded) {
    const hops = forwarded.split(',').map((hop) => hop.trim()).filter(Boolean)
    // With fewer hops than the proxies add, every one may be the browser's
    // own, so they share one allowance
    return hops.length > trustedProxies ? hops[hops.length - 1 - trustedProxies] : 'unknown'
  }
  return request.headers.get('x-real-ip') || 'unknown'
}

const empty = (status: number) => new Response(null, { status })

/**
 * The body as text, or undefined once it passes maxBytes. It is read in
 * chunks, so a body without a Content-Length is never held in full.
 */
async function readBody(request: Request, maxBytes: number): Promise<string | undefined> {
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > maxBytes) {
      reader.cancel().catch(() => {})
      return undefined
    }
    chunks.push(value)
  }
  const body = new Uint8Array(bytes)
  let offset = 0
  chunks.forEach((chunk) => {
    body.set(chunk, offset)
    offset += chunk.byteLength
  })
  return new TextDecoder().decode(body)
}

/**
 * The handler for the app's /api/log route, which takes the browser
 * logger's entries and writes them to stdout for Cloud Logging. Entries are
 * validated, rate-limited per client IP and redacted; errors' stacks are
 * rewritten from the source maps in sourceMapDir.
 * @example
 * // app/api/log/route.ts
 * import path from 'node:path'
 * import { createLogRoute } from '@kudobuzz/web-logger/server'
 * export const POST = createLogRoute({
 *   app: 'dashboard-mini',
 *   release: process.env.COMMIT_SHA,
 *   sourceMapDir: path.join(process.cwd(), '.next')
 * })
 */
export function createLogRoute(options: LogRouteOptions): (request: Request) => Promise<Response> {
  const minimum = options.level || envLevel() || DEFAULT_LEVEL
  const maxBodyBytes = options.maxBodyBytes ?? 65536
  const write = options.write || stdoutWriter
  const limiter = createRateLimiter({
    perKey: options.perClientPerMinute ?? 120,
    total: options.totalPerMinute ?? 3000
  })
  const trustedProxies = options.trustedProxies ?? 1
  const projectId = options.projectId || envProjectId()
  const stacks = createStackRewriter(options.sourceMapDir)

  return async function POST(request: Request): Promise<Response> {
    const declaredLength = Number(request.headers.get('content-length'))
    if (declaredLength > maxBodyBytes) return empty(413)

    let body: unknown
    try {
      const text = await readBody(request, maxBodyBytes)
      if (text === undefined) return empty(413)
      body = JSON.parse(text)
    } catch {
      return empty(400)
    }
    if (!isObject(body) || !Array.isArray(body.entries)) return empty(400)

    const entries = body.entries
      .slice(0, MAX_ENTRIES)
      .map(readEntry)
      .filter((entry): entry is WireEntry => entry !== undefined && isEnabled(entry.level, minimum))
    if (entries.length === 0) return empty(204)

    const allowed = limiter.take(clientIp(request, trustedProxies), entries.length)
    if (allowed === 0) return empty(429)

    const userAgent = str(request.headers.get('user-agent'), MAX_FIELD)
    const taken = entries.slice(0, allowed)
    // Together: stacks naming the same map share its load
    const rewritten = await Promise.all(
      taken.map(({ error }) =>
        error && error.stack ? stacks.rewrite(`${error.name}: ${error.message}`, error.stack).catch(() => undefined) : undefined
      )
    )
    taken.forEach((entry, index) => {
      const { context, error } = entry
      const stack = rewritten[index]
      try {
        write(
          formatLine({
            level: entry.level,
            message: entry.message,
            time: entry.time,
            app: options.app,
            release: context.release || options.release,
            source: 'browser',
            fields: {
              businessId: context.businessId,
              storeDomain: context.storeDomain,
              url: context.url,
              data: entry.data,
              repeats: entry.repeats
            },
            error,
            stack,
            httpRequest: { url: context.url, userAgent },
            user: context.businessId,
            trace: entry.trace,
            projectId,
            breadcrumbs: entry.breadcrumbs
          })
        )
      } catch {}
    })
    return empty(allowed < entries.length ? 429 : 204)
  }
}
