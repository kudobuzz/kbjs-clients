import { createLogger } from '../src'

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
  const fetchMock = jest.fn((..._args: any[]) => Promise.resolve({ ok: true }))
  const beacon = jest.fn((..._args: any[]) => true)
  const doc = { visibilityState: 'visible', addEventListener: add(documentListeners), removeEventListener: remove(documentListeners) }
  Object.assign(globalThis, {
    window: {
      location: { href: 'https://dashboard.kudobuzz.com/external-auth?t=access-token&bid=b1#x' },
      addEventListener: add(windowListeners),
      removeEventListener: remove(windowListeners)
    },
    document: doc,
    fetch: fetchMock
  })
  Object.defineProperty(globalThis, 'navigator', { value: { sendBeacon: beacon }, configurable: true })
  return {
    fetchMock,
    beacon,
    doc,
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
