/** Disposable, authenticated project. Only synthetic fixtures ever reach the provider. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { tenantDatabase } from '../apps/api/src/db/tenant-context.ts'
import { mintWorkerToken } from '../apps/api/src/auth/worker-auth.ts'
import { createPostgresTeamRepository } from '../apps/api/src/repositories/postgres-team-repository.ts'
import { startCloudWorkerDaemon } from '../apps/worker/src/daemon.ts'
import { publishDeliveryPlan, readDeliveryArtifact } from '../apps/worker/src/runner/verified-delivery.ts'
import { verifiedReference } from '../packages/shared/src/delivery-evidence.ts'
import { sha256Text } from '../packages/shared/src/digest.ts'
import { deliveryReceipt, executionRecord, parseExecutionJobRecord } from '../packages/shared/src/execution-job.ts'
import { applyGatewayPolicy, readGatewayHealth } from '../apps/api/src/repositories/model-gateway.ts'
import { createTenant, secret, startFixtureChild, stopChild, withDatabase } from './disposable-team.mts'
import { incident, labelsFixture, lifecyclePlan, requestText, followUp } from './labels-lifecycle-fixture.mts'
import { browserOrigin, openLifecycleWeb } from './lifecycle-web.mts'
import { runBrowserCheck } from './service-browser.mts'

const args = process.argv.slice(2)
if (args.some((flag) => !['--deepseek', '--single', '--browser'].includes(flag)))
  throw new Error('Expected [--deepseek] [--single] [--browser]')
const live = args.includes('--deepseek')
const credential = live ? process.env.DEEPSEEK_API_KEY : 'fixture-' + secret()
delete process.env.DEEPSEEK_API_KEY
if (!credential) throw new Error('Missing API key')
const image =
  process.env.DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE ||
  execFileSync('docker', ['image', 'inspect', 'python:3.13-alpine', '--format', '{{index .RepoDigests 0}}'], {
    encoding: 'utf8',
  }).trim()
assert(/^python@sha256:[a-f0-9]{64}$/.test(image))
const model = 'deepseek-flash'
const backend = live ? 'deepseek' : 'fixture'
const log = (value: unknown) => {
  const line = JSON.stringify(value)
  assert(!line.includes(credential))
  console.log(line)
}

await withDatabase(async ({ db, connectionString }) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'devflow-lifecycle-')))
  const catalog = path.join(root, 'catalog'),
    workspaceRoot = path.join(root, 'workspace')
  const sessionSecret = secret(),
    workerSigningSecret = secret()
  const { owner, cookie, projectId, orgId } = await createTenant(db, sessionSecret, 150)
  await applyGatewayPolicy(db, {
    orgId,
    providerId: 'deepseek',
    primaryModel: model,
    fallbackModel: null,
    failureThreshold: 3,
    cooldownMs: 15000,
    timeoutMs: 30000,
    notSentRetries: 1,
  })
  const team = createPostgresTeamRepository(db, { multiOrganizationEnabled: true })
  await team.saveRuntimeBudgetPolicy(
    {
      projectId,
      enabled: true,
      monthlyLimitUsd: 0.5,
      warningThresholdUsd: 0.4,
      currency: 'USD',
      updatedAt: new Date().toISOString(),
    },
    owner,
  )
  const webAppUrl = args.includes('--browser') ? await browserOrigin() : undefined
  let web: Awaited<ReturnType<typeof openLifecycleWeb>> | undefined
  let disabledJob: string | undefined
  const { child, value: apiBaseUrl } = await startFixtureChild('api', {
    sessionSecret,
    workerSigningSecret,
    connectionString,
    ...(webAppUrl && { webAppUrl }),
  })
  const upstream = live ? undefined : labelsFixture(credential)
  const workerId = 'labels-runner'
  const token = (read = false) =>
    mintWorkerToken(
      {
        workerId,
        orgIds: [orgId],
        permissions: read ? ['read'] : ['claim', 'heartbeat', 'complete', 'fail', 'reconcile'],
        exp: Math.floor(Date.now() / 1000) + 1800,
      },
      workerSigningSecret,
    )
  let worker: Awaited<ReturnType<typeof startCloudWorkerDaemon>> | undefined
  async function api(route: string, body?: unknown, expected = 200) {
    const r = await fetch(apiBaseUrl + route, {
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { cookie, 'content-type': 'application/json' },
      ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
    })
    const result = executionRecord(await r.json())
    if (r.status !== expected)
      throw new Error('Request failed ' + route + ' ' + r.status + ' ' + String(result.code ?? result.error))
    return result
  }
  function catalogAction(action: 'export' | 'incident', jobId: string, data: string) {
    const output = execFileSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/delivery-catalog.mts', action, catalog, jobId, data],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15000,
        env: { PATH: process.env.PATH, DEVFLOW_API_BASE_URL: apiBaseUrl, DEVFLOW_WORKER_TOKEN: token(true) },
      },
    )
    return JSON.parse(output)
  }
  let modelCalls = 0
  const jobs = '/api/worker/jobs'
  const plan = lifecyclePlan(orgId, projectId)
  async function dispatch(stage: string, prompt: string, deliveryDigest: string) {
    if (web) return web.dispatch('Shipping labels ' + stage, prompt, deliveryDigest)
    const request = await api(
      '/api/team/projects/' + projectId + '/work-requests',
      {
        projectId,
        idempotencyKey: 'request-' + stage,
        title: 'Shipping labels ' + stage,
        request: prompt,
        expiresAt: null,
      },
      201,
    )
    const workRequestId = executionRecord(request.workRequest).id
    assert(typeof workRequestId === 'string')
    const submission = {
      orgId,
      projectId,
      workRequestId,
      idempotencyKey: 'job-' + stage,
      executorKind: 'native',
      sandboxMode: 'docker',
      maxAttempts: 1,
      payload: { prompt, deliveryDigest },
    }
    const job = await parseExecutionJobRecord((await api(jobs, submission, 201)).job)
    assert.equal(job.workRequestId, workRequestId)
    assert.equal(executionRecord((await api(jobs, submission)).job).id, job.id)
    return job
  }
  async function execute(stage: 'first' | 'repeat' | 'incident', deliveryDigest: string) {
    const prompt = stage === 'incident' ? followUp : requestText
    const start = Date.now()
    const job = await dispatch(stage, prompt, deliveryDigest)
    for (;;) {
      assert(Date.now() - start < 340000, 'Task did not settle')
      await delay(500)
      const record = await parseExecutionJobRecord((await api(jobs + '/' + job.id)).job)
      if (record.status === 'queued' || record.status === 'leased') continue
      const summary = record.resultSummary
      if (record.status !== 'completed' || !summary) {
        log({
          stage,
          backend,
          status: record.status,
          code: record.failureCode,
          httpStatus: summary?.httpStatus,
          reason: summary?.reason,
          context: summary?.context,
          usage: summary?.usage,
          stopReason: summary?.stopReason,
          toolCounts: summary?.toolCounts,
          compute: summary?.compute,
        })
        throw new Error('Job failed ' + record.failureCode)
      }
      assert(await verifiedReference(record))
      assert(Array.isArray(summary.gatewayRoutes))
      assert.equal(summary.gatewayRoutes.length, summary.turns)
      assert(
        summary.gatewayRoutes.every(
          (r) => executionRecord(r).model === model && executionRecord(r).choice === 'primary',
        ),
      )
      assert(record.traceId && record.traceId === summary.traceId && Array.isArray(summary.operations))
      const operations = summary.operations.map((entry) => {
        const span = executionRecord(entry)
        assert(span.traceId === record.traceId && span.leaseEpoch === record.leaseEpoch)
        return span.operation
      })
      for (const name of [
        'container_acquire',
        'recall',
        'model_request',
        'verify_container',
        'acceptance',
        'container_release',
      ])
        assert(operations.includes(name), 'Missing trace operation ' + name)
      const receipt = deliveryReceipt(summary.verification, deliveryDigest, record.leaseEpoch)
      const artifact = await readDeliveryArtifact(catalog, receipt.artifactDigest)
      const exported = catalogAction('export', record.id, root)
      assert.equal(path.dirname(exported.directory), root)
      const manifest = await readFile(path.join(exported.directory, 'manifest.json'), 'utf8')
      assert.equal(await sha256Text(manifest), exported.manifestDigest)
      const review = JSON.parse(manifest)
      assert.equal(review.workRequestId, record.workRequestId)
      assert.equal(review.artifactDigest, receipt.artifactDigest)
      assert.equal(review.files.length, Object.keys(artifact.files).length)
      for (const file of review.files) {
        const source = await readFile(path.join(exported.directory, 'baseline', file.path), 'utf8')
        const candidate = await readFile(path.join(exported.directory, 'candidate', file.path), 'utf8')
        assert.equal(await sha256Text(source), file.before)
        assert.equal(await sha256Text(candidate), file.after)
        assert.equal(candidate, artifact.files[file.path])
        assert.equal(exported.changed.includes(file.path), source !== candidate)
      }
      assert.equal(artifact.id, record.id)
      assert.equal(artifact.inputDigest, record.inputDigest)
      assert.deepEqual(artifact.cases, receipt.cases)
      assert.equal(artifact.files['audit.py'], plan.files['audit.py'])
      assert.equal(receipt.cases.length, stage === 'incident' ? 7 : 5)
      assert.equal(receipt.cases.filter((c) => c.kind === 'regression').length, stage === 'incident' ? 6 : 1)
      const proof = executionRecord(summary.verification)
      const recall = executionRecord(summary.recall),
        context = executionRecord(summary.context)
      assert.equal(recall.status, 'ready')
      assert(
        Array.isArray(recall.lessons) && (stage === 'first' ? recall.lessons.length === 0 : recall.lessons.length > 0),
      )
      if (disabledJob) {
        assert.equal(executionRecord(recall.rejected).quarantined, 1)
        assert(!recall.lessons.some((item) => executionRecord(item).jobId === disabledJob))
      }
      assert(record.workRequestId && record.workRequestId === job.workRequestId)
      await web?.check(stage, job.id, record.workRequestId, receipt.artifactDigest, Number(proof.repairRounds))
      modelCalls += Number(summary.turns)
      const evidence = {
        stage,
        backend,
        model,
        workRequestBound: true,
        replayed: true,
        leaseEpoch: record.leaseEpoch,
        trace: {
          retained: operations.length,
          omitted: summary.omittedOperations,
          kinds: [...new Set(operations)],
        },
        elapsedMs: Date.now() - start,
        turns: summary.turns,
        tools: summary.toolCalls,
        toolCounts: summary.toolCounts,
        rejectedPlans: summary.rejectedPlans,
        plan: summary.executionPlan,
        context,
        usage: summary.usage,
        compute: summary.compute,
        recall,
        deliveryDigest,
        artifact: receipt.artifactDigest,
        review: { manifestDigest: exported.manifestDigest, changed: exported.changed },
        cases: receipt.cases,
        repairs: proof.repairs,
        coverage: proof.coverage,
      }
      log(evidence)
      if (!live) {
        assert.equal(proof.repairRounds, stage === 'first' ? 1 : 0)
        if (stage !== 'incident') assert(Number(context.collapsedSpans) > 0 && context.restoredPages === 1)
      }
      return record.id
    }
  }
  try {
    if (webAppUrl) web = await openLifecycleWeb({ webAppUrl, apiBaseUrl, cookie, projectId })
    await mkdir(catalog, { mode: 0o700 })
    await mkdir(workspaceRoot, { mode: 0o700 })
    if (upstream) {
      upstream.listen(0, '127.0.0.1')
      await once(upstream, 'listening')
    }
    const address = upstream?.address()
    worker = await startCloudWorkerDaemon({
      apiBaseUrl,
      workerToken: token(),
      workerId,
      signingSecret: secret(),
      sandboxMode: 'docker',
      sandboxImage: image,
      deliveryRoot: catalog,
      workspaceRoot,
      browserCheck: runBrowserCheck,
      maxNativeSlots: 2,
      standbySandboxes: 1,
      provider: 'deepseek',
      model,
      credentialStore: { getCredential: () => credential },
      budgetEnabled: true,
      maxTurns: 16,
      pollIntervalMs: 250,
      leaseDurationMs: 10000,
      taskTimeoutMs: 300000,
      contextTokens: live ? 14336 : 13312,
      allowTunFakeIp: process.env.DEVFLOW_ALLOW_TUN_FAKE_IP === 'true',
      ...(address &&
        typeof address !== 'string' && { testUpstreamOverrides: { deepseek: 'http://127.0.0.1:' + address.port } }),
    })
    const digest = await publishDeliveryPlan(catalog, plan)
    const first = await execute('first', digest)
    if (!args.includes('--single')) {
      const reviewPath = jobs + '/' + first + '/lesson'
      if (web) await web.review(first, 'quarantine', 1)
      else await api(reviewPath, { action: 'quarantine', expectedRevision: 0 })
      await api(reviewPath, { action: 'restore', expectedRevision: 0 }, 409)
      if (web) await web.review(first, 'restore', 2)
      else await api(reviewPath, { action: 'restore', expectedRevision: 1 })
      disabledJob = await execute('repeat', digest)
      if (web) await web.review(disabledJob, 'quarantine', 1)
      else await api(jobs + '/' + disabledJob + '/lesson', { action: 'quarantine', expectedRevision: 0 })
      assert.throws(
        () => catalogAction('export', disabledJob!, root),
        (e: unknown) => String((e as { stderr?: unknown }).stderr).includes('Cannot promote a quarantined lesson'),
      )
      const issue = path.join(root, 'incident.json')
      await writeFile(issue, JSON.stringify(incident), { mode: 0o600 })
      await execute('incident', catalogAction('incident', first, issue).deliveryDigest)
    }
    const usage = await api(jobs + '/usage?projectId=' + projectId)
    assert(Array.isArray(usage.members) && usage.members.length === 1)
    const member = executionRecord(usage.members[0])
    assert.equal(member.userId, owner.userId)
    assert.equal(member.attempts, args.includes('--single') ? 1 : 3)
    const calls = await tenantDatabase(db, orgId).query<{ json: { state: string; costUsd: number | null } }>(
      'SELECT json FROM model_call_attempts WHERE project_id=$1',
      [projectId],
    )
    assert.equal(calls.length, modelCalls)
    const routing = await readGatewayHealth(db, orgId)
    assert.equal(routing.dispatches, modelCalls)
    assert.equal(routing.circuits[0]?.state, 'closed')
    log({
      backend,
      image,
      stage: 'ledger',
      screenshots: web?.folder,
      attempts: member.attempts,
      cpuUsec: member.cpuUsec,
      incomplete: member.incomplete,
      calls: calls.length,
      unpriced: calls.filter((c) => typeof c.json.costUsd !== 'number').length,
      projectCostUsd: calls.reduce((sum, c) => sum + (c.json.costUsd ?? 0), 0),
    })
  } finally {
    try {
      try {
        await worker?.stop()
      } finally {
        await web?.close()
      }
    } finally {
      upstream?.close()
      await stopChild(child)
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }
})
