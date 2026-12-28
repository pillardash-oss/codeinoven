/** Fetch wraps socket errors in `TypeError.cause`; inspect only a short chain. */
export function isConnectionRefused(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 5 && current && !seen.has(current); depth += 1) {
    seen.add(current)
    if (typeof current !== 'object') return false
    const record = current as Record<string, unknown>
    if (record['code'] === 'ECONNREFUSED') return true
    current = record['cause']
  }
  return false
}
