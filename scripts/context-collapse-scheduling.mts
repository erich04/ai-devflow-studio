/** Profile local history preparation without a model, renderer, network or Git. */
import assert from 'node:assert/strict'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { ContextCollapseEngine, sourceDigest } from '../apps/desktop/electron/context-collapse.ts'
import { validateNativeHistory, type NativeToolMessage } from '../packages/shared/src/index.ts'

const closed = 256
const messages: NativeToolMessage[] = [{role:'user',content:'Summarize the previous reports.'}]
for (let i = 0; i < closed; i++) {
  const id = 'read_' + i
  const page = ('inactive project summary for report ' + i + ' \n').repeat(400).slice(0, 15000)
  messages.push({ role:'assistant',content:null,tool_calls:[{
    id,type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'results/report-' + i + '.txt'})},
  }] }, { role:'tool',tool_call_id:id,content:page })
}
const digest = sourceDigest(messages)
const bytes = Buffer.byteLength(JSON.stringify(messages))
const round = (n: number) => Math.round(n * 100) / 100
for (let i = 0; i < 6; i++) {
  const engine = new ContextCollapseEngine({ enabled:true })
  let done = false
  const start = performance.now()
  const preparation = engine.schedule(messages).then(() => { done = true })
  const scheduled = performance.now()
  const gaps: number[] = []
  let last = scheduled
  while (!done) {
    await yieldTurn()
    const now = performance.now()
    gaps.push(now - last)
    last = now
  }
  await preparation
  const ready = performance.now()
  const result = engine.commitAtBoundary(messages,'manual_compact')
  const end = performance.now()
  validateNativeHistory(result.messages)
  assert.equal(sourceDigest(messages), digest)
  assert.equal(result.committedSpans, closed)
  assert.equal(result.skippedStaleSpans, 0)
  assert(result.tokensSaved > 0)
  console.log(JSON.stringify({ warmup:i === 0, bytes, closed, schedule:round(scheduled-start),
    prepare:round(ready-scheduled), turns:gaps.length, maxGap:round(Math.max(...gaps)),
    commit:round(end-ready), savedEstimate:result.tokensSaved }))
  await yieldTurn()
}
