import { DEFAULT_LEVEL, envLevel, isEnabled, Level } from '../levels'
import { serializeError } from '../serialize-error'
import { LogContext, LogData, WireEntry } from '../types'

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
}

const MAX_MESSAGE = 2000
const MAX_STACK = 16000
const MAX_DATA_BYTES = 8000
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

  let context: LogContext = { ...options.context, app: options.app, release: options.release }
  let queue: WireEntry[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let timerDue = Infinity
  let pageCloseListening = false
  // key → when it was last sent and how many repeats were dropped since,
  // least recently sent first
  const recent = new Map<string, { sentAt: number; dropped: number }>()

  const send = (entries: WireEntry[], closing: boolean) => {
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
      }).catch(() => {})
    } catch {}
  }

  const flushQueue = (closing: boolean) => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    timerDue = Infinity
    const entries = queue
    queue = []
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
    if (data) {
      const { error: _omit, ...others } = data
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
