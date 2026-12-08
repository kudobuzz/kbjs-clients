import { normalizeApiPath } from '../api-error'
import { DEFAULT_LEVEL, envLevel, isEnabled, Level } from '../levels'
import { isTraceId } from '../request-id'
import { serializeError } from '../serialize-error'
import { Breadcrumb, LogContext, LogData, WireEntry } from '../types'

export interface LoggerOptions {
  /** The app's name, e.g. dashboard-mini */
  app: string
  /** The build, e.g. its commit SHA */
  release?: string
  /** Other fields to add to every entry; setContext changes them later */
  context?: Omit<LogContext, 'app' | 'release' | 'url'>
  /** Entries below this level are dropped. Default: NEXT_PUBLIC_LOG_LEVEL, else info */
  level?: Level
  /** Where entries are posted. Default: /api/log */
  endpoint?: string
  /** How long entries wait to be sent together, in ms. Default: 5000; errors wait 1000 at most */
  flushInterval?: number
  /** Send as soon as this many entries wait. Default: 20 */
  maxBatch?: number
  /** At most this many entries wait; the oldest are dropped. Default: 100 */
  maxQueue?: number
  /** An entry the same as one sent less than this long ago (in ms) is dropped. Default: 60000 */
  dedupeWindow?: number
  /** Also print entries to the browser console. Default: false */
  console?: boolean
  /** How many breadcrumbs are kept and sent with an error. Default: 20 */
  maxBreadcrumbs?: number
  /** How many times a batch that failed to send is tried again, waiting 1s, 2s, 4s… Default: 3 */
  maxRetries?: number
}

export interface BreadcrumbOptions {
  /** Record page changes. Default: true */
  navigation?: boolean
  /** Record clicks on buttons and links, by their label. Default: true */
  clicks?: boolean
  /** Record fetch calls: method, host, path with IDs as :id, status and duration. Default: true */
  fetch?: boolean
}

export interface GlobalHandlerOptions {
  /** Errors whose message matches one of these are not logged */
  ignore?: Array<string | RegExp>
}

export interface Logger {
  debug(message: string | Error, data?: LogData): void
  info(message: string | Error, data?: LogData): void
  warn(message: string | Error, data?: LogData): void
  error(message: string | Error, data?: LogData): void
  /** Adds to or changes the fields sent with every entry, e.g. once the business is known */
  setContext(context: Omit<LogContext, 'app' | 'release' | 'url'>): void
  /** Sends the waiting entries now */
  flush(): void
  /**
   * Logs uncaught errors and unhandled promise rejections.
   * @return a function that removes the handlers
   */
  installGlobalHandlers(options?: GlobalHandlerOptions): () => void
  /** Records something that happened, to be sent with the next error */
  addBreadcrumb(category: string, message: string, data?: Record<string, unknown>): void
  /**
   * Records page changes, clicks and fetch calls as breadcrumbs. Never
   * records queries, request or response bodies, or what is typed.
   * @return a function that removes the recording
   */
  installBreadcrumbs(options?: BreadcrumbOptions): () => void
}

const MAX_MESSAGE = 2000
const MAX_STACK = 16000
const MAX_DATA_BYTES = 8000
const MAX_BREADCRUMB_MESSAGE = 200
const MAX_BREADCRUMB_DATA_BYTES = 500
// sendBeacon, fetch with keepalive and the /api/log route each take 64 KB at most
const MAX_BATCH_BYTES = 60000

// Noise every app sees, from the browser rather than from the app
const DEFAULT_IGNORE: RegExp[] = [/ResizeObserver loop/]

const isBrowser = () => typeof window !== 'undefined' && typeof document !== 'undefined'

const truncate = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value)

const byteLength = (value: string) =>
  typeof TextEncoder === 'undefined' ? value.length * 3 : new TextEncoder().encode(value).length

// The data, or a marker when it is too big or can't be sent as JSON
function limitData(data: Record<string, unknown>): Record<string, unknown> {
  let json: string
  try {
    json = JSON.stringify(data)
  } catch {
    return { unserializable: true }
  }
  return byteLength(json) > MAX_DATA_BYTES ? { truncated: true, keys: Object.keys(data).slice(0, 50) } : data
}

