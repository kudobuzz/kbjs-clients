export const dynamic = 'force-dynamic'

// Fails while rendering on the server: onRequestError reports it, and app/error.tsx shows its digest
export default function ServerError(): never {
  throw new Error('Example server render error')
}
