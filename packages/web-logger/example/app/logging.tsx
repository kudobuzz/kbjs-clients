'use client'
import { useEffect } from 'react'
import { useReportWebVitals } from 'next/web-vitals'
import { createWebVitalsReporter } from '@kudobuzz/web-logger'
import { logger } from '@/lib/logger'

const reportWebVital = createWebVitalsReporter(logger)

/** Turns on the global handlers, breadcrumbs and web vitals once */
export function Logging() {
  useEffect(() => {
    const removeHandlers = logger.installGlobalHandlers()
    const removeBreadcrumbs = logger.installBreadcrumbs()
    return () => {
      removeHandlers()
      removeBreadcrumbs()
    }
  }, [])
  useReportWebVitals(reportWebVital)
  return null
}
