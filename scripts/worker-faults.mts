/** Isolated fail-stop drills. Every target is a child of this harness or its fresh loopback database. */
import type { ModelCostRecoveryOverview } from '../packages/shared/src/model-cost-recovery.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { applyGatewayPolicy } from '../apps/api/src/repositories/model-gateway.ts'
import { withTenantTransaction } from '../apps/api/src/db/tenant-context.ts'
import assert from 'node:assert/strict'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { mintWorkerToken } from '../apps/api/src/auth/worker-auth.ts'
import { createPostgresTeamRepository } from '../apps/api/src/repositories/postgres-team-repository.ts'
import { PostgresExecutionJobRepository } from '../apps/api/src/repositories/postgres-execution-job-repository.ts'
import { createTenant, secret, startFixtureChild, stopChild, withDatabase } from './disposable-team.mts'

const sandboxImage = process.env.DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE!
assert.match(sandboxImage, /^python@sha256:[a-f0-9]{64}$/)
const elapsed = (t: number) => Math.round(performance.now() - t)
async function until(what: string, check: () => Promise<boolean>, timeout = 20000) {
  const started = performance.now()
  for (;;) {
    if (await check()) return elapsed(started)
    assert(elapsed(started) < timeout, 'Timeout waiting for ' + what)
    await delay(75)
  }
}
function owned(id: string) {
  assert.match(id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
  const ids = execFileSync('docker', ['ps', '-aq', '--no-trunc', '--filter', 'label=io.devflow.instance=' + id], {
    encoding: 'utf8',
    timeout: 3000,
  })
    .trim()
    .split('\n')
    .filter(Boolean)
  for (const container of ids) assert.match(container, /^[a-f0-9]{64}$/)
  return ids
}

const built = process.argv.includes('--built-worker')
const report = await withDatabase(async ({ db, connectionString, setDatabaseAvailable }) => {
  const children: ChildProcess[] = []
  const instances: string[] = []
  const parent = await mkdtemp(join(tmpdir(), 'worker-faults-'))
  const sessionSecret = secret(),
    workerSigningSecret = secret()
  const team = await createTenant(db, sessionSecret, 36)
  const queue = new PostgresExecutionJobRepository(db)
  async function api(port?: number) {
    const result = await startFixtureChild('api', {
      sessionSecret,
      workerSigningSecret,
      connectionString,
      ...(port && { port }),
    })
    children.push(result.child)
    return result
  }
  async function worker(
    origin: string,
    id: string,
    orgId = team.orgId,
    model?: { url: string; credential: string; misses: number },
  ) {
    const workspaceRoot = await mkdtemp(join(parent, 'worker-'))
    const token = mintWorkerToken(
      {
        workerId: id,
        orgIds: [orgId],
        permissions: ['claim', 'heartbeat', 'complete', 'fail', 'reconcile'],
        exp: Math.floor(Date.now() / 1000) + 300,
      },
      workerSigningSecret,
    )
    const { child, value } = await startFixtureChild('worker', {
      built,
      origin,
      token,
      workspaceRoot,
      sandboxImage,
      workerId: id,
      slots: 1,
      leaseDurationMs: 2400,
      ...(model && { model }),
    })
    children.push(child)
    instances.push(value)
    return { child, instance: value, workspaceRoot }
  }
  async function submit(origin: string, key: string, org = team, native = false, expected = 201) {
    const response = await fetch(origin + '/api/worker/jobs', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', cookie: org.cookie, 'x-devflow-trace-id': 'fault-' + key },
      body: JSON.stringify({
        orgId: org.orgId,
        projectId: org.projectId,
        idempotencyKey: key,
        executorKind: native ? 'native' : 'command',
        sandboxMode: 'docker',
        maxAttempts: 3,
        payload: native
          ? { prompt: 'Return a brief status.' }
          : {
              argv: [
                '/usr/local/bin/python3',
                '-I',
                '-c',
                'import time; open("single-lease", "x").close(); time.sleep(2.5)',
              ],
            },
      }),
    })
    assert.equal(response.status, expected)
    const body = await response.json()
    assert.equal(body.job.traceId, 'fault-' + key)
    return String(body.job.id)
  }
  async function drained(item: Awaited<ReturnType<typeof worker>>) {
    return until(
      'orphaned sandbox and workspace removal',
      async () => owned(item.instance).length === 0 && (await readdir(item.workspaceRoot)).length === 0,
      8000,
    )
  }
  try {
    const a = await api(),
      b = await api()
    const first = await worker(a.value, 'interrupted')
    const job = await submit(b.value, 'recover')
    await until(
      'running sandbox',
      async () =>
        owned(first.instance).length === 1 &&
        (await queue.listExecutionJobEvents(job)).some((e) => e.eventType === 'heartbeat'),
    )
    const kill = performance.now()
    await stopChild(first.child, 'SIGKILL')
    assert.equal(first.child.signalCode, 'SIGKILL')
    const next = await worker(b.value, 'takeover')
    await drained(first)
    const orphanRemovedMs = elapsed(kill)
    await until('replacement', async () => (await queue.getExecutionJob(job))?.leaseOwner === 'takeover')
    const takeoverMs = elapsed(kill)
    await until('completion', async () => (await queue.getExecutionJob(job))?.status === 'completed')
    const events = await queue.listExecutionJobEvents(job)
    assert.deepEqual(
      events.filter((e) => e.eventType === 'claimed').map((e) => e.workerId),
      ['interrupted', 'takeover'],
    )
    assert.equal(events.filter((e) => e.eventType === 'completed').length, 1)
    assert(events.every((e) => e.detail.traceId === 'fault-recover'))
    const done = (await queue.getExecutionJob(job))!
    await assert.rejects(
      queue.completeExecutionJob({
        jobId: job,
        leaseEpoch: 1,
        workerId: 'interrupted',
        inputDigest: done.inputDigest,
        resultDigest: done.resultDigest!,
        resultSummary: done.resultSummary!,
      }),
      { code: 'FENCED' },
    )
    await stopChild(next.child)
    await drained(next)

    const status = async (origin: string, path = '/ready') =>
      (await fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(5000) })).status
    assert.equal(await status(a.value), 200)
    const restart = performance.now()
    await stopChild(a.child, 'SIGKILL')
    assert.equal(await submit(b.value, 'recover', team, false, 200), job)
    const replacement = await api(Number(new URL(a.value).port))
    assert.equal(replacement.value, a.value)
    assert.equal(await status(a.value), 200)
    assert.equal(await submit(a.value, 'recover', team, false, 200), job)
    const apiRestartMs = elapsed(restart)
    const beforeDisconnect = performance.now()
    setDatabaseAvailable(false)
    try {
      for (const origin of [a.value, b.value]) {
        assert.equal(await status(origin), 503)
        assert.equal(await status(origin, '/health'), 200)
      }
    } finally {
      setDatabaseAvailable(true)
    }
    for (const origin of [a.value, b.value]) {
      await until('database reconnect', async () => (await status(origin)) === 200)
      assert.equal(await submit(origin, 'recover', team, false, 200), job)
    }
    const outageMs = elapsed(beforeDisconnect)
    assert.equal((await queue.listExecutionJobEvents(job)).filter((event) => event.eventType === 'enqueued').length, 1)
    const recovery = { apiRestartMs, replay: 'same_job', outageMs, replicas: 2, ready: [200, 503, 200], health: 200 }

    // A serial scripted provider receives no user data. Only the proxy has
    // its throwaway credential, including on retries.
    const credential = secret()
    const sent: string[] = []
    type Behavior = 'ok' | 'unavailable' | 'stall' | 'drop'
    let behavior: Behavior = 'ok'
    let closedStalls = 0
    const provider = createServer(async (req, res) => {
      if (
        req.headers.authorization !== 'Bearer ' + credential ||
        req.headers['x-devflow-run-token'] ||
        req.url !== '/v1/chat/completions'
      ) {
        res.writeHead(403)
        res.end('{}')
        return
      }
      const parts = []
      for await (const part of req) parts.push(part)
      const { model } = JSON.parse(Buffer.concat(parts).toString('utf8'))
      sent.push(model)
      const usage = {
        prompt_tokens: 16,
        completion_tokens: 3,
        prompt_cache_hit_tokens: 0,
        prompt_cache_miss_tokens: 16,
      }
      res.setHeader('content-type', 'application/json')
      if (behavior === 'drop') {
        res.write('{"choices":[')
        res.socket?.destroy()
        return
      }
      if (behavior === 'stall') {
        res.once('close', () => {
          closedStalls++
        })
        return
      }
      if (behavior === 'unavailable') {
        res.writeHead(503, { 'x-devflow-egress-delivery': 'not_sent' })
        res.end(JSON.stringify({ error: 'credential_unavailable', usage }))
        return
      }
      res.end(
        JSON.stringify({
          model,
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Checked.' } }],
          usage,
        }),
      )
    })
    provider.listen(0, '127.0.0.1')
    await once(provider, 'listening')
    const address = provider.address()
    assert(address && typeof address !== 'string')
    const source = { url: 'http://127.0.0.1:' + address.port, credential, misses: 0 }
    const budget = async (org: typeof team) =>
      createPostgresTeamRepository(db, { multiOrganizationEnabled: true }).saveRuntimeBudgetPolicy(
        {
          projectId: org.projectId,
          enabled: true,
          monthlyLimitUsd: 0.5,
          warningThresholdUsd: 0.4,
          currency: 'USD',
          updatedAt: new Date().toISOString(),
        },
        org.owner,
      )
    const policy = {
      orgId: team.orgId,
      providerId: 'deepseek',
      primaryModel: 'deepseek-flash',
      fallbackModel: 'deepseek-v4-pro',
      failureThreshold: 1,
      cooldownMs: 60000,
      timeoutMs: 1400,
      notSentRetries: 1,
    }
    async function terminal(id: string, state: 'completed' | 'failed' | 'failed_timeout', code?: string) {
      await until('terminal job', async () =>
        ['completed', 'failed', 'failed_timeout'].includes((await queue.getExecutionJob(id))!.status),
      )
      const row = (await queue.getExecutionJob(id))!
      assert.equal(row.status, state, row.failureCode ?? id)
      assert.equal(row.failureCode, code ?? null)
      assert(!JSON.stringify(row).includes(credential))
      return row
    }
    try {
      await applyGatewayPolicy(db, policy)
      const primary = await worker(a.value, 'routed', team.orgId, { ...source, misses: 1 })
      await terminal(await submit(b.value, 'no-policy', team, true), 'failed', 'BUDGET_BLOCKED')
      assert.equal(sent.length, 0)
      await budget(team)
      const safe = await terminal(await submit(b.value, 'routing-first', team, true), 'completed')
      assert.equal(sent.length, 1)
      assert.equal((safe.resultSummary?.gatewayRoutes as unknown[]).length, 2)
      behavior = 'unavailable'
      await terminal(await submit(b.value, 'unavailable', team, true), 'failed', 'MODEL_REQUEST_FAILED')
      assert.equal(sent.length, 2)
      await stopChild(primary.child)
      await drained(primary)
      const backup = await worker(b.value, 'alternate', team.orgId, source)
      behavior = 'ok'
      const selected = await terminal(await submit(a.value, 'fallback', team, true), 'completed')
      assert.equal(selected.resultSummary?.model, policy.fallbackModel)
      assert.deepEqual(sent, [policy.primaryModel, policy.primaryModel, policy.fallbackModel])
      behavior = 'drop'
      await terminal(await submit(a.value, 'interrupted-response', team, true), 'failed', 'MODEL_REQUEST_FAILED')
      assert.equal(sent.length, 4)
      await terminal(await submit(a.value, 'open', team, true), 'failed', 'MODEL_CIRCUIT_OPEN')
      assert.equal(sent.length, 4)
      const health = JSON.parse(
        execFileSync(process.execPath, ['--import', 'tsx', 'scripts/worker-gateway.mts', '--show', team.orgId], {
          env: { PATH: process.env.PATH, HOME: process.env.HOME, DEVFLOW_DATABASE_URL: connectionString },
          encoding: 'utf8',
          timeout: 10000,
        }),
      )
      assert.equal(health.dispatches, 5)
      assert(health.circuits.every((c: { state: string }) => c.state === 'open'))
      await stopChild(backup.child)
      await drained(backup)
      const delayed = await createTenant(db, sessionSecret, 37)
      await budget(delayed)
      await applyGatewayPolicy(db, { ...policy, orgId: delayed.orgId, fallbackModel: null, timeoutMs: 650 })
      const stalled = await worker(a.value, 'deadline', delayed.orgId, source)
      behavior = 'stall'
      const stallStart = performance.now()
      await terminal(await submit(b.value, 'deadline', delayed, true), 'failed', 'MODEL_RESPONSE_TIMEOUT')
      const timeoutJobMs = elapsed(stallStart)
      await until('upstream cancellation', async () => closedStalls === 1)
      assert.equal(sent.length, 5)
      await stopChild(stalled.child)
      await drained(stalled)

      // Kill immediately after the provider has received a billable request.
      const interrupted = await createTenant(db, sessionSecret, 38)
      await budget(interrupted)
      await applyGatewayPolicy(db, { ...policy, orgId: interrupted.orgId, timeoutMs: 15000 })
      const paid = await worker(a.value, 'billable', interrupted.orgId, source)
      const charged = await submit(b.value, 'held-bill', interrupted, true)
      await until('billable request', async () => sent.length === 6)
      const interruptedAt = performance.now()
      await stopChild(paid.child, 'SIGKILL')
      const rescue = await worker(b.value, 'rescue', interrupted.orgId, source)
      await drained(paid)
      const killedCleanupMs = elapsed(interruptedAt)
      const held = await terminal(charged, 'failed_timeout', 'MODEL_REVIEW_REQUIRED')
      assert.equal(held.attemptCount, 1)
      assert.equal(sent.length, 6)
      const logs = await queue.listExecutionJobEvents(charged)
      const heldCall = logs.find((e) => e.eventType === 'failed_timeout')?.detail.reviewCallId
      assert.equal(typeof heldCall, 'string')
      const state = await withTenantTransaction(db, interrupted.orgId, (tx) =>
        tx.query<{ state: string }>(
          "SELECT json->>'state' AS state FROM model_call_attempts WHERE id=$1 AND organization_id=$2",
          [heldCall, interrupted.orgId],
        ),
      )
      assert.deepEqual(state, [{ state: 'reserved' }])
      await stopChild(rescue.child)
      await drained(rescue)
      const ledgerPath = '/api/runtime/model-costs'
      async function ledger() {
        const response = await fetch(a.value + ledgerPath + '?projectId=' + interrupted.projectId, {
          headers: { cookie: interrupted.cookie },
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
        })
        assert.equal(response.status, 200)
        const overview = (await response.json()) as ModelCostRecoveryOverview
        const bill = overview.records.find((record) => record.sourceId === heldCall)
        assert(bill)
        return { bill, overview }
      }
      async function reconcile(origin: string, expectedVersion: string) {
        const response = await fetch(origin + ledgerPath + '/reconcile', {
          method: 'POST',
          headers: { cookie: interrupted.cookie, 'content-type': 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
          body: JSON.stringify({
            sourceKind: 'model_call',
            sourceId: heldCall,
            projectId: interrupted.projectId,
            idempotencyKey: 'simulated-bill-01',
            costUsd: 0.002,
            executionStatus: 'ended',
            expectedVersion,
            evidenceKind: 'provider_bill',
            reason: 'Fixture provider confirmed final amount',
            evidence: 'Simulated invoice item 01',
          }),
        })
        await response.arrayBuffer()
        return response.status
      }
      const before = (await ledger()).bill
      assert(before.isReservation && !before.canReconcile)
      assert.equal(await reconcile(b.value, before.version), 400)
      let afterGrace
      if (process.argv.includes('--wait-for-ledger')) {
        const waitStarted = performance.now()
        let current = before
        while (!current.canReconcile) {
          assert(elapsed(waitStarted) < 660000)
          await delay(5000)
          current = (await ledger()).bill
        }
        assert.equal(current.status, 'stale_reservation')
        assert.equal(await reconcile(a.value, current.version), 200)
        assert.equal(await reconcile(b.value, current.version), 200)
        const { bill, overview } = await ledger()
        assert.equal(bill.status, 'settled')
        assert.equal(bill.events.length, 1)
        assert.equal(bill.costUsd, 0.002)
        assert.equal(overview.reservedCostUsd, 0)
        assert.equal(overview.actualCostUsd, 0.002)
        assert.equal((await queue.getExecutionJob(charged))?.status, 'failed_timeout')
        assert.equal(sent.length, 6)
        afterGrace = {
          waitedMs: elapsed(waitStarted),
          fixtureInvoiceUsd: bill.costUsd,
          reservedUsd: overview.reservedCostUsd,
          duplicateSubmissions: 2,
          ledgerEvents: bill.events.length,
          autoReruns: 0,
        }
      }
      const gateway = {
        provider: 'loopback fixture',
        missingPolicyBlocked: true,
        credentialMissRetries: 1,
        upstreamRequests: sent.length,
        firstCalls: sent.slice(0, 4),
        beforeOutage: health.outcomes,
        openRejectedWithoutCharge: true,
        timeoutMs: 650,
        timeoutJobMs,
        upstreamCancelled: true,
        killedCleanupMs,
        interrupted: {
          attempts: 1,
          settlement: 'reserved',
          resolution: held.failureCode,
          earlyReview: 'rejected',
          afterGrace,
        },
      }
      return {
        built,
        recovery,
        gateway,
        command: { orphanRemovedMs, takeoverMs, epochs: done.leaseEpoch, completions: 1, staleWrite: 'FENCED' },
      }
    } finally {
      provider.closeAllConnections()
      provider.close()
    }
  } finally {
    await Promise.allSettled(children.map((c) => stopChild(c)))
    // Failure cleanup is restricted to labels returned by our own daemon children.
    for (const owner of instances)
      for (const id of owned(owner)) {
        try {
          execFileSync('docker', ['rm', '-f', id], { stdio: 'ignore', timeout: 5000 })
        } catch {
          assert(!owned(owner).includes(id))
        }
      }
    await rm(parent, { recursive: true, force: true })
  }
})
console.log(JSON.stringify(report))
