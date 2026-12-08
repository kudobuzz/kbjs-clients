import path from 'node:path'
import { createLogRoute } from '@kudobuzz/web-logger/server'

export const POST = createLogRoute({
  app: 'web-logger-example',
  release: 'example-1',
  sourceMapDir: path.join(process.cwd(), 'sourcemaps'),
  // Locally there are no proxies; the dashboards use 2 (Cloudflare and Google's load balancer)
  trustedProxies: Number(process.env.TRUSTED_PROXIES ?? 0),
  projectId: process.env.GOOGLE_CLOUD_PROJECT || 'example-project'
})
