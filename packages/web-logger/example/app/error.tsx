'use client'
import { useEffect } from 'react'
import { logger } from '@/lib/logger'

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    logger.error('Page crashed', { error })
  }, [error])
  return (
    <div>
      <h1>Something went wrong</h1>
      <p>Digest: {error.digest ?? 'none'}. The server logged the same digest.</p>
      <button onClick={reset}>Try again</button> <a href="/">Back</a>
    </div>
  )
}
