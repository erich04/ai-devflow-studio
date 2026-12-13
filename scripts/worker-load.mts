/** Two HTTP replicas and Docker Workers. Fixed workloads, no upstream credentials. */
import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { mintWorkerToken } from '../apps/api/src/auth/worker-auth.ts'
import { createTenant, secret, startFixtureChild, stopChild, withDatabase } from './disposable-team.mts'

const sandboxImage = process.env.DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE
assert(sandboxImage && /^python@sha256:[a-f0-9]{64}$/u.test(sandboxImage))
const slots = 3,
  perTenant = 2
const report = await withDatabase(async ({ db, connectionString }) => {
  const sessionSecret = secret(),
    workerSigningSecret = secret()
  const teams = [await createTenant(db, sessionSecret, 0), await createTenant(db, sessionSecret, 1)]
  const workerRoots: string[] = []
  const workers: ChildProcess[] = [],
    apis: ChildProcess[] = []
  const origins: string[] = []
  const orgIds = teams.map((team) => team.orgId)
  await db.query('INSERT INTO execution_queue_limits(org_id,max_active) SELECT org,$2 FROM unnest($1::text[]) org', [
    orgIds,
    perTenant,
  ])
  try {
    for (let index = 0; index < 2; index++) {
      const { child, value: origin } = await startFixtureChild('api', {
        connectionString,
        sessionSecret,
        workerSigningSecret,
      })
      apis.push(child)
      origins.push(origin)
      const workerId = 'executor-' + index
      const workspaceRoot = await mkdtemp(join(tmpdir(), 'devflow-worker-load-'))
      workerRoots.push(workspaceRoot)
      const token = mintWorkerToken(
        {
          workerId,
          orgIds,
          permissions: ['claim', 'heartbeat', 'complete', 'fail', 'reconcile'],
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        workerSigningSecret,
      )
      const worker = await startFixtureChild('worker', { origin, token, workspaceRoot, sandboxImage, workerId, slots })
      workers.push(worker.child)
    }
    let submitted = 0
    async function runBatch(count: number) {
      const started = performance.now()
      for (let n = 0; n < count; n++) {
        const { orgId, projectId, cookie } = teams[submitted % 2]!
        const response = await fetch(origins[(submitted + 1) % 2] + '/api/worker/jobs', {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
          headers: { 'content-type': 'application/json', cookie, 'x-devflow-trace-id': 'scale-trace-' + submitted },
          body: JSON.stringify({
            orgId,
            projectId,
            idempotencyKey: 'scale-' + submitted,
            executorKind: 'command',
            sandboxMode: 'docker',
            maxAttempts: 1,
            payload: {
              argv: [
                '/usr/local/bin/python3',
                '-I',
                '-c',
                'import time, os; assert "DEVFLOW_RUN_TOKEN" not in os.environ; open("once","x").close(); time.sleep(0.4)',
              ],
            },
          }),
        })
        await response.arrayBuffer()
        assert.equal(response.status, 201)
        submitted++
      }
      let peak = 0,
        peakTenant = 0,
        peakWorker = 0
      while (performance.now() - started < 90000) {
        const rows = await db.query<{
          org_id: string
          lease_owner: string
          status: string
          failure_code: string | null
          attempt_count: number
        }>('SELECT org_id,lease_owner,status,failure_code,attempt_count FROM execution_jobs')
        assert.equal(rows.length, submitted)
        const failed = rows.find((r) => r.status === 'failed')
        assert(!failed, failed?.failure_code ?? 'Worker job failed')
        const active = rows.filter((r) => r.status === 'leased')
        peak = Math.max(peak, active.length)
        for (const org of orgIds) peakTenant = Math.max(peakTenant, active.filter((j) => j.org_id === org).length)
        for (const worker of new Set(active.map((r) => r.lease_owner)))
          peakWorker = Math.max(peakWorker, active.filter((j) => j.lease_owner === worker).length)
        assert(peakTenant <= perTenant && peakWorker <= slots)
        if (rows.every((row) => row.status === 'completed')) {
          assert(rows.every((row) => row.attempt_count === 1))
          return {
            count,
            peak,
            peakTenant,
            peakWorker,
            drained: true,
            elapsedMs: Math.round(performance.now() - started),
          }
        }
        await delay(25)
      }
      throw new Error('Workers did not drain the queue')
    }
    const first = await runBatch(1)
    assert.equal(first.peak, 1)
    const burst = await runBatch(12)
    assert.equal(burst.peak, perTenant * teams.length)
    const last = await runBatch(1)
    assert.equal(last.peak, 1)
    const claims = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM execution_job_events WHERE event_type='claimed' GROUP BY worker_id ORDER BY worker_id",
    )
    assert.equal(claims.length, 2)
    assert.equal(
      claims.reduce((sum, row) => sum + row.n, 0),
      submitted,
    )
    const [coverage] = await db.query<{ traced: number }>(`
      SELECT COUNT(DISTINCT j.trace_id)::int AS traced FROM execution_jobs j
      WHERE j.trace_id = 'scale-trace-' || split_part(j.idempotency_key, '-', 2)
        AND j.trace_id = j.result_summary_json->>'traceId'
        AND j.result_summary_json->'operations' @> '[{"operation":"container_acquire","status":"ok"},
          {"operation":"run_command","status":"ok"},{"operation":"container_release","status":"ok"}]'
        AND NOT EXISTS (SELECT FROM execution_job_events e WHERE e.job_id = j.id AND
          e.detail_json->>'traceId' IS DISTINCT FROM j.trace_id)`)
    const traced = coverage?.traced
    assert.equal(traced, submitted)
    const totals = []
    for (const { cookie, projectId, owner } of teams) {
      const response = await fetch(origins[0] + '/api/worker/jobs/usage?projectId=' + projectId, {
        headers: { cookie },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      })
      assert.equal(response.status, 200)
      const { members } = await response.json()
      assert.equal(members.length, 1)
      const { userId, attempts, incomplete, cpuUsec, elapsedMs, memoryPeakBytes } = members[0]
      assert.equal(userId, owner.userId)
      assert.equal(attempts, submitted / 2)
      assert.equal(incomplete, 0)
      assert(cpuUsec > 0 && elapsedMs > 0 && memoryPeakBytes > 0)
      totals.push({ attempts, incomplete, cpuUsec, elapsedMs, memoryPeakBytes })
    }
    await Promise.all(workers.map((worker) => stopChild(worker)))
    for (const dir of workerRoots) assert.deepEqual(await readdir(dir), [])
    return {
      processes: { api: apis.length, worker: workers.length },
      slots,
      perTenant,
      sampleMs: 25,
      first,
      burst,
      last,
      traced,
      claims: claims.map((row) => row.n),
      totals,
      modelsCalled: 0,
    }
  } finally {
    await Promise.all(workers.map((worker) => stopChild(worker)))
    await Promise.all(apis.map((api) => stopChild(api)))
    for (const dir of workerRoots) await rm(dir, { recursive: true, force: true })
  }
})
console.log(JSON.stringify(report))
