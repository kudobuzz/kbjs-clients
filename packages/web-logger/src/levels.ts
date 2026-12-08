export const LEVELS = ['debug', 'info', 'warn', 'error'] as const

export type Level = typeof LEVELS[number]

// Cloud Logging severities. `warn` is WARNING there: an unknown severity
// such as WARN is stored as DEFAULT
const SEVERITIES: Record<Level, string> = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR'
}

export const DEFAULT_LEVEL: Level = 'info'

export function isLevel(value: unknown): value is Level {
  return typeof value === 'string' && (LEVELS as readonly string[]).includes(value)
}

export function isEnabled(level: Level, minimum: Level): boolean {
  return LEVELS.indexOf(level) >= LEVELS.indexOf(minimum)
}

export function toSeverity(level: Level): string {
  return SEVERITIES[level]
}

/**
 * The level set in NEXT_PUBLIC_LOG_LEVEL. Next.js inlines the variable in
 * browser bundles when the expression is written out in full, as here.
 */
export function envLevel(): Level | undefined {
  let value: string | undefined
  try {
    value = process.env.NEXT_PUBLIC_LOG_LEVEL
  } catch {
    return undefined
  }
  return isLevel(value) ? value : undefined
}
