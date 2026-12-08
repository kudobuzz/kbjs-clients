import fs from 'fs'
import os from 'os'
import path from 'path'
import { SourceMapGenerator } from 'source-map-js'
import {
  createLogRoute,
  createOnRequestError,
  createServerLogger,
  createStackRewriter,
  redact,
  stripUrls
} from '../src/server'
import { createRateLimiter } from '../src/server/rate-limit'

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('https://app.kudobuzz.com/api/log', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '1.2.3.4, 10.0.0.1', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })

// Recent, since the route replaces a time more than a day off
const ENTRY_TIME = new Date(Date.now() - 60000).toISOString()

const entry = (overrides: Record<string, unknown> = {}) => ({
  level: 'info',
  message: 'hello',
  time: ENTRY_TIME,
  context: { app: 'spoofed', release: 'r-browser', businessId: 'b1', storeDomain: 'shop.myshopify.com', url: 'https://app.kudobuzz.com/reviews' },
  ...overrides
})

function setup(options: Partial<Parameters<typeof createLogRoute>[0]> = {}) {
  const lines: any[] = []
  const route = createLogRoute({ app: 'dashboard-mini', release: 'r-server', write: (line) => lines.push(JSON.parse(line)), ...options })
  return { route, lines }
}

describe('createLogRoute', () => {
  it('writes each entry as a Cloud Logging line', async () => {
    const { route, lines } = setup()
    const response = await route(post({ entries: [entry({ data: { tab: 'widgets' } }), entry({ level: 'warn', message: 'careful', repeats: 3 })] }))
    expect(response.status).toBe(204)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toEqual({
      severity: 'INFO',
      level: 'info',
      message: 'hello',
      time: ENTRY_TIME,
      app: 'dashboard-mini',
      release: 'r-browser',
      source: 'browser',
      businessId: 'b1',
      storeDomain: 'shop.myshopify.com',
      url: 'https://app.kudobuzz.com/reviews',
      data: { tab: 'widgets' },
      request: { url: 'https://app.kudobuzz.com/reviews' }
    })
    expect(lines[1]).toMatchObject({ severity: 'WARNING', message: 'careful', repeats: 3 })
  })

  it('writes errors in Error Reporting format', async () => {
    const { route, lines } = setup()
    const stack = 'TypeError: x is undefined\n    at render (https://cdn.kudobuzz.com/_next/static/chunks/app.js:1:10)'
    await route(post({ entries: [entry({ level: 'error', message: 'Page crashed', error: { name: 'TypeError', message: 'x is undefined', stack, digest: 'd1' } })] }, { 'user-agent': 'Chrome' }))
    expect(lines[0]).toMatchObject({
      severity: 'ERROR',
      message: 'Page crashed',
      stack_trace: stack,
      serviceContext: { service: 'dashboard-mini', version: 'r-browser' },
      context: { httpRequest: { url: 'https://app.kudobuzz.com/reviews', userAgent: 'Chrome' }, user: 'b1' },
      error: { name: 'TypeError', message: 'x is undefined', digest: 'd1' }
    })
    expect(lines[0]).not.toHaveProperty('@type')
  })

  it('marks an error without a stack as a ReportedErrorEvent', async () => {
    const { route, lines } = setup()
    await route(post({ entries: [entry({ level: 'error', message: 'Unhandled rejection: nope', error: { name: 'Error', message: 'nope' } })] }))
    expect(lines[0]).toMatchObject({
      '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
      message: 'Unhandled rejection: nope\nError: nope',
      context: { reportLocation: { filePath: 'https://app.kudobuzz.com/reviews', lineNumber: 0, functionName: 'Error' } }
    })
    expect(lines[0]).not.toHaveProperty('stack_trace')
  })

  it('uses the server release when the entry has none', async () => {
    const { route, lines } = setup()
    await route(post({ entries: [entry({ context: {} })] }))
    expect(lines[0].release).toBe('r-server')
  })

  it('drops entries below the level and invalid ones', async () => {
    const { route, lines } = setup({ level: 'info' })
    await route(post({ entries: [entry({ level: 'debug' }), entry({ level: 'loud' }), entry({ message: 42 }), null, 'x', entry({ message: 'kept' })] }))
    expect(lines.map((line) => line.message)).toEqual(['kept'])
  })

  it('takes debug when the level allows it', async () => {
    const { route, lines } = setup({ level: 'debug' })
    await route(post({ entries: [entry({ level: 'debug' })] }))
    expect(lines[0].severity).toBe('DEBUG')
  })

  it('rejects bodies that are not a batch', async () => {
    const { route, lines } = setup()
    expect((await route(post('not json'))).status).toBe(400)
    expect((await route(post({ entry: [] }))).status).toBe(400)
    expect(lines).toHaveLength(0)
  })

  it('rejects bodies over maxBodyBytes', async () => {
    const { route, lines } = setup({ maxBodyBytes: 100 })
    expect((await route(post({ entries: [entry({ message: 'x'.repeat(200) })] }))).status).toBe(413)
    expect(lines).toHaveLength(0)
  })

  it('cuts down oversized fields', async () => {
    const { route, lines } = setup()
    await route(post({ entries: [entry({ message: 'm'.repeat(5000), data: { big: 'd'.repeat(10000) } })] }))
    expect(lines[0].message.length).toBe(2001)
    expect(lines[0].data).toMatchObject({ truncated: true })
  })

  it('takes at most 50 entries a request', async () => {
    const { route, lines } = setup()
    await route(post({ entries: Array.from({ length: 60 }, (_, i) => entry({ message: `m${i}` })) }))
    expect(lines).toHaveLength(50)
  })

  it('rate-limits by the IP the load balancer added, not one the client sent', async () => {
    const { route, lines } = setup({ perClientPerMinute: 2 })
    // Google's load balancer appends "<client>, <load balancer>" to whatever the browser sent
    for (const spoofed of ['9.9.9.1', '9.9.9.2', '9.9.9.3']) {
      await route(post({ entries: [entry()] }, { 'x-forwarded-for': `${spoofed}, 1.2.3.4, 130.211.0.1` }))
    }
    expect(lines).toHaveLength(2)
    expect((await route(post({ entries: [entry()] }, { 'x-forwarded-for': '9.9.9.4, 5.6.7.8, 130.211.0.1' }))).status).toBe(204)
  })

  it('shares one allowance among requests with too few hops to trust', async () => {
    const { route, lines } = setup({ perClientPerMinute: 1 })
    await route(post({ entries: [entry()] }, { 'x-forwarded-for': '9.9.9.1' }))
    await route(post({ entries: [entry()] }, { 'x-forwarded-for': '9.9.9.2' }))
    expect(lines).toHaveLength(1)
  })

  it('reads the client IP with no proxies when told so', async () => {
    const { route, lines } = setup({ perClientPerMinute: 1, trustedProxies: 0 })
    await route(post({ entries: [entry()] }, { 'x-forwarded-for': '9.9.9.1, 1.2.3.4' }))
    await route(post({ entries: [entry()] }, { 'x-forwarded-for': '9.9.9.2, 1.2.3.4' }))
    expect(lines).toHaveLength(1)
  })

  it('rate-limits per client IP', async () => {
    const { route, lines } = setup({ perClientPerMinute: 3 })
    expect((await route(post({ entries: [entry(), entry()] }))).status).toBe(204)
    expect((await route(post({ entries: [entry(), entry()] }))).status).toBe(429)
    expect(lines).toHaveLength(3)
    expect((await route(post({ entries: [entry()] }))).status).toBe(429)
    expect((await route(post({ entries: [entry()] }, { 'x-forwarded-for': '5.6.7.8, 130.211.0.1' }))).status).toBe(204)
    expect(lines).toHaveLength(4)
  })

  it('strips secrets', async () => {
    const { route, lines } = setup()
    await route(
      post({
        entries: [
          entry({
            context: { url: 'https://dashboard.kudobuzz.com/external-auth?t=tok123&bid=b1' },
            data: {
              password: 'p',
              nested: { access_token: 'a', Authorization: 'Bearer x', ok: 1 },
              list: [{ token: 't' }],
              accessToken: 'c1',
              apiKey: 'c2',
              idToken: 'c3',
              'Refresh-Token': 'c4',
              csrfToken: 'c5',
              link: 'https://x.com/cb?access_token=c6&page=1'
            }
          })
        ]
      })
    )
    const line = JSON.stringify(lines[0])
    expect(line).not.toMatch(/tok123|"p"|Bearer x|"a"|"t"|c[1-6]/)
    expect(lines[0].url).toBe('https://dashboard.kudobuzz.com/external-auth')
    expect(lines[0].request.url).toBe('https://dashboard.kudobuzz.com/external-auth')
    expect(lines[0].data).toEqual({
      password: '[REDACTED]',
      nested: { access_token: '[REDACTED]', Authorization: '[REDACTED]', ok: 1 },
      list: [{ token: '[REDACTED]' }],
      accessToken: '[REDACTED]',
      apiKey: '[REDACTED]',
      idToken: '[REDACTED]',
      'Refresh-Token': '[REDACTED]',
      csrfToken: '[REDACTED]',
      link: 'https://x.com/cb'
    })
  })

  it('strips URLs in messages and error messages', async () => {
    const { route, lines } = setup()
    await route(post({ entries: [entry({ level: 'error', message: 'Load https://a.com/x?access_token=m1 failed', error: { name: 'Error', message: 'GET /api?token=m2 500' } })] }))
    expect(JSON.stringify(lines[0])).not.toMatch(/m1|m2/)
  })

  it('reports error entries without an error object to Error Reporting', async () => {
    const { route, lines } = setup()
    await route(post({ entries: [entry({ level: 'error', message: 'Unmapped API error: POST /reviews 500' })] }))
    expect(lines[0]).toMatchObject({
      '@type': 'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
      message: 'Unmapped API error: POST /reviews 500',
      serviceContext: { service: 'dashboard-mini', version: 'r-browser' },
      context: { reportLocation: { filePath: 'https://app.kudobuzz.com/reviews', lineNumber: 0, functionName: 'log' } }
    })
  })

  it("replaces a time more than a day off the server's clock", async () => {
    const { route, lines } = setup()
    const recent = new Date(Date.now() - 60000).toISOString()
    await route(post({ entries: [entry({ time: '1' }), entry({ time: '2099-01-01T00:00:00Z' }), entry({ time: recent })] }))
    const now = Date.now()
    expect(Math.abs(Date.parse(lines[0].time) - now)).toBeLessThan(5000)
    expect(Math.abs(Date.parse(lines[1].time) - now)).toBeLessThan(5000)
    expect(lines[2].time).toBe(recent)
  })

  it('stops reading a body without a Content-Length once it passes maxBodyBytes', async () => {
    const { route, lines } = setup({ maxBodyBytes: 1000 })
    let pulled = 0
    const body = new ReadableStream({
      pull(controller) {
        pulled++
        controller.enqueue(new TextEncoder().encode('x'.repeat(500)))
        if (pulled > 1000) controller.close()
      }
    })
    const request = new Request('https://app.kudobuzz.com/api/log', { method: 'POST', body, duplex: 'half' } as RequestInit)
    expect(request.headers.get('content-length')).toBeNull()
    expect((await route(request)).status).toBe(413)
    expect(pulled).toBeLessThan(10)
    expect(lines).toHaveLength(0)
  })

  it('counts the body limit in bytes', async () => {
    const { route } = setup({ maxBodyBytes: 1000 })
    // 400 characters, 1200 bytes
    const request = new Request('https://app.kudobuzz.com/api/log', { method: 'POST', body: JSON.stringify({ entries: [entry({ message: '€'.repeat(400) })] }) })
    expect((await route(request)).status).toBe(413)
  })

  it("links an entry to its trace with Cloud Logging's trace field", async () => {
    const { route, lines } = setup({ projectId: 'kudobuzz-projects' })
    const trace = '0af7651916cd43dd8448eb211c80319c'
    await route(post({ entries: [entry({ trace }), entry({ trace: 'not-a-trace' })] }))
    expect(lines[0]).toMatchObject({ trace, 'logging.googleapis.com/trace': `projects/kudobuzz-projects/traces/${trace}` })
    expect(lines[1]).not.toHaveProperty('trace')
    expect(lines[1]).not.toHaveProperty('logging.googleapis.com/trace')
  })

  it('keeps the trace but not the link without a project', async () => {
    const { route, lines } = setup()
    const saved = { a: process.env.GOOGLE_CLOUD_PROJECT, b: process.env.GCLOUD_PROJECT }
    delete process.env.GOOGLE_CLOUD_PROJECT
    delete process.env.GCLOUD_PROJECT
    await route(post({ entries: [entry({ trace: '0af7651916cd43dd8448eb211c80319c' })] }))
    Object.assign(process.env, Object.fromEntries(Object.entries({ GOOGLE_CLOUD_PROJECT: saved.a, GCLOUD_PROJECT: saved.b }).filter(([, v]) => v !== undefined)))
    expect(lines[0].trace).toBe('0af7651916cd43dd8448eb211c80319c')
    expect(lines[0]).not.toHaveProperty('logging.googleapis.com/trace')
  })

  it('writes valid breadcrumbs, redacted and capped', async () => {
    const { route, lines } = setup()
    const crumbs = [
      ...Array.from({ length: 35 }, (_, i) => ({ time: '2026-12-08T10:00:00Z', category: 'click', message: `button ${i}` })),
      { time: 'x', category: 'fetch', message: 'GET api.kudobuzz.com/x?access_token=crumb-secret-1 500', data: { durationMs: 12, token: 'crumb-secret-2' } },
      { category: 42, message: 'dropped' },
      'dropped'
    ]
    await route(post({ entries: [entry({ level: 'error', error: { name: 'Error', message: 'x' }, breadcrumbs: crumbs })] }))
    const written = lines[0].breadcrumbs
    expect(written.length).toBeLessThanOrEqual(30)
    expect(written[written.length - 1]).toEqual({ time: '', category: 'fetch', message: 'GET api.kudobuzz.com/x 500', data: { durationMs: 12, token: '[REDACTED]' } })
    expect(JSON.stringify(lines[0])).not.toMatch(/crumb-secret|dropped/)
  })

  it('redacts data before truncating it', async () => {
    const { route, lines } = setup()
    await route(post({ entries: [entry({ data: { accessToken: 'secret-in-big-data', rows: 'r'.repeat(10000) } })] }))
    expect(lines[0].data.truncated).toBe(true)
    expect(JSON.stringify(lines[0])).not.toContain('secret-in-big-data')
  })

  it('keeps the query out of error context too', async () => {
    const { route, lines } = setup()
    await route(post({ entries: [entry({ level: 'error', context: { url: '/external-auth?t=tok123' }, error: { name: 'Error', message: 'x' } })] }))
    expect(JSON.stringify(lines[0])).not.toContain('tok123')
  })

  describe('with source maps', () => {
    let distDir: string

    beforeAll(() => {
      distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-logger-'))
      fs.mkdirSync(path.join(distDir, 'static/chunks/app'), { recursive: true })
      const map = new SourceMapGenerator({ file: 'page-abc.js' })
      map.addMapping({ generated: { line: 1, column: 99 }, original: { line: 12, column: 4 }, source: 'webpack://_N_E/./src/app/page.tsx', name: 'helper' })
      map.addMapping({ generated: { line: 1, column: 199 }, original: { line: 3, column: 0 }, source: 'webpack://_N_E/./src/lib/x.ts', name: 'formatRating' })
      fs.writeFileSync(path.join(distDir, 'static/chunks/app/page-abc.js.map'), map.toString())
    })

    afterAll(() => fs.rmSync(distDir, { recursive: true, force: true }))

    it('rewrites Chrome and Firefox stacks to the source, keeping frames it has no map for', async () => {
      const { route, lines } = setup({ sourceMapDir: distDir })
      const chrome = [
        'TypeError: x is undefined',
        '    at a (https://dash-assets.kudobuzz.com/_next/static/chunks/app/page-abc.js:1:100)',
        '    at https://dash-assets.kudobuzz.com/_next/static/chunks/app/page-abc.js:1:200',
        '    at https://dash-assets.kudobuzz.com/_next/static/chunks/other.js:5:6'
      ].join('\n')
      const firefox = 'a@https://app.kudobuzz.com/_next/static/chunks/app/page-abc.js:1:100\n@https://app.kudobuzz.com/_next/static/chunks/missing.js:1:1'
      await route(
        post({
          entries: [
            entry({ level: 'error', error: { name: 'TypeError', message: 'x is undefined', stack: chrome } }),
            entry({ level: 'error', error: { name: 'TypeError', message: 'y is undefined', stack: firefox } })
          ]
        })
      )
      expect(lines[0].stack_trace).toBe(
        [
          'TypeError: x is undefined',
          '    at formatRating (src/app/page.tsx:12:5)',
          '    at src/lib/x.ts:3:1',
          '    at https://dash-assets.kudobuzz.com/_next/static/chunks/other.js:5:6'
        ].join('\n')
      )
      expect(lines[1].stack_trace).toBe(
        ['TypeError: y is undefined', '    at a (src/app/page.tsx:12:5)', '    at https://app.kudobuzz.com/_next/static/chunks/missing.js:1:1'].join('\n')
      )
    })

    it('never reads outside the build directory', async () => {
      fs.writeFileSync(path.join(os.tmpdir(), 'outside.js.map'), '{}')
      const rewriter = createStackRewriter(distDir)
      const stack = 'Error: x\n    at https://a.com/_next/../../outside.js:1:1\n    at https://a.com/_next/%2e%2e/%2e%2e/outside.js:1:1'
      expect(await rewriter.rewrite('Error: x', stack)).toBe(stack)
    })

    const frameIn = (file: string) => `    at https://a.com/_next/static/chunks/${file}:1:100`
    const mapped = '    at src/app/page.tsx:12:5'

    it('keeps frames it cannot parse', async () => {
      const rewriter = createStackRewriter(distDir)
      const stack = ['Error: x', frameIn('app/page-abc.js'), '    at Array.forEach (<anonymous>)', '    at async Promise.all (index 0)'].join('\n')
      expect(await rewriter.rewrite('Error: x', stack)).toBe(
        ['Error: x', mapped, '    at Array.forEach (<anonymous>)', '    at async Promise.all (index 0)'].join('\n')
      )
    })

    it('keeps frames without a source map directory', async () => {
      const stack = 'Error: x\n    at new Promise (<anonymous>)\n    at f (https://a.com/1.js:1:2)'
      expect(await createStackRewriter(undefined).rewrite('Error: x', stack)).toBe(stack)
    })

    it('looks up at most maxFrames frames a stack', async () => {
      const rewriter = createStackRewriter(distDir, { maxFrames: 2 })
      const stack = ['Error: x', ...Array.from({ length: 4 }, () => frameIn('app/page-abc.js'))].join('\n')
      const lines = (await rewriter.rewrite('Error: x', stack)).split('\n')
      expect(lines.slice(1, 3).every((line) => line.includes('src/app/page.tsx:12:5'))).toBe(true)
      expect(lines.slice(3)).toEqual([frameIn('app/page-abc.js'), frameIn('app/page-abc.js')])
    })

    it('reads at most loadsPerMinute maps, and misses do not push loaded maps out', async () => {
      let time = 0
      const rewriter = createStackRewriter(distDir, { maxMaps: 1, loadsPerMinute: 3, now: () => time })
      const one = (file: string) => rewriter.rewrite('Error: x', `Error: x\n${frameIn(file)}`)
      expect(await one('app/page-abc.js')).toBe(`Error: x\n${mapped}`)
      // Misses: two loads, then cached as missing without another load
      await one('nope-1.js')
      await one('nope-2.js')
      await one('nope-1.js')
      expect(await one('app/page-abc.js')).toBe(`Error: x\n${mapped}`)
      // The budget is spent, so a map not loaded yet is skipped until the next minute
      await one('nope-3.js')
      time = 60000
      expect(await one('app/page-abc.js')).toBe(`Error: x\n${mapped}`)
    })
  })
})

