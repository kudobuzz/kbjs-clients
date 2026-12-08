import { DEFAULT_LEVEL, envLevel, isEnabled, Level } from '../levels'
import { serializeError } from '../serialize-error'
import { LogData } from '../types'
import { envProjectId, formatLine, stdoutWriter, Writer } from './write'

export interface ServerLoggerOptions {
  /** The app's name, e.g. dashboard-mini. It is the service in Error Reporting */
  app: string
  /** The build, e.g. its commit SHA. It is the version in Error Reporting */
  release?: string
  /** Entries below this level are dropped. Default: NEXT_PUBLIC_LOG_LEVEL, else info */
  level?: Level
  /** The Google Cloud project, to link entries to their trace. Default: GOOGLE_CLOUD_PROJECT or GCLOUD_PROJECT */
  projectId?: string
  /** Where lines go. Default: stdout, which GKE ships to Cloud Logging */
  write?: Writer
}

export interface ServerLogger {
  debug(message: string | Error, data?: LogData): void
  info(message: string | Error, data?: LogData): void
  warn(message: string | Error, data?: LogData): void
  error(message: string | Error, data?: LogData): void
}

/** A logger for server code: route handlers, server actions, server components */
export function createServerLogger(options: ServerLoggerOptions): ServerLogger {
  const minimum = options.level || envLevel() || DEFAULT_LEVEL
  const write = options.write || stdoutWriter
  const projectId = options.projectId || envProjectId()

  const log = (level: Level, messageOrError: string | Error, data?: LogData) => {
    if (!isEnabled(level, minimum)) return
    const { error: dataError, traceId, ...fields } = data || {}
    const errorValue = typeof messageOrError === 'string' ? dataError : dataError ?? messageOrError
    const message = typeof messageOrError === 'string' ? messageOrError : String(messageOrError.message || messageOrError)
    try {
      write(
        formatLine({
          level,
          message,
          app: options.app,
          release: options.release,
          source: 'server',
          fields: Object.keys(fields).length ? { data: fields } : undefined,
          error: errorValue === undefined ? undefined : serializeError(errorValue),
          trace: traceId,
          projectId
        })
      )
    } catch {}
  }

  return {
    debug: (message, data) => log('debug', message, data),
    info: (message, data) => log('info', message, data),
    warn: (message, data) => log('warn', message, data),
    error: (message, data) => log('error', message, data)
  }
}
