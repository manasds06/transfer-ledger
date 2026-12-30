/** Counts what each key has done in the current window. Kept in memory: a restart forgives everyone. */
export function limiter(most: number, windowMs: number, now: () => number = Date.now) {
  let counts = new Map<string, number>()
  let endsAt = 0
  return (key: string): boolean => {
    if (now() >= endsAt) {
      counts = new Map()
      endsAt = now() + windowMs
    }
    const count = (counts.get(key) ?? 0) + 1
    counts.set(key, count)
    return count <= most
  }
}
