'use client'
import { createLogger } from '@kudobuzz/web-logger'

export const logger = createLogger({
  app: 'web-logger-example',
  release: 'example-1',
  context: { businessId: 'example-business', storeDomain: 'example.myshopify.com' },
  // Short, so entries show in the server's output soon after each click
  flushInterval: 1000
})
