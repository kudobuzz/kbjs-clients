import { createLogger, createWebVitalsReporter, logUnmappedApiError, withTrace } from '../src'

type Listener = (event: any) => void

// A minimal window and document, enough for the logger
function setupBrowser() {
  const windowListeners: Record<string, Listener[]> = {}
  const documentListeners: Record<string, Listener[]> = {}
  const add = (store: Record<string, Listener[]>) => (type: string, listener: Listener) => {
    ;(store[type] = store[type] || []).push(listener)
  }
  const remove = (store: Record<string, Listener[]>) => (type: string, listener: Listener) => {
    store[type] = (store[type] || []).filter((l) => l !== listener)
  }
  const fetchMock = jest.fn((..._args: any[]): Promise<any> => Promise.resolve({ ok: true, status: 204 }))
  const beacon = jest.fn((..._args: any[]) => true)
  const doc = { visibilityState: 'visible', addEventListener: add(documentListeners), removeEventListener: remove(documentListeners) }
  const location = { href: 'https://dashboard.kudobuzz.com/external-auth?t=access-token&bid=b1#x', pathname: '/external-auth' }
  const history = {
    pushState(_state: unknown, _title: string, url: string) {
      location.pathname = url.split('?')[0]
    },
    replaceState(_state: unknown, _title: string, url: string) {
      location.pathname = url.split('?')[0]
    }
  }
  // The page's own fetch, separate from the one the logger sends with
  const pageFetch = jest.fn((..._args: any[]): Promise<any> => Promise.resolve({ status: 200 }))
  Object.assign(globalThis, {
    window: {
      location,
      history,
      fetch: pageFetch,
      addEventListener: add(windowListeners),
      removeEventListener: remove(windowListeners)
    },
    document: doc,
    fetch: fetchMock
  })
  Object.defineProperty(globalThis, 'navigator', { value: { sendBeacon: beacon }, configurable: true })
  return {
    fetchMock,
    pageFetch,
    beacon,
    doc,
    history,
    click: (element: any) => (documentListeners.click || []).forEach((l) => l({ target: element })),
    emit: (type: string, event: any) => (windowListeners[type] || []).forEach((l) => l(event)),
    emitDocument: (type: string) => (documentListeners[type] || []).forEach((l) => l({})),
    sent: () => fetchMock.mock.calls.map((call) => JSON.parse(call[1].body).entries).flat()
  }
}

