/** Paired local Docker measurement. No provider, host workspace or team credentials. */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DockerSandboxProvider } from '../apps/worker/src/sandbox/docker-sandbox-provider.ts'

const image = process.env.DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE
if (!image?.match(/@sha256:[a-f0-9]{64}$/)) throw new Error('Pin DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE by digest')
const pairs = Number(process.argv[2] ?? 10)
assert(Number.isInteger(pairs) && pairs >= 1 && pairs <= 100)
const capacity = Number(process.argv[3] ?? 1)
const env = { DEVFLOW_PROXY_URL: 'http://127.0.0.1:4312' }
const workspacePath = await mkdtemp(join(tmpdir(), 'devflow-startup-'))
const cold = new DockerSandboxProvider({ image, ephemeralWorkspace: true })
const warm = new DockerSandboxProvider({ image, ephemeralWorkspace: true })
const observations: { requested: string; actual: string; acquireMs: number; firstCommandMs: number }[] = []
const elapsed = (start: number) => Math.round((performance.now() - start) * 10) / 10
const seen = new Set<string>()
try {
  const start = performance.now()
  await warm.prewarm(capacity, env.DEVFLOW_PROXY_URL)
  const initialFillMs = elapsed(start)
  for (let i = 0; i < pairs; i++) {
    for (const provider of i % 2 ? [warm, cold] : [cold, warm]) {
      const at = performance.now()
      const handle = await provider.acquire({ workspacePath, env })
      try {
        const acquireMs = elapsed(at)
        assert(!seen.has(handle.id))
        seen.add(handle.id)
        const probe = await provider.exec(handle, { argv: ['sh', '-c',
          'test -z "$DEVFLOW_RUN_TOKEN" && test -z "$(ls -A)" && echo ok > tenant && cat tenant'] })
        assert.equal(probe.exitCode, 0)
        assert.equal(probe.stdout, 'ok\n')
        observations.push({ requested: provider === warm ? 'warm' : 'cold', actual: handle.startMode!,
          acquireMs, firstCommandMs: elapsed(at) })
      } finally { await provider.release(handle) }
    }
  }
  const stats = ['cold', 'warm'].map(requested => {
    const rows = observations.filter(r => r.requested === requested)
    function percentile(key: 'acquireMs' | 'firstCommandMs', pct: number) {
      return rows.map(r => r[key]).sort((a, b) => a-b)[Math.ceil(rows.length*pct)-1]
    }
    return { requested, count: rows.length, hits: rows.filter(r => r.actual === requested).length,
      acquireP50: percentile('acquireMs', .5), acquireP95: percentile('acquireMs', .95),
      firstCommandP50: percentile('firstCommandMs', .5), firstCommandP95: percentile('firstCommandMs', .95) }
  })
  console.log(JSON.stringify({ image, capacity, initialFillMs, stats, observations }))
} finally {
  try { await warm.closePool() }
  finally { await rm(workspacePath, { recursive: true, force: true }) }
}
