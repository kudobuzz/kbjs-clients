import { Logger } from './logger'

/** The metric Next.js's useReportWebVitals passes, typed here so the package needs no next dependency */
export interface WebVitalMetric {
  /** e.g. LCP, INP, CLS, FCP, TTFB */
  name: string
  value: number
  id?: string
  rating?: string
  navigationType?: string
}

export interface WebVitalsOptions {
  /**
   * The share of page views reported, from 0 to 1, decided once per page
   * view so its metrics stay together. Default: 1
   */
  sampleRate?: number
}

/**
 * Logs Next.js's web vitals as info entries named "Web vital: <name>", with
 * the value, rating and page.
 * @example
 * 'use client'
 * import { useReportWebVitals } from 'next/web-vitals'
 * const reportWebVital = createWebVitalsReporter(logger)
 * export function WebVitals() {
 *   useReportWebVitals(reportWebVital)
 *   return null
 * }
 */
export function createWebVitalsReporter(logger: Logger, options: WebVitalsOptions = {}): (metric: WebVitalMetric) => void {
  const sampled = Math.random() < (options.sampleRate ?? 1)
  return (metric) => {
    if (!sampled || !metric || typeof metric.name !== 'string' || typeof metric.value !== 'number') return
    logger.info(`Web vital: ${metric.name}`, {
      webVital: {
        name: metric.name,
        // CLS is a score below 1; the others are milliseconds
        value: metric.name === 'CLS' ? Math.round(metric.value * 1000) / 1000 : Math.round(metric.value),
        rating: metric.rating,
        navigationType: metric.navigationType,
        id: metric.id
      }
    })
  }
}