describe('createLogger', () => {
  let browser: ReturnType<typeof setupBrowser>

  beforeEach(() => {
    // Node 22's performance is read-only; @types/jest 27 lacks jest 28's options
    ;(jest.useFakeTimers as unknown as (config: object) => void)({ doNotFake: ['performance'] })
    browser = setupBrowser()
  })

  afterEach(() => {
    jest.useRealTimers()
    delete (globalThis as any).window
    delete (globalThis as any).document
  })

  it('sends entries in one batch after the flush interval, with the context', () => {
    const logger = createLogger({ app: 'mini', release: 'abc123', context: { businessId: 'b1' } })
    logger.info('one', { tab: 'widgets' })
    logger.warn('two')
    expect(browser.fetchMock).not.toHaveBeenCalled()

    jest.advanceTimersByTime(5000)
    expect(browser.fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = browser.fetchMock.mock.calls[0]
    expect(url).toBe('/api/log')
    expect(init.keepalive).toBe(true)
    const entries = browser.sent()
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      level: 'info',
      message: 'one',
      data: { tab: 'widgets' },
      context: { app: 'mini', release: 'abc123', businessId: 'b1', url: 'https://dashboard.kudobuzz.com/external-auth' }
    })
  })

  it('never sends the URL query, which can hold tokens', () => {
    const logger = createLogger({ app: 'mini' })
    logger.info('x')
    logger.flush()
    expect(JSON.stringify(browser.sent())).not.toContain('access-token')
  })

  it('replaces data over 8 KB with its keys', () => {
    const logger = createLogger({ app: 'mini' })
    logger.info('big', { rows: 'r'.repeat(9000), page: 2 })
    logger.flush()
    expect(browser.sent()[0].data).toEqual({ truncated: true, keys: ['rows', 'page'] })
  })

  it('keeps each batch under 60 KB', () => {
    const logger = createLogger({ app: 'mini', dedupeWindow: 0 })
    const stack = `Error: x\n${'    at f (https://a.com/_next/static/chunks/1.js:1:1)\n'.repeat(300)}`.slice(0, 16000)
    for (let i = 0; i < 8; i++) logger.error(`error ${i}`, { error: Object.assign(new Error(`e${i}`), { stack }) })
    logger.flush()
    const bodies = browser.fetchMock.mock.calls.map((call) => call[1].body as string)
    expect(bodies.length).toBeGreaterThan(1)
    bodies.forEach((body) => expect(Buffer.byteLength(body)).toBeLessThanOrEqual(64 * 1024))
    expect(browser.sent()).toHaveLength(8)
  })

  describe('retries', () => {
    const flushAndSettle = async (logger: ReturnType<typeof createLogger>) => {
      logger.flush()
      await Promise.resolve()
      await Promise.resolve()
    }

    it('tries a batch again with backoff after a network error or 5xx, up to maxRetries', async () => {
      browser.fetchMock
        .mockImplementationOnce(() => Promise.reject(new TypeError('offline')))
        .mockImplementationOnce(() => Promise.resolve({ status: 503 }))
        .mockImplementationOnce(() => Promise.resolve({ status: 204 }))
      const logger = createLogger({ app: 'mini' })
      logger.info('kept')
      await flushAndSettle(logger)
      expect(browser.fetchMock).toHaveBeenCalledTimes(1)
      jest.advanceTimersByTime(1200)
      await Promise.resolve()
      await Promise.resolve()
      expect(browser.fetchMock).toHaveBeenCalledTimes(2)
      jest.advanceTimersByTime(2400)
      await Promise.resolve()
      expect(browser.fetchMock).toHaveBeenCalledTimes(3)
      jest.advanceTimersByTime(60000)
      expect(browser.fetchMock).toHaveBeenCalledTimes(3)
      expect(browser.sent().every((e: any) => e.message === 'kept')).toBe(true)
    })

    it('gives up after maxRetries', async () => {
      browser.fetchMock.mockImplementation(() => Promise.reject(new TypeError('offline')))
      const logger = createLogger({ app: 'mini', maxRetries: 2 })
      logger.info('x')
      await flushAndSettle(logger)
      for (let i = 0; i < 5; i++) {
        jest.advanceTimersByTime(10000)
        await Promise.resolve()
        await Promise.resolve()
      }
      expect(browser.fetchMock).toHaveBeenCalledTimes(3)
    })

    it('does not retry a 4xx, which the route may have partly written', async () => {
      browser.fetchMock.mockImplementation(() => Promise.resolve({ status: 429 }))
      const logger = createLogger({ app: 'mini' })
      logger.info('x')
      await flushAndSettle(logger)
      jest.advanceTimersByTime(60000)
      expect(browser.fetchMock).toHaveBeenCalledTimes(1)
    })

    it('sends waiting retries with sendBeacon when the page closes', async () => {
      browser.fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError('offline')))
      const logger = createLogger({ app: 'mini' })
      logger.info('retried')
      await flushAndSettle(logger)
      logger.info('new')
      browser.emit('pagehide', {})
      expect(browser.beacon).toHaveBeenCalledTimes(1)
      const body = JSON.parse(await (browser.beacon.mock.calls[0][1] as Blob).text())
      expect(body.entries.map((e: any) => e.message)).toEqual(['retried', 'new'])
      jest.advanceTimersByTime(60000)
      expect(browser.fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('traces', () => {
    it('sends the trace of the headers withTrace made', () => {
      const logger = createLogger({ app: 'mini' })
      const headers = withTrace({ Accept: 'application/json' })
      expect(headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
      const traceId = headers.traceparent.split('-')[1]
      expect(headers['x-cloud-trace-context']).toMatch(new RegExp(`^${traceId}/\\d+;o=1$`))
      expect(headers['kbx-request-id']).toMatch(/^[0-9a-f-]{36}$/)
      logUnmappedApiError(logger, { method: 'GET', url: '/reviews', status: 500, headers })
      logger.flush()
      const [entry] = browser.sent()
      expect(entry.trace).toBe(traceId)
      expect(entry.data.api.requestId).toBe(headers['kbx-request-id'])
      expect(entry.data).not.toHaveProperty('traceId')
    })

    it('keeps a trace already in the headers', () => {
      const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'
      expect(withTrace({ traceparent }).traceparent).toBe(traceparent)
    })

    it('ignores a trace ID that is not 32 hex characters', () => {
      const logger = createLogger({ app: 'mini' })
      logger.info('x', { traceId: 'nope' })
      logger.flush()
      expect(browser.sent()[0]).not.toHaveProperty('trace')
    })
  })

  describe('breadcrumbs', () => {
    const button = (label: string, attributes: Record<string, string> = {}) => {
      const element: any = {
        tagName: 'BUTTON',
        textContent: label,
        getAttribute: (name: string) => attributes[name] ?? null
      }
      element.closest = () => element
      return element
    }

    it('sends the last ones with errors only', () => {
      const logger = createLogger({ app: 'mini', maxBreadcrumbs: 2 })
      logger.addBreadcrumb('custom', 'one')
      logger.addBreadcrumb('custom', 'two')
      logger.addBreadcrumb('custom', 'three', { step: 3 })
      logger.info('no crumbs')
      logger.error('with crumbs')
      logger.flush()
      const [info, error] = browser.sent()
      expect(info).not.toHaveProperty('breadcrumbs')
      expect(error.breadcrumbs.map((c: any) => c.message)).toEqual(['two', 'three'])
      expect(error.breadcrumbs[1]).toMatchObject({ category: 'custom', data: { step: 3 } })
    })

    it('records page changes, clicks by label and fetch calls, and stops when removed', async () => {
      const logger = createLogger({ app: 'mini' })
      const remove = logger.installBreadcrumbs()
      const win = (globalThis as any).window
      win.history.pushState({}, '', '/reviews?token=secret')
      browser.click(button('  Save   changes '))
      browser.click(button('', { 'aria-label': 'Close dialog' }))
      browser.pageFetch.mockImplementationOnce(() => Promise.resolve({ status: 500 }))
      await win.fetch('https://api.kudobuzz.com/businesses/5f1a2b3c4d5e6f7a8b9c0d1e/profiles?access_token=x', { method: 'post' })
      await win.fetch('/api/log', { method: 'POST' })
      logger.error('boom')
      logger.flush()
      expect(browser.sent()[0].breadcrumbs.map((c: any) => `${c.category}: ${c.message}`)).toEqual([
        'navigation: /external-auth → /reviews',
        'click: button "Save changes"',
        'click: button "Close dialog"',
        'fetch: POST api.kudobuzz.com/businesses/:id/profiles 500'
      ])
      expect(JSON.stringify(browser.sent())).not.toMatch(/secret|access_token/)

      remove()
      win.history.pushState({}, '', '/settings')
      expect(win.fetch).toBe(browser.pageFetch)
    })

    it('records failed fetch calls and rethrows', async () => {
      const logger = createLogger({ app: 'mini' })
      logger.installBreadcrumbs({ navigation: false, clicks: false })
      browser.pageFetch.mockImplementationOnce(() => Promise.reject(new TypeError('offline')))
      await expect((globalThis as any).window.fetch('/reviews')).rejects.toThrow('offline')
      logger.error('boom')
      logger.flush()
      expect(browser.sent()[0].breadcrumbs[0].message).toMatch(/^GET .*\/reviews failed$/)
    })
  })

  describe('createWebVitalsReporter', () => {
    it('logs each metric as info with a stable message', () => {
      const logger = createLogger({ app: 'mini' })
      const report = createWebVitalsReporter(logger)
      report({ name: 'LCP', value: 2512.7, rating: 'needs-improvement', id: 'v1', navigationType: 'navigate' })
      report({ name: 'CLS', value: 0.123456, rating: 'good', id: 'v2' })
      logger.flush()
      expect(browser.sent()).toEqual([
        expect.objectContaining({ level: 'info', message: 'Web vital: LCP', data: { webVital: { name: 'LCP', value: 2513, rating: 'needs-improvement', navigationType: 'navigate', id: 'v1' } } }),
        expect.objectContaining({ message: 'Web vital: CLS', data: { webVital: expect.objectContaining({ value: 0.123 }) } })
      ])
    })

    it('reports nothing for a page view left out of the sample', () => {
      const logger = createLogger({ app: 'mini' })
      const report = createWebVitalsReporter(logger, { sampleRate: 0 })
      report({ name: 'LCP', value: 1 })
      logger.flush()
      expect(browser.fetchMock).not.toHaveBeenCalled()
    })
  })

  it('drops entries below the level', () => {
    const logger = createLogger({ app: 'mini', level: 'warn' })
    logger.debug('no')
    logger.info('no')
    logger.warn('yes')
    logger.flush()
    expect(browser.sent().map((e: any) => e.message)).toEqual(['yes'])
  })

  it('defaults to info, so debug is off', () => {
    const logger = createLogger({ app: 'mini' })
    logger.debug('no')
    logger.flush()
    expect(browser.fetchMock).not.toHaveBeenCalled()
  })

  it('sends errors within a second', () => {
    const logger = createLogger({ app: 'mini' })
    logger.error(new Error('boom'))
    jest.advanceTimersByTime(1000)
    const [entry] = browser.sent()
    expect(entry.message).toBe('boom')
    expect(entry.error).toMatchObject({ name: 'Error', message: 'boom' })
    expect(entry.error.stack).toContain('boom')
  })

  it('takes the error from data', () => {
    const logger = createLogger({ app: 'mini' })
    const error = Object.assign(new Error('render failed'), { digest: 'd1' })
    logger.error('Page crashed', { error, page: 'reviews' })
    logger.flush()
    const [entry] = browser.sent()
    expect(entry.message).toBe('Page crashed')
    expect(entry.data).toEqual({ page: 'reviews' })
    expect(entry.error).toMatchObject({ message: 'render failed', digest: 'd1' })
  })

  it('sends at once when maxBatch entries wait', () => {
    const logger = createLogger({ app: 'mini', maxBatch: 3 })
    logger.info('a')
    logger.info('b')
    expect(browser.fetchMock).not.toHaveBeenCalled()
    logger.info('c')
    expect(browser.fetchMock).toHaveBeenCalledTimes(1)
  })

  it('drops repeats within the window and counts them on the next one', () => {
    const logger = createLogger({ app: 'mini', dedupeWindow: 60000 })
    logger.warn('same')
    logger.warn('same')
    logger.warn('same')
    logger.warn('other')
    logger.flush()
    expect(browser.sent().map((e: any) => e.message)).toEqual(['same', 'other'])

    jest.advanceTimersByTime(60000)
    logger.warn('same')
    logger.flush()
    expect(browser.sent()[2]).toMatchObject({ message: 'same', repeats: 2 })
  })

  it('keeps deduplicating once it remembers 500 messages', () => {
    const logger = createLogger({ app: 'mini', maxBatch: 1000, maxQueue: 1000 })
    for (let i = 0; i < 400; i++) logger.info(`older ${i}`)
    logger.error('crash loop')
    // Past 500 keys: only the oldest are forgotten, not all of them
    for (let i = 0; i < 200; i++) logger.info(`newer ${i}`)
    logger.error('crash loop')
    logger.flush()
    expect(browser.sent().filter((e: any) => e.message === 'crash loop')).toHaveLength(1)
  })

  it('keeps only the newest maxQueue entries', () => {
    const logger = createLogger({ app: 'mini', maxQueue: 2, maxBatch: 100 })
    logger.info('1')
    logger.info('2')
    logger.info('3')
    logger.flush()
    expect(browser.sent().map((e: any) => e.message)).toEqual(['2', '3'])
  })

  it('uses sendBeacon when the page is hidden or closed', () => {
    const logger = createLogger({ app: 'mini' })
    logger.info('leaving')
    browser.doc.visibilityState = 'hidden'
    browser.emitDocument('visibilitychange')
    expect(browser.beacon).toHaveBeenCalledTimes(1)
    expect(browser.fetchMock).not.toHaveBeenCalled()

    logger.info('closing')
    browser.emit('pagehide', {})
    expect(browser.beacon).toHaveBeenCalledTimes(2)
  })

  it('falls back to fetch when sendBeacon refuses', () => {
    browser.beacon.mockReturnValue(false)
    const logger = createLogger({ app: 'mini' })
    logger.info('leaving')
    browser.emit('pagehide', {})
    expect(browser.fetchMock).toHaveBeenCalledTimes(1)
  })

  it('setContext adds fields but keeps app and release', () => {
    const logger = createLogger({ app: 'mini', release: 'r1' })
    logger.setContext({ storeDomain: 'shop.myshopify.com', app: 'other' } as any)
    logger.info('x')
    logger.flush()
    expect(browser.sent()[0].context).toMatchObject({ app: 'mini', release: 'r1', storeDomain: 'shop.myshopify.com' })
  })

  it('does nothing outside a browser', () => {
    delete (globalThis as any).window
    const logger = createLogger({ app: 'mini' })
    logger.error('server side')
    logger.flush()
    expect(browser.fetchMock).not.toHaveBeenCalled()
  })

  it('never throws when sending fails', () => {
    browser.fetchMock.mockImplementation(() => {
      throw new Error('offline')
    })
    const logger = createLogger({ app: 'mini' })
    logger.info('x')
    expect(() => logger.flush()).not.toThrow()
  })

  describe('installGlobalHandlers', () => {
    it('logs uncaught errors and unhandled rejections, and can be removed', () => {
      const logger = createLogger({ app: 'mini' })
      const uninstall = logger.installGlobalHandlers()
      browser.emit('error', { error: new Error('uncaught'), message: 'uncaught' })
      browser.emit('unhandledrejection', { reason: new Error('rejected') })
      browser.emit('unhandledrejection', { reason: 'just a string' })
      logger.flush()
      expect(browser.sent().map((e: any) => e.message)).toEqual([
        'Uncaught error: uncaught',
        'Unhandled rejection: rejected',
        'Unhandled rejection: just a string'
      ])
      expect(browser.sent()[0].error.message).toBe('uncaught')

      uninstall()
      browser.emit('error', { error: new Error('after') })
      logger.flush()
      expect(browser.sent()).toHaveLength(3)
    })

    it('skips cross-origin script errors and ignored messages', () => {
      const logger = createLogger({ app: 'mini' })
      logger.installGlobalHandlers({ ignore: ['extension://', /^chunk/] })
      browser.emit('error', { message: 'Script error.' })
      browser.emit('error', { error: new Error('ResizeObserver loop completed with undelivered notifications.') })
      browser.emit('error', { error: new Error('failed in extension://abc') })
      browser.emit('unhandledrejection', { reason: new Error('chunk 12 failed') })
      logger.flush()
      expect(browser.fetchMock).not.toHaveBeenCalled()
    })

    it('builds a stack from the event when there is no error object', () => {
      const logger = createLogger({ app: 'mini' })
      logger.installGlobalHandlers()
      browser.emit('error', { message: 'x is undefined', filename: 'https://a.com/_next/static/chunks/1.js', lineno: 1, colno: 50 })
      logger.flush()
      expect(browser.sent()[0].error.stack).toBe('Error: x is undefined\n    at https://a.com/_next/static/chunks/1.js:1:50')
    })
  })
})
