'use client'
import Link from 'next/link'
import { logUnmappedApiError, withTrace } from '@kudobuzz/web-logger'
import { logger } from '@/lib/logger'

// Named, so the rewritten stack should point here: app/page.tsx
function saveWidgetDesign(): never {
  throw new TypeError('Cannot read properties of undefined (reading "layout")')
}

async function callApi(status: number) {
  const headers = withTrace({ Accept: 'application/json' })
  const url = `/api/fake?status=${status}&access_token=should-not-be-logged`
  const response = await fetch(url, { method: 'POST', headers })
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    const logged = logUnmappedApiError(logger, {
      method: 'POST',
      url: `/businesses/5f1a2b3c4d5e6f7a8b9c0d1e/profiles?access_token=should-not-be-logged`,
      status: response.status,
      message: body.error?.message,
      code: body.error?.code,
      headers
    })
    if (!logged) alert(`${status}: not logged, as expected`)
  }
}

const checks: Array<{ label: string; expect: string; run: () => void }> = [
  {
    label: 'Log debug, info and warn',
    expect: 'INFO and WARNING lines. No DEBUG line unless NEXT_PUBLIC_LOG_LEVEL=debug was set when building.',
    run: () => {
      logger.debug('Example debug entry')
      logger.info('Example info entry', { tab: 'widgets' })
      logger.warn('Example warn entry', { skipped: 3 })
    }
  },
  {
    label: 'Log a caught error',
    expect: 'ERROR with a stack_trace pointing at app/page.tsx (saveWidgetDesign), not a minified chunk, and the breadcrumbs of your clicks.',
    run: () => {
      try {
        saveWidgetDesign()
      } catch (error) {
        logger.error('Saving the widget design failed', { error: error as Error, widgetId: 'w1' })
      }
    }
  },
  {
    label: 'Throw an uncaught error',
    expect: 'ERROR "Uncaught error: …" from the global handler, with a source-mapped stack.',
    run: () => {
      setTimeout(() => saveWidgetDesign())
    }
  },
  {
    label: 'Reject a promise unhandled',
    expect: 'ERROR "Unhandled rejection: …".',
    run: () => {
      Promise.reject(new Error('Example unhandled rejection'))
    }
  },
  {
    label: 'API error 500',
    expect: 'ERROR "Unmapped API error: POST /businesses/:id/profiles 500" with api.requestId, a trace field, a fetch breadcrumb, and no access_token anywhere. As an error without a stack it is an Error Reporting event (@type).',
    run: () => void callApi(500)
  },
  {
    label: 'API error 422',
    expect: 'WARNING "Unmapped API error: POST /businesses/:id/profiles 422".',
    run: () => void callApi(422)
  },
  {
    label: 'API error 401',
    expect: 'Nothing logged; an alert says so.',
    run: () => void callApi(401)
  },
  {
    label: 'Log secrets',
    expect: 'Every value below shows as [REDACTED], and URLs lose their query.',
    run: () =>
      logger.info('Example entry with secrets', {
        accessToken: 'secret-1',
        nested: { password: 'secret-2', 'Refresh-Token': 'secret-3', apiKey: 'secret-4' },
        next: '/external-auth?t=secret-5&bid=b1',
        note: 'fetch https://api.kudobuzz.com/x?access_token=secret-6 failed'
      })
  },
  {
    label: 'Warn the same thing 5 times',
    expect: 'One WARNING line. Wait a minute and click again: one more line, with repeats: 4.',
    run: () => {
      for (let i = 0; i < 5; i++) logger.warn('Example repeated warning')
    }
  },
  {
    label: 'Log 60 different errors at once',
    expect: 'All 60 ERROR lines, in batches of 20, none rejected (no 413 in the browser network tab).',
    run: () => {
      for (let i = 0; i < 60; i++) {
        try {
          saveWidgetDesign()
        } catch (error) {
          logger.error(`Example burst error ${i}`, { error: error as Error })
        }
      }
    }
  }
]

export default function Home() {
  return (
    <main>
      <h1>@kudobuzz/web-logger example</h1>
      <p>
        Click a button, then look at the terminal running <code>npm start</code>. Lines arrive about a second
        later. Closing or hiding the tab sends anything waiting with sendBeacon.
      </p>
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {checks.map((check) => (
          <li key={check.label} style={{ margin: '16px 0' }}>
            <button onClick={check.run} style={{ font: 'inherit', padding: '6px 12px', cursor: 'pointer' }}>
              {check.label}
            </button>
            <div style={{ color: '#555', fontSize: 14, marginTop: 4 }}>{check.expect}</div>
          </li>
        ))}
        <li style={{ margin: '16px 0' }}>
          <Link href="/server-error">Open a page that fails on the server</Link>
          <div style={{ color: '#555', fontSize: 14, marginTop: 4 }}>
            Two lines: a server ERROR &quot;GET /server-error failed: …&quot; from onRequestError, and a browser
            ERROR &quot;Page crashed&quot; from app/error.tsx with the same digest.
          </div>
        </li>
        <li style={{ margin: '16px 0' }}>
          <Link href="/other">Go to another page</Link>
          <div style={{ color: '#555', fontSize: 14, marginTop: 4 }}>
            Then come back and log an error: its breadcrumbs include both page changes. Web vitals (INFO &quot;Web
            vital: …&quot;) are sent as the browser measures them, mostly when you leave or hide a page.
          </div>
        </li>
      </ul>
    </main>
  )
}
