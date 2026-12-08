import { createOnRequestError } from '@kudobuzz/web-logger/server'

export const onRequestError = createOnRequestError({
  app: 'web-logger-example',
  release: 'example-1',
  projectId: process.env.GOOGLE_CLOUD_PROJECT || 'example-project'
})
