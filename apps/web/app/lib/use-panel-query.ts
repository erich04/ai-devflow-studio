'use client'

import { useEffect, useRef, useState } from 'react'

type Result<T> = { state: 'loading' } | { state: 'ready'; data: T } | { state: 'error'; error: unknown }

/** A changed filter/scope hides its predecessor immediately. Refresh keeps the current rows visible. */
export function usePanelQuery<T>(load: (signal: AbortSignal) => Promise<T>, revision = 0): Result<T> {
  const [settled, setSettled] = useState<{ load: typeof load; result: Result<T> }>()
  const refresh = useRef<() => void>(null)

  useEffect(() => {
    const controller = new AbortController()
    let running = false
    let pending = false

    // Revisions received during a read share one trailing read for this scope.
    refresh.current = async () => {
      pending = true
      if (running) return
      running = true
      while (pending && !controller.signal.aborted) {
        pending = false
        let result: Result<T>
        try {
          result = { state: 'ready', data: await load(controller.signal) }
        } catch (error) {
          result = { state: 'error', error }
        }
        if (!controller.signal.aborted) setSettled({ load, result })
      }
      running = false
    }
    return () => controller.abort()
  }, [load])

  useEffect(() => {
    refresh.current?.()
  }, [load, revision])
  return settled?.load === load ? settled.result : { state: 'loading' }
}
