# @kudobuzz/web-logger

Logging and error reporting for the Kudobuzz Next.js dashboards. Errors go to
Cloud Error Reporting and everything else to Cloud Logging, next to the API's
logs.

The browser can't write to Google Cloud without exposing credentials, so it
posts its entries to an `/api/log` route in the app. The route writes them to
stdout as JSON, and GKE ships stdout to Cloud Logging.

Levels are `debug`, `info`, `warn` and `error`. Below `NEXT_PUBLIC_LOG_LEVEL`
(default `info`) entries are dropped, in the browser and on the server.

## Setup

```sh
npm install @kudobuzz/web-logger
```

### 1. The /api/log route

```ts
// app/api/log/route.ts
import path from 'node:path'
import { createLogRoute } from '@kudobuzz/web-logger/server'

export const POST = createLogRoute({
  app: 'dashboard-mini',
  release: process.env.COMMIT_SHA,
  // Where the browser source maps are kept; see "Source maps" below
  sourceMapDir: path.join(process.cwd(), 'sourcemaps'),
  // Behind Cloudflare and Google's load balancer; see "Behind Cloudflare" below
  trustedProxies: 2
})
```

The route:

- takes at most 50 entries and 64 KB a request (it stops reading a larger body), and cuts long fields down
- uses the server's time for an entry whose time is more than a day off
- allows 120 entries a minute per client IP and 3000 per server instance (`perClientPerMinute`, `totalPerMinute`). The client IP is the X-Forwarded-For entry added by the load balancer, not the first one, which the browser can set. `trustedProxies` (default 1, for Google's load balancer) is how many proxies append to the header after it. Requests whose header has fewer entries than that share one allowance
- removes the query and hash from every URL it logs, in any field or message, since they can hold tokens under any name, e.g. `/external-auth?t=<access token>`
- replaces secrets with `[REDACTED]`, at any depth: the values of keys such as `token`, `authorization`, `access_token`, `password`, `secret`, `refresh_token`, `id_token` and `hmac` in any case or spelling (`accessToken`, `Access-Token`), and of any key ending in `token`, `secret`, `password` or `apiKey`
- writes every `error` entry in Error Reporting's format, with or without an error attached: severity `ERROR`, `stack_trace`, and a `serviceContext` with the app as service and the release as version
- rewrites browser stack traces with the source maps in `sourceMapDir`, reading at most 30 maps a minute, keeping at most 20 in memory and looking up at most 30 frames a stack

#### Behind Cloudflare

The Kudobuzz dashboards are served through Cloudflare, then Google's load
balancer, so each adds to X-Forwarded-For:

```
<anything the browser sent>, <visitor>, <Cloudflare edge>, <Google load balancer>
```

With the default `trustedProxies: 1`, the route would take the Cloudflare
edge's address for the client's, and every visitor using the same Cloudflare
location would share one allowance. Set `trustedProxies: 2`.

This only holds while the load balancer takes traffic from Cloudflare alone.
If it accepts requests sent to it directly, the sender of such a request
chooses the address the route takes.

### 2. Server errors

```ts
// instrumentation.ts
import { createOnRequestError } from '@kudobuzz/web-logger/server'

export const onRequestError = createOnRequestError({
  app: 'dashboard-mini',
  release: process.env.COMMIT_SHA
})
```

This reports errors thrown while rendering and in route handlers, server
actions and middleware, with the request's `kbx-request-id`. The stacks point
at the server bundle; for them to point at the source, set
`experimental.serverSourceMaps: true` in `next.config` and run the server with
`NODE_OPTIONS=--enable-source-maps`.

For logging from server code:

```ts
import { createServerLogger } from '@kudobuzz/web-logger/server'

export const logger = createServerLogger({ app: 'dashboard-mini', release: process.env.COMMIT_SHA })
logger.info('Widget design saved', { widgetId })
```

### 3. The browser logger

```ts
// lib/logger.ts
'use client'
import { createLogger } from '@kudobuzz/web-logger'

export const logger = createLogger({
  app: 'dashboard-mini',
  release: process.env.NEXT_PUBLIC_COMMIT_SHA
})

logger.installGlobalHandlers()
```

```ts
logger.info('APM turned on')
logger.warn('Import skipped rows', { skipped: 3 })
logger.error(error)
logger.error('Checkout failed', { error, plan })

// Once the business is known, so every entry carries it
logger.setContext({ businessId, storeDomain })
```

Every entry carries the app, release, business ID, store domain and page URL
(without its query). `data` over 8 KB is replaced by its keys. Entries are
sent in batches of up to 20 entries and 60 KB every 5 seconds (errors within
1 second), and with
`sendBeacon` when the page is hidden or closed. An entry the same as one sent
in the last minute is dropped, and the next one sent says how many were
dropped (`repeats`).

`installGlobalHandlers()` logs uncaught errors and unhandled promise
rejections. Pass `ignore: [...]` with strings or regular expressions for
messages to skip.

In error boundaries:

```tsx
// app/error.tsx
'use client'
useEffect(() => {
  logger.error('Page crashed', { error })
}, [error])
```

`error.digest` is sent with the error, so a server-side render error can be
matched to its server log.

### 4. Request IDs and API errors

```ts
import { logUnmappedApiError, REQUEST_ID_HEADER, withRequestId } from '@kudobuzz/web-logger'

const headers = withRequestId({ Accept: 'application/json' })
const response = await fetch(url, { method, headers })

if (!response.ok && !mappedMessage) {
  logUnmappedApiError(logger, {
    method,
    url,
    status: response.status,
    message: apiError.message,
    code: apiError.code,
    requestId: headers[REQUEST_ID_HEADER]
  })
}
```

`withRequestId` adds a `kbx-request-id` header, which the API logs under, so
searching Cloud Logging for the ID finds both sides of the call.

`logUnmappedApiError` is for API errors the dashboard has no message of its
own for. It logs 5xx as `error` and anything else as `warn`, and skips 401s
and cancelled requests. The message names the endpoint with its IDs replaced,
e.g. `Unmapped API error: POST /businesses/:id/profiles 500`, so the same
error groups together; the API's message, code and request ID are in the
`api` field.

## Source maps

Stack traces from minified browser code are rewritten on the server, from the
source maps in the server image. The maps must not be publicly served:

1. Build them, in `next.config`:

   ```js
   productionBrowserSourceMaps: true
   ```

2. After `next build`, move them out of `.next/static`, which Next.js and the
   CDN serve publicly, keeping their paths:

   ```sh
   cd .next && find static -name '*.map' | while read -r f; do
     mkdir -p "../sourcemaps/$(dirname "$f")" && mv "$f" "../sourcemaps/$f"
   done
   ```

3. Copy `sourcemaps/` into the server image and set `sourceMapDir` to it.

A frame in `/_next/static/chunks/a.js` is looked up in
`<sourceMapDir>/static/chunks/a.js.map`, whatever host or `assetPrefix` it
was served from. Frames without a map are kept as they are.

## In Cloud Logging

Each line has `severity`, `level`, `message`, `app`, `release` and `source`
(`browser` or `server`), plus `businessId`, `storeDomain`, `url` and `data`
where set. For example:

```
jsonPayload.app="dashboard-mini" severity>=WARNING
jsonPayload.message:"Unmapped API error"
```

`warn` is written as severity `WARNING`, which is what Cloud Logging calls it.
