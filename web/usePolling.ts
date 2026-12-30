import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api.ts'

/**
 * Loads `path` and then again every few seconds, to keep up with what other people do.
 * `set` replaces the data at once, and any answer already on its way is then out of date and ignored.
 */
export function usePolling<T>(path: string, paused: boolean, onError: (err: Error | null) => void) {
  const [data, setData] = useState<{ path: string; value: T } | null>(null)
  const changes = useRef(0)
  const pausedNow = useRef(paused)
  const report = useRef(onError)
  pausedNow.current = paused
  report.current = onError

  const set = useCallback((value: T) => {
    changes.current++
    setData({ path, value })
  }, [path])

  useEffect(() => {
    let failed = false
    let stopped = false
    const load = async () => {
      const before = changes.current
      try {
        const value = await api<T>(path)
        if (stopped || changes.current !== before) return
        setData({ path, value })
        if (failed) report.current(null)
        failed = false
      } catch (err) {
        if (stopped) return
        failed = true
        report.current(err as Error)
      }
    }
    void load()
    const timer = setInterval(() => { if (!document.hidden && !pausedNow.current) void load() }, 4000)
    return () => { stopped = true; clearInterval(timer) }
  }, [path])

  return [data?.path === path ? data.value : null, set] as const // never the one we just left
}
