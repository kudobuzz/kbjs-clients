import { logUnmappedApiError, newRequestId, normalizeApiPath, REQUEST_ID_HEADER, withRequestId } from '../src'

describe('withRequestId', () => {
  it('adds a UUID to plain headers without changing them', () => {
    const original = { Accept: 'application/json' }
    const headers = withRequestId(original)
    expect(headers[REQUEST_ID_HEADER]).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers.Accept).toBe('application/json')
    expect(original).not.toHaveProperty(REQUEST_ID_HEADER)
  })

  it('keeps an existing ID', () => {
    expect(withRequestId({ 'KBX-Request-Id': 'mine' })).toEqual({ 'KBX-Request-Id': 'mine' })
  })

  it('sets it on a Headers object', () => {
    const headers = withRequestId(new Headers())
    expect(headers.get(REQUEST_ID_HEADER)).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('generates distinct v4 UUIDs', () => {
    const a = newRequestId()
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(newRequestId()).not.toBe(a)
  })
})

describe('normalizeApiPath', () => {
  it.each([
    ['https://api.kudobuzz.com/businesses/5f1a2b3c4d5e6f7a8b9c0d1e/profiles?page=2', '/businesses/:id/profiles'],
    ['/reviews/123/replies', '/reviews/:id/replies'],
    ['/shops/my-store.myshopify.com/settings', '/shops/:id/settings'],
    ['/widgets/3fa85f64-5717-4562-b3fc-2c963f66afa6', '/widgets/:id'],
    ['/v1/reviews', '/v1/reviews'],
    ['/reviews/export.csv', '/reviews/export.csv'],
    ['/widgets/settings.json', '/widgets/settings.json'],
    ['/users/ama@shop.com/invites', '/users/:id/invites'],
    ['/shops/kudobuzz.com', '/shops/:id'],
    ['reviews/export', '/reviews/export']
  ])('%s → %s', (url, expected) => {
    expect(normalizeApiPath(url)).toBe(expected)
  })
})

describe('logUnmappedApiError', () => {
  const logger = () => ({ warn: jest.fn(), error: jest.fn() })

  it('logs 5xx as error with a stable message and the details in fields', () => {
    const log = logger()
    expect(
      logUnmappedApiError(log, {
        method: 'post',
        url: 'https://api.kudobuzz.com/businesses/5f1a2b3c4d5e6f7a8b9c0d1e/profiles',
        status: 500,
        message: 'Internal Server Error',
        code: 'E_INTERNAL',
        requestId: 'r1'
      })
    ).toBe(true)
    expect(log.error).toHaveBeenCalledWith('Unmapped API error: POST /businesses/:id/profiles 500', {
      api: {
        method: 'POST',
        path: '/businesses/:id/profiles',
        status: 500,
        message: 'Internal Server Error',
        code: 'E_INTERNAL',
        requestId: 'r1'
      }
    })
  })

  it('logs 4xx as warn', () => {
    const log = logger()
    logUnmappedApiError(log, { url: '/reviews', status: 422 })
    expect(log.warn).toHaveBeenCalledWith('Unmapped API error: GET /reviews 422', expect.anything())
    expect(log.error).not.toHaveBeenCalled()
  })

  it('logs a request with no response as warn', () => {
    const log = logger()
    logUnmappedApiError(log, { url: '/reviews' })
    expect(log.warn).toHaveBeenCalledWith('Unmapped API error: GET /reviews no response', expect.anything())
  })

  it('skips 401s and cancelled requests', () => {
    const log = logger()
    expect(logUnmappedApiError(log, { url: '/reviews', status: 401 })).toBe(false)
    expect(logUnmappedApiError(log, { url: '/reviews', status: 500, cancelled: true })).toBe(false)
    expect(log.warn).not.toHaveBeenCalled()
    expect(log.error).not.toHaveBeenCalled()
  })
})
