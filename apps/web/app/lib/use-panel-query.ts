'use client'

import { useEffect, useState } from 'react'

type Result<T> = { state: 'loading' } | { state: 'ready'; data: T } | { state: 'error'; error: unknown }

/** A changed filter/scope hides its predecessor immediately. Refresh keeps the current rows visible. */
export function usePanelQuery<T>(load: (signal: AbortSignal) => Promise<T>, revision = 0): Result<T> {
  const [settled, setSettled] = useState<{ load: typeof load; result: Result<T> }>()
  useEffect(() => {
    const controller = new AbortController()
    load(controller.signal).then(
      data => { if (!controller.signal.aborted) setSettled({ load, result: { state: 'ready', data } }) },
      error => { if (!controller.signal.aborted) setSettled({ load, result: { state: 'error', error } }) },
    )
    return () => controller.abort()
  }, [load, revision])
  return settled?.load === load ? settled.result : { state: 'loading' }
}
