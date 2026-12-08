import { Level, toSeverity } from '../levels'
import { isTraceId } from '../request-id'
import { Breadcrumb, SerializedError } from '../types'
import { redact } from './redact'

export type Writer = (line: string) => void

/**
 * The Google Cloud project, which Cloud Logging needs in a trace field:
 * GOOGLE_CLOUD_PROJECT or GCLOUD_PROJECT
 */
export function envProjectId(): string | undefined {
  try {
    return process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || undefined
  } catch {
    return undefined
  }
}

export const stdoutWriter: Writer = (line) => {
  process.stdout.write(`${line}\n`)
}

const REPORTED_ERROR_EVENT = 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent'

export interface LineOptions {
  level: Level
  message: string
  time?: string
  app: string
  release?: string
  /** browser or server */
  source: 'browser' | 'server'
  fields?: Record<string, unknown>
  error?: SerializedError
  /** The error's stack as it should be reported, e.g. after source maps */
  stack?: string
  httpRequest?: { method?: string; url?: string; userAgent?: string; referrer?: string }
  /** The user Error Reporting counts the error against, e.g. the business ID */
  user?: string
  /** A trace ID, 32 hex characters */
  trace?: string
  /** The Google Cloud project, needed to link the trace */
  projectId?: string
  breadcrumbs?: Breadcrumb[]
}

/**
 * One Cloud Logging entry, as JSON. Every error entry is in Error
 * Reporting's format, whether or not an error is attached: severity ERROR,
 * the stack in stack_trace and a serviceContext. One without a stack is
 * marked as a ReportedErrorEvent with a reportLocation, which Error
 * Reporting needs to take it.
 */
export function formatLine(options: LineOptions): string {
  const { level, app, release, source, error } = options
  const line: Record<string, unknown> = {
    severity: toSeverity(level),
    level,
    message: options.message,
    time: options.time || new Date().toISOString(),
    app,
    release,
    source,
    ...options.fields
  }
  // Not httpRequest: Cloud Logging reads a top-level httpRequest as its own,
  // differently shaped, field. Errors carry it in context.httpRequest
  if (options.httpRequest) line.request = options.httpRequest
  if (isTraceId(options.trace)) {
    line.trace = options.trace
    // Cloud Logging groups entries with the same trace, e.g. with the load balancer's log of the request
    if (options.projectId) line['logging.googleapis.com/trace'] = `projects/${options.projectId}/traces/${options.trace}`
  }
  if (options.breadcrumbs && options.breadcrumbs.length > 0) line.breadcrumbs = options.breadcrumbs

  if (error) line.error = error
  if (level === 'error') {
    line.serviceContext = { service: app, ...(release ? { version: release } : {}) }
    const stack = options.stack || (error && error.stack)
    const context: Record<string, unknown> = {}
    if (options.httpRequest) context.httpRequest = options.httpRequest
    if (options.user) context.user = options.user
    if (stack && /\n\s*at /.test(stack)) {
      line.stack_trace = stack
    } else {
      // Error Reporting takes an entry without a stack only when it is
      // marked as an error event and says where it happened
      line['@type'] = REPORTED_ERROR_EVENT
      context.reportLocation = {
        filePath: (options.httpRequest && options.httpRequest.url) || source,
        lineNumber: 0,
        functionName: error ? error.name : 'log'
      }
      if (error) line.message = `${options.message}\n${error.name}: ${error.message}`
    }
    line.context = context
  }
  return JSON.stringify(redact(line))
}
