import { serializeError } from '../serialize-error'
import { REQUEST_ID_HEADER, traceIdFrom } from '../request-id'
import { stripQuery } from './redact'
import { envProjectId, formatLine, stdoutWriter, Writer } from './write'

export interface OnRequestErrorOptions {
  /** The app's name, e.g. dashboard-mini. It is the service in Error Reporting */
  app: string
  /** The build, e.g. its commit SHA. It is the version in Error Reporting */
  release?: string
  /** The Google Cloud project, to link errors to the load balancer's log of the request. Default: GOOGLE_CLOUD_PROJECT or GCLOUD_PROJECT */
  projectId?: string
  /** Where lines go. Default: stdout, which GKE ships to Cloud Logging */
  write?: Writer
}

// The arguments Next.js passes, typed here so the package needs no next dependency
interface NextRequestInfo {
  path: string
  method: string
  headers: Record<string, string | string[] | undefined>
}

interface NextErrorContext {
  routerKind?: string
  routePath?: string
  routeType?: string
  renderSource?: string
  revalidateReason?: string
}

const header = (headers: NextRequestInfo['headers'], name: string) => {
  const value = headers && headers[name]
  return Array.isArray(value) ? value[0] : value
}

/**
 * Next.js's onRequestError hook, which reports errors thrown while
 * rendering or in route handlers, server actions and middleware. Server
 * stacks are read as they are, so run the server with
 * NODE_OPTIONS=--enable-source-maps for them to point at the source.
 * @example
 * // instrumentation.ts
 * import { createOnRequestError } from '@kudobuzz/web-logger/server'
 * export const onRequestError = createOnRequestError({ app: 'dashboard-mini', release: process.env.COMMIT_SHA })
 */
export function createOnRequestError(options: OnRequestErrorOptions) {
  const write = options.write || stdoutWriter
  const projectId = options.projectId || envProjectId()

  return function onRequestError(error: unknown, request: NextRequestInfo, context: NextErrorContext = {}): void {
    try {
      const serialized = serializeError(error)
      write(
        formatLine({
          level: 'error',
          // URLs without their query, which can hold tokens and would split one route's errors
          message: `${request.method} ${stripQuery(request.path)} failed: ${serialized.message}`,
          app: options.app,
          release: options.release,
          source: 'server',
          fields: {
            requestId: header(request.headers, REQUEST_ID_HEADER),
            next: {
              routerKind: context.routerKind,
              routePath: context.routePath,
              routeType: context.routeType,
              renderSource: context.renderSource,
              revalidateReason: context.revalidateReason
            }
          },
          error: serialized,
          // Google's load balancer gives each request a trace, in X-Cloud-Trace-Context
          trace: request.headers ? traceIdFrom(request.headers) : undefined,
          projectId,
          httpRequest: {
            method: request.method,
            url: stripQuery(request.path),
            userAgent: header(request.headers, 'user-agent'),
            referrer: stripQuery(header(request.headers, 'referer') || '') || undefined
          }
        })
      )
    } catch {}
  }
}
