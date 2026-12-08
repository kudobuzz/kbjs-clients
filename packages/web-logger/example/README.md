# web-logger example

A Next.js 15 app for testing `@kudobuzz/web-logger` by hand. It uses the
package from this checkout (`file:..`), built in production mode the way the
dashboards will run it: minified, with source maps moved out of the public
files. Nothing is sent to Google Cloud; the log lines print in the terminal.

## Run it

Node 22:

```sh
cd packages/web-logger/example
npm install
npm run build
npm start
```

Open http://localhost:3100 and click through the page. Each button says what
the terminal should show. `npm start` prints each JSON line as a short
summary; `npm run start:raw` prints the lines as Cloud Logging would get them.

After changing the package, run `npm run build` again: Next.js bundles the
package at build time.

## What to check

- **Levels:** `debug` is off by default. To check the cut-off, build with
  `NEXT_PUBLIC_LOG_LEVEL=debug npm run build`.
- **Errors:** caught, uncaught and unhandled-rejection errors each print with a
  stack pointing at `app/page.tsx`, not at a minified chunk.
- **Secrets:** no `access_token`, `t=` or `secret-…` value appears anywhere.
- **API errors:** 500 is ERROR, 422 is WARNING, 401 isn't logged. Each logged
  one has `api.requestId` and a `trace`.
- **Breadcrumbs:** errors list the clicks, page changes and fetch calls before
  them.
- **Repeats:** the same warning five times prints once.
- **Server errors:** the server-error page prints a server line from
  `onRequestError` and a browser line from `app/error.tsx` with the same digest.
- **Source maps are private:** `curl -I http://localhost:3100/_next/static/chunks/app/page-<hash>.js.map`
  (name from `ls sourcemaps/static/chunks/app`) returns 404.
- **Body cap:** `head -c 200000 /dev/zero | curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:3100/api/log -H 'Transfer-Encoding: chunked' --data-binary @-`
  prints 413.
- **Rate limit:** one client gets 120 entries a minute. This prints 120
  `204`s and then `429`s:

  ```sh
  for i in $(seq 125); do curl -s -o /dev/null -w '%{http_code} ' -X POST localhost:3100/api/log \
    -H 'content-type: application/json' -H 'x-forwarded-for: 203.0.113.7' \
    -d '{"entries":[{"level":"info","message":"Rate limit check","context":{}}]}'; done
  ```

  The route reads the last `X-Forwarded-For` entry here (`TRUSTED_PROXIES`
  defaults to 0). The dashboards use 2, for Cloudflare and Google's load
  balancer.

## Checking Error Reporting

This app only shows the lines. To see them in Error Reporting and Cloud
Logging, deploy a dashboard with the package to staging, or run this app on
the staging cluster.
