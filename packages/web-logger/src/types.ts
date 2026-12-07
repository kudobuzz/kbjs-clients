import { Level } from './levels'

/** Fields added to every entry */
export interface LogContext {
  /** The app's name, e.g. dashboard-mini */
  app?: string
  /** The build that ran, e.g. its commit SHA */
  release?: string
  businessId?: string
  storeDomain?: string
  /** The page's URL */
  url?: string
}

export interface SerializedError {
  name: string
  message: string
  stack?: string
  /** Set by Next.js on errors from server components */
  digest?: string
}

/** One entry as the browser posts it to /api/log */
export interface WireEntry {
  level: Level
  message: string
  /** ISO 8601 */
  time: string
  context: LogContext
  data?: Record<string, unknown>
  error?: SerializedError
  /** How many times the same entry was dropped as a repeat before this one */
  repeats?: number
}

export interface WireBatch {
  entries: WireEntry[]
}

export type LogData = Record<string, unknown> & {
  /** An error to report with the entry */
  error?: unknown
}
