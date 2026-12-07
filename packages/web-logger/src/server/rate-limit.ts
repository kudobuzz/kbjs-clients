export interface RateLimiter {
  /** Takes up to `count` from the key's allowance; returns how many it got */
  take(key: string, count: number): number
}

/**
 * Allows `perKey` units per key and `total` units overall in each window.
 * Kept in memory, so each server instance has its own allowance.
 */
export function createRateLimiter({
  perKey,
  total,
  windowMs = 60000,
  now = Date.now
}: {
  perKey: number
  total: number
  windowMs?: number
  now?: () => number
}): RateLimiter {
  let windowStart = now()
  let used = 0
  let usedByKey = new Map<string, number>()

  return {
    take(key, count) {
      const time = now()
      if (time - windowStart >= windowMs) {
        windowStart = time
        used = 0
        usedByKey = new Map()
      }
      const keyUsed = usedByKey.get(key) || 0
      const granted = Math.max(0, Math.min(count, perKey - keyUsed, total - used))
      used += granted
      usedByKey.set(key, keyUsed + granted)
      return granted
    }
  }
}
