import { evaluateToolTimeoutDecision, type ExecutionObject } from '@ai-devflow/shared'

/** Record uncertain delivery synchronously, before an enclosing abort race can fail or requeue the lease. */
export async function untilAborted<T>(signal: AbortSignal, operation: () => Promise<T>,
  tool?: { toolName: string; attempt: number; decisions: ExecutionObject[] }) {
  signal.throwIfAborted()
  let abort!: () => void
  const result = new Promise<T>((resolve, reject) => {
    abort = () => {
      if (tool) {
        const input = { toolName: tool.toolName, attempt: tool.attempt, deliveryState: 'unknown_delivery' as const }
        const decision = evaluateToolTimeoutDecision(input)
        if (!decision.retry && decision.sideEffectClass !== 'read_only') tool.decisions.push({ ...input, ...decision })
      }
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    operation().then(resolve, reject)
  })
  try { return await result }
  finally { signal.removeEventListener('abort', abort) }
}
