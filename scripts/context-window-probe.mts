/** Measure window selection only. No model calls, I/O or system-specific timing threshold. */
import assert from 'node:assert/strict'
import { codingContext } from '../apps/desktop/electron/native-coding-context.ts'
import { boundedContext } from '../apps/desktop/electron/native-coding-context-fixture.ts'
import { validateNativeHistory } from '../packages/shared/src/index.ts'

const batches = 160, maxInputBytes = 90_000
function prepare() {
  const { session, provider, input, calls } = boundedContext(batches, maxInputBytes)
  const before = JSON.stringify(session.transcript)
  const start = performance.now()
  const result = codingContext(session, provider, input)
  const milliseconds = +(performance.now() - start).toFixed(2)
  assert(result.compact)
  const { through } = result.compact
  assert.equal((through - 1) % 3, 0)
  validateNativeHistory(session.transcript.slice(0, through))
  assert.equal(JSON.stringify(session.transcript), before)
  const wire = JSON.stringify(result.request)
  const bytes = Buffer.byteLength(wire)
  assert(bytes <= maxInputBytes)
  return { measurements: calls(), milliseconds, through, bytes, privateReasoningOnWire: wire.includes('DO_NOT_SUMMARIZE') }
}
prepare()
const samples = Array.from({ length: 5 }, prepare)
const times = samples.map(s => s.milliseconds).sort((a, b) => a - b)
console.log(JSON.stringify({ batches, maxInputBytes, medianMs: times[2], samples }))
for (const sample of samples) {
  assert(sample.measurements <= Math.ceil(Math.log2(batches)) + 3)
  assert(!sample.privateReasoningOnWire)
}
