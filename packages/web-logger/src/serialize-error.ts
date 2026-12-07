import { SerializedError } from './types'

export function serializeError(value: unknown): SerializedError {
  if (value instanceof Error) {
    const serialized: SerializedError = { name: value.name, message: value.message, stack: value.stack }
    const digest = (value as Error & { digest?: unknown }).digest
    if (typeof digest === 'string') serialized.digest = digest
    return serialized
  }
  if (value && typeof value === 'object' && typeof (value as Error).message === 'string') {
    const { name, message, stack } = value as Error
    return { name: typeof name === 'string' ? name : 'Error', message, stack: typeof stack === 'string' ? stack : undefined }
  }
  let message: string
  try {
    message = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)
  } catch {
    message = String(value)
  }
  return { name: 'Error', message }
}