/** Splits entries into batches of at most maxCount entries and MAX_BATCH_BYTES */
function toBatches(entries: WireEntry[], maxCount: number): WireEntry[][] {
  const batches: WireEntry[][] = []
  let batch: WireEntry[] = []
  let bytes = 0
  entries.forEach((entry) => {
    const size = byteLength(JSON.stringify(entry)) + 1
    if (batch.length > 0 && (batch.length >= maxCount || bytes + size > MAX_BATCH_BYTES)) {
      batches.push(batch)
      batch = []
      bytes = 0
    }
    batch.push(entry)
    bytes += size
  })
  if (batch.length > 0) batches.push(batch)
  return batches
}

const pathOf = (url: string) => url.split(/[?#]/)[0]

function recordNavigation(logger: Logger): () => void {
  let current = pathOf(window.location.pathname)
  const changed = () => {
    const next = pathOf(window.location.pathname)
    if (next !== current) logger.addBreadcrumb('navigation', `${current} → ${next}`)
    current = next
  }
  const history = window.history
  const { pushState, replaceState } = history
  const patchedPush: typeof pushState = function (this: History, ...args) {
    const result = pushState.apply(this, args)
    changed()
    return result
  }
  const patchedReplace: typeof replaceState = function (this: History, ...args) {
    const result = replaceState.apply(this, args)
    changed()
    return result
  }
  history.pushState = patchedPush
  history.replaceState = patchedReplace
  window.addEventListener('popstate', changed)
  return () => {
    // Only if nothing has wrapped them since
    if (history.pushState === patchedPush) history.pushState = pushState
    if (history.replaceState === patchedReplace) history.replaceState = replaceState
    window.removeEventListener('popstate', changed)
  }
}

const CLICKABLE = 'button, a, [role="button"], [role="tab"], [role="menuitem"], input[type="submit"], input[type="button"]'

function recordClicks(logger: Logger): () => void {
  const onClick = (event: Event) => {
    const target = event.target as Element | null
    const element = target && typeof target.closest === 'function' ? target.closest(CLICKABLE) : null
    if (!element) return
    // A label, never a value typed into the page
    const label =
      element.getAttribute('aria-label') ||
      element.getAttribute('data-testid') ||
      (element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60) ||
      element.getAttribute('id') ||
      ''
    logger.addBreadcrumb('click', `${element.tagName.toLowerCase()}${label ? ` "${label}"` : ''}`)
  }
  document.addEventListener('click', onClick, true)
  return () => document.removeEventListener('click', onClick, true)
}

function recordFetch(logger: Logger, endpoint: string): () => void {
  const original = window.fetch
  if (typeof original !== 'function') return () => {}
  const wrapped: typeof fetch = function (this: unknown, input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
    const method = ((init && init.method) || (typeof input === 'object' && 'method' in input ? input.method : '') || 'GET').toUpperCase()
    let host = ''
    try {
      host = new URL(url, window.location.href).host
    } catch {}
    // Not the logger's own requests
    if (pathOf(url) === endpoint || pathOf(url).endsWith(endpoint)) return original.call(this, input, init)
    const started = Date.now()
    const crumb = (status: number | string) =>
      logger.addBreadcrumb('fetch', `${method} ${host}${normalizeApiPath(url)} ${status}`, { durationMs: Date.now() - started })
    return original.call(this, input, init).then(
      (response) => {
        crumb(response.status)
        return response
      },
      (error) => {
        crumb('failed')
        throw error
      }
    )
  }
  window.fetch = wrapped
  return () => {
    if (window.fetch === wrapped) window.fetch = original
  }
}

/**
 * A logger for the browser. Entries go in batches to the app's /api/log
 * route, which writes them to Cloud Logging. On the server, e.g. while a
 * client component renders there, it does nothing; use the server export there.
 */
export function createLogger(options: LoggerOptions): Logger {
  const endpoint = options.endpoint || '/api/log'
  const minimum = options.level || envLevel() || DEFAULT_LEVEL
  const flushInterval = options.flushInterval ?? 5000
  const maxBatch = options.maxBatch ?? 20
  const maxQueue = options.maxQueue ?? 100
  const dedupeWindow = options.dedupeWindow ?? 60000
  const maxBreadcrumbs = options.maxBreadcrumbs ?? 20
  const maxRetries = options.maxRetries ?? 3

  let context: LogContext = { ...options.context, app: options.app, release: options.release }
  let queue: WireEntry[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let timerDue = Infinity
  let pageCloseListening = false
  // key → when it was last sent and how many repeats were dropped since,
  // least recently sent first
  const recent = new Map<string, { sentAt: number; dropped: number }>()
  let breadcrumbs: Breadcrumb[] = []
  // Batches waiting to be tried again, sent at once if the page closes first
  const retries = new Map<ReturnType<typeof setTimeout>, WireEntry[]>()

  const retryLater = (entries: WireEntry[], attempt: number) => {
    if (attempt >= maxRetries) return
    const delay = 1000 * 2 ** attempt * (0.8 + Math.random() * 0.4)
    const retryTimer = setTimeout(() => {
      retries.delete(retryTimer)
      send(entries, false, attempt + 1)
    }, delay)
    retries.set(retryTimer, entries)
  }

  function send(entries: WireEntry[], closing: boolean, attempt = 0): void {
    const body = JSON.stringify({ entries })
    try {
      if (closing && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        if (navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }))) return
      }
      if (typeof fetch !== 'function') return
      fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
        credentials: 'same-origin'
      }).then(
        // Not 4xx: the route rejected the batch or rate-limited it, and may
        // have written part of it already
        (response) => {
          if (response && response.status >= 500) retryLater(entries, attempt)
        },
        () => retryLater(entries, attempt)
      )
    } catch {}
  }

  const flushQueue = (closing: boolean) => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    timerDue = Infinity
    let entries = queue
    queue = []
    if (closing && retries.size > 0) {
      retries.forEach((retried, retryTimer) => {
        clearTimeout(retryTimer)
        entries = [...retried, ...entries]
      })
      retries.clear()
    }
    toBatches(entries, maxBatch).forEach((batch) => send(batch, closing))
  }

  const onPageHide = () => flushQueue(true)
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') flushQueue(true)
  }

  const listenForPageClose = () => {
    if (pageCloseListening) return
    pageCloseListening = true
    window.addEventListener('pagehide', onPageHide)
    document.addEventListener('visibilitychange', onVisibilityChange)
  }

  const scheduleFlush = (delay: number) => {
    const due = Date.now() + delay
    if (due >= timerDue) return
    if (timer !== undefined) clearTimeout(timer)
    timerDue = due
    timer = setTimeout(() => flushQueue(false), delay)
  }

  // Returns how many repeats were dropped before this entry, or -1 to drop it
  const repeatsBefore = (key: string, now: number) => {
    const seen = recent.get(key)
    if (seen && now - seen.sentAt < dedupeWindow) {
      seen.dropped++
      return -1
    }
    if (seen) recent.delete(key)
    if (recent.size >= 500) {
      recent.forEach((value, oldKey) => {
        if (now - value.sentAt >= dedupeWindow) recent.delete(oldKey)
      })
      // Still full: forget only the least recently sent, so the rest stay deduplicated
      if (recent.size >= 500) recent.delete(recent.keys().next().value as string)
    }
    recent.set(key, { sentAt: now, dropped: 0 })
    return seen ? seen.dropped : 0
  }

  const log = (level: Level, messageOrError: string | Error, data?: LogData) => {
    if (!isEnabled(level, minimum)) return
    if (!isBrowser()) return

    let entryError: unknown = data?.error
    let message: string
    if (typeof messageOrError === 'string') {
      message = messageOrError
    } else {
      entryError = entryError ?? messageOrError
      message = String((messageOrError && (messageOrError as Error).message) || messageOrError)
    }
    let rest: Record<string, unknown> | undefined
    let traceId: unknown
    if (data) {
      const { error: _omit, traceId: trace, ...others } = data
      traceId = trace
      rest = Object.keys(others).length ? others : undefined
    }

    const entry: WireEntry = {
      level,
      message: truncate(message, MAX_MESSAGE),
      time: new Date().toISOString(),
      // Without the query and hash, which can hold tokens, e.g. /external-auth?t=<access token>
      context: { ...context, url: window.location ? window.location.href.split(/[?#]/)[0] : undefined }
    }
    if (rest) entry.data = limitData(rest)
    if (isTraceId(traceId)) entry.trace = traceId
    if (level === 'error' && breadcrumbs.length > 0) entry.breadcrumbs = breadcrumbs.slice()
    if (entryError !== undefined) {
      const error = serializeError(entryError)
      error.message = truncate(error.message, MAX_MESSAGE)
      if (error.stack) error.stack = truncate(error.stack, MAX_STACK)
      entry.error = error
    }

    if (options.console && typeof console !== 'undefined') {
      const print = console[level] || console.log
      print.call(console, `[${level}] ${entry.message}`, entry.data ?? '', entryError ?? '')
    }

    const now = Date.now()
    const key = `${level}|${entry.message}|${entry.error ? `${entry.error.name}:${entry.error.message}` : ''}`
    const repeats = repeatsBefore(key, now)
    if (repeats < 0) return
    if (repeats > 0) entry.repeats = repeats

    listenForPageClose()
    queue.push(entry)
    if (queue.length > maxQueue) queue = queue.slice(queue.length - maxQueue)
    if (queue.length >= maxBatch) flushQueue(false)
    else scheduleFlush(level === 'error' ? Math.min(flushInterval, 1000) : flushInterval)
  }

  const logger: Logger = {
    debug: (message, data) => log('debug', message, data),
    info: (message, data) => log('info', message, data),
    warn: (message, data) => log('warn', message, data),
    error: (message, data) => log('error', message, data),
    setContext(next) {
      context = { ...context, ...next, app: context.app, release: context.release }
    },
    flush: () => flushQueue(false),
    addBreadcrumb(category, message, data) {
      const crumb: Breadcrumb = { time: new Date().toISOString(), category, message: truncate(message, MAX_BREADCRUMB_MESSAGE) }
      if (data) {
        let json: string | undefined
        try {
          json = JSON.stringify(data)
        } catch {}
        if (json !== undefined && byteLength(json) <= MAX_BREADCRUMB_DATA_BYTES) crumb.data = data
      }
      breadcrumbs.push(crumb)
      if (breadcrumbs.length > maxBreadcrumbs) breadcrumbs = breadcrumbs.slice(breadcrumbs.length - maxBreadcrumbs)
    },
    installBreadcrumbs(crumbOptions = {}) {
      if (!isBrowser()) return () => {}
      const removers: Array<() => void> = []
      if (crumbOptions.navigation !== false) removers.push(recordNavigation(logger))
      if (crumbOptions.clicks !== false) removers.push(recordClicks(logger))
      if (crumbOptions.fetch !== false) removers.push(recordFetch(logger, endpoint))
      return () => removers.forEach((remove) => remove())
    },
    installGlobalHandlers(handlerOptions = {}) {
      if (!isBrowser()) return () => {}
      const ignore = [...DEFAULT_IGNORE, ...(handlerOptions.ignore || [])]
      const ignored = (message: string) =>
        ignore.some((pattern) => (typeof pattern === 'string' ? message.includes(pattern) : pattern.test(message)))

      const onError = (event: ErrorEvent) => {
        const error = event.error
        const message = error instanceof Error ? error.message : event.message
        // "Script error." is all a cross-origin script's error says
        if (!error && (!message || message === 'Script error.')) return
        if (ignored(message || '')) return
        logger.error(`Uncaught error: ${message}`, {
          error: error ?? { name: 'Error', message, stack: event.filename ? `Error: ${message}\n    at ${event.filename}:${event.lineno}:${event.colno}` : undefined },
          source: 'window.onerror'
        })
      }
      const onRejection = (event: PromiseRejectionEvent) => {
        const reason = event.reason
        const message = serializeError(reason).message
        if (ignored(message)) return
        logger.error(`Unhandled rejection: ${message}`, { error: reason, source: 'unhandledrejection' })
      }

      window.addEventListener('error', onError)
      window.addEventListener('unhandledrejection', onRejection)
      return () => {
        window.removeEventListener('error', onError)
        window.removeEventListener('unhandledrejection', onRejection)
      }
    }
  }
  return logger
}