describe('redact', () => {
  it('leaves the original untouched', () => {
    const original = { token: 't', nested: { ok: true } }
    expect(redact(original)).toEqual({ token: '[REDACTED]', nested: { ok: true } })
    expect(original.token).toBe('t')
  })

  it('removes the query and hash from every URL in a string', () => {
    expect(redact({ next: '/external-auth?t=abc', cb: 'https://x.com/cb#access_token=abc' })).toEqual({ next: '/external-auth', cb: 'https://x.com/cb' })
    expect(stripUrls('fetch https://a.com/x?access_token=zz failed')).toBe('fetch https://a.com/x failed')
    expect(stripUrls('see (/a?b=1) and url=/x?t=1 here')).toBe('see (/a) and url=/x here')
    expect(stripUrls('and/or? both')).toBe('and/or? both')
    expect(stripUrls('GET api.kudobuzz.com/x?access_token=1 500')).toBe('GET api.kudobuzz.com/x 500')
  })

  it("keeps a stack frame's position after a stripped query", () => {
    expect(stripUrls('    at f (https://a.com/_next/static/chunks/1.js?dpl=dpl_123:1:2)')).toBe('    at f (https://a.com/_next/static/chunks/1.js:1:2)')
  })
})

describe('createRateLimiter', () => {
  it('grants part of a request and resets each window', () => {
    let time = 0
    const limiter = createRateLimiter({ perKey: 5, total: 8, windowMs: 1000, now: () => time })
    expect(limiter.take('a', 4)).toBe(4)
    expect(limiter.take('a', 4)).toBe(1)
    expect(limiter.take('b', 5)).toBe(3)
    expect(limiter.take('c', 1)).toBe(0)
    time = 1000
    expect(limiter.take('a', 4)).toBe(4)
  })
})

describe('createServerLogger', () => {
  it('writes lines at or above the level, errors in Error Reporting format', () => {
    const lines: any[] = []
    const logger = createServerLogger({ app: 'dashboard', release: 'r1', level: 'info', write: (line) => lines.push(JSON.parse(line)) })
    logger.debug('hidden')
    logger.info('saved', { widgetId: 'w1', secret: 's' })
    logger.error(new Error('failed'))
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ severity: 'INFO', message: 'saved', source: 'server', data: { widgetId: 'w1', secret: '[REDACTED]' } })
    expect(lines[1]).toMatchObject({ severity: 'ERROR', message: 'failed', serviceContext: { service: 'dashboard', version: 'r1' } })
    expect(lines[1].stack_trace).toMatch(/^Error: failed\n\s+at /)
  })

  it('takes a trace from data', () => {
    const lines: any[] = []
    const logger = createServerLogger({ app: 'dashboard', projectId: 'p', write: (line) => lines.push(JSON.parse(line)) })
    logger.info('called the API', { traceId: '0af7651916cd43dd8448eb211c80319c', status: 200 })
    expect(lines[0]).toMatchObject({ trace: '0af7651916cd43dd8448eb211c80319c', data: { status: 200 } })
    expect(lines[0].data).not.toHaveProperty('traceId')
  })
})

describe('createOnRequestError', () => {
  it('reports the error with the request and route', () => {
    const lines: any[] = []
    const onRequestError = createOnRequestError({ app: 'shopify-dashboard', release: 'r2', write: (line) => lines.push(JSON.parse(line)) })
    const error = Object.assign(new Error('render failed'), { digest: '123' })
    onRequestError(
      error,
      { path: '/reviews?id_token=jwt&t=tok', method: 'GET', headers: { 'kbx-request-id': 'req-1', 'user-agent': 'Chrome', cookie: 'session=1', referer: 'https://x.com/a?session=s1' } },
      { routerKind: 'App Router', routePath: '/reviews', routeType: 'render', renderSource: 'react-server-components' }
    )
    expect(lines[0]).toMatchObject({
      severity: 'ERROR',
      message: 'GET /reviews failed: render failed',
      source: 'server',
      requestId: 'req-1',
      next: { routePath: '/reviews', routeType: 'render' },
      serviceContext: { service: 'shopify-dashboard', version: 'r2' },
      context: { httpRequest: { method: 'GET', url: '/reviews', userAgent: 'Chrome', referrer: 'https://x.com/a' } },
      error: { digest: '123' }
    })
    expect(lines[0].stack_trace).toContain('render failed')
    expect(JSON.stringify(lines[0])).not.toMatch(/session=|jwt|tok/)
  })

  it("links the error to the load balancer's trace of the request", () => {
    const lines: any[] = []
    const onRequestError = createOnRequestError({ app: 'a', projectId: 'kudobuzz-projects', write: (line) => lines.push(JSON.parse(line)) })
    onRequestError(new Error('x'), { path: '/', method: 'GET', headers: { 'x-cloud-trace-context': '0AF7651916CD43DD8448EB211C80319C/123;o=1' } })
    expect(lines[0]['logging.googleapis.com/trace']).toBe('projects/kudobuzz-projects/traces/0af7651916cd43dd8448eb211c80319c')
  })

  it('never throws', () => {
    const onRequestError = createOnRequestError({ app: 'a', write: () => { throw new Error('stdout closed') } })
    expect(() => onRequestError(new Error('x'), { path: '/', method: 'GET', headers: {} })).not.toThrow()
  })
})
