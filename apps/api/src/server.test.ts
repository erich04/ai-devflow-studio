// @vitest-environment node
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { digestExecutionJson, type ExecutionJob } from '@ai-devflow/shared'
import { createSessionCookie } from './auth/session-cookie'
import { mintWorkerToken } from './auth/worker-auth'
import { SeedExecutionJobRepository } from './repositories/seed-execution-job-repository'
import { createSeedTeamRepository } from './repositories/team-repository'
import { TenantEventBus } from './routes/event-stream-routes'
import type { GitHubDelivery } from './routes/github-webhook-routes'
import { createTeamApiServer } from './server'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of cleanups.splice(0)) {
    await close()
  }
})

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (buffer: string) => boolean,
  initial = '',
): Promise<string> {
  let buffer = initial
  while (!predicate(buffer)) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += Buffer.from(value).toString('utf8')
  }
  return buffer
}

async function startFixtureServer() {
  const repository = createSeedTeamRepository()
  const session = (await repository.resolveBrowserSession('acct-demo-u-yu'))!
  const projectId = session.projectMemberships[0]!.projectId
  const orgId = session.organizationId
  const executionJobRepository = new SeedExecutionJobRepository({
    projectExists: (candidateOrgId, candidateProjectId) =>
      candidateOrgId === orgId && candidateProjectId === projectId,
  })
  const sessionSecret = randomBytes(32).toString('hex')
  const workerSigningSecret = randomBytes(32).toString('hex')
  const webhookSecret = randomBytes(32).toString('hex')
  const webAppUrl = 'http://127.0.0.1:4311'
  const cookie = createSessionCookie(
    { authAccountId: session.authAccountId, organizationId: orgId },
    sessionSecret,
  ).split(';')[0]!
  const eventBus = new TenantEventBus()
  const acceptedDeliveries = new Map<string, GitHubDelivery>()

  const server = createTeamApiServer({
    repository,
    executionJobRepository,
    sessionSecret,
    webAppUrl,
    workerSigningSecret,
    eventBus,
    eventStreamKeepaliveMs: 100,
    githubWebhook: {
      signingSecret: webhookSecret,
      resolveAssignment: async (repo, installationId) =>
        repo === 'team/repo' && installationId === '42'
          ? { orgId, projectId, actorId: session.userId }
          : null,
      deliveries: {
        async accept(delivery) {
          const existing = acceptedDeliveries.get(delivery.deliveryId)
          if (existing) {
            const same =
              existing.orgId === delivery.orgId &&
              existing.projectId === delivery.projectId &&
              existing.payloadSha256 === delivery.payloadSha256
            return { outcome: same ? 'duplicate' : 'denied' }
          }
          acceptedDeliveries.set(delivery.deliveryId, delivery)
          return { outcome: 'created', workRequestId: `wr-${delivery.deliveryId}` }
        },
      },
    },
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(async () => {
    if (!server.listening) return
    const closed = once(server, 'close')
    server.close()
    await closed
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP server address')
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    server,
    repository,
    orgId,
    projectId,
    cookie,
    webAppUrl,
    workerSigningSecret,
    webhookSecret,
    eventBus,
    acceptedDeliveries,
  }
}

describe('createTeamApiServer Phase-4 ingress, SSE, and worker wiring', () => {
  it('serves live SSE streams, signed raw-body GitHub webhooks, and worker job lifecycle end-to-end, closing SSE cleanly on server.close', async () => {
    const f = await startFixtureServer()

    // 1. Unauthenticated SSE is denied with 401 before streaming.
    const unauthStream = await fetch(`${f.baseUrl}/api/events/stream?projectId=${f.projectId}`)
    expect(unauthStream.status).toBe(401)
    await unauthStream.text()

    // 2. Authenticated SSE stream opens with text/event-stream headers.
    const sseResponse = await fetch(`${f.baseUrl}/api/events/stream?projectId=${f.projectId}`, {
      headers: { cookie: f.cookie },
      signal: AbortSignal.timeout(5_000),
    })
    expect(sseResponse.status).toBe(200)
    expect(sseResponse.headers.get('content-type')).toContain('text/event-stream')
    const reader = sseResponse.body!.getReader()

    // 3. Unsigned/tampered GitHub webhook is rejected with 401 before JSON parsing.
    const rawWebhookPayload = Buffer.from(
      '{\n  "repository": { "full_name": "Team/Repo" },\n  "installation": { "id": 42 },\n  "issue": { "title": "Webhook issue", "body": "Signed raw body" }\n}\n',
    )
    const badWebhook = await fetch(`${f.baseUrl}/api/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-github-delivery': 'delivery-bad',
        'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
      },
      body: rawWebhookPayload,
    })
    expect(badWebhook.status).toBe(401)
    await badWebhook.text()

    // 4. Signed GitHub webhook verifies exact raw bytes, creates work request, and pushes work_request.created over SSE.
    const signature = `sha256=${createHmac('sha256', f.webhookSecret).update(rawWebhookPayload).digest('hex')}`
    const webhookRes = await fetch(`${f.baseUrl}/api/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-github-delivery': 'delivery-live-1',
        'x-hub-signature-256': signature,
      },
      body: rawWebhookPayload,
    })
    expect(webhookRes.status).toBe(201)
    expect(await webhookRes.json()).toEqual({ ok: true, workRequestId: 'wr-delivery-live-1' })

    let streamText = await readUntil(
      reader,
      (text) => text.includes('event: work_request.created') && text.includes('wr-delivery-live-1'),
    )
    expect(streamText).toContain('event: work_request.created')
    expect(streamText).toContain('"workRequestId":"wr-delivery-live-1"')
    expect(streamText).toContain('"source":"github_webhook"')

    // 5. Enqueue job via browser cookie, query via GET /api/worker/jobs?projectId=...&status=..., then claim & complete with signed worker token.
    const enqueueRes = await fetch(`${f.baseUrl}/api/worker/jobs`, {
      method: 'POST',
      headers: {
        cookie: f.cookie,
        origin: f.webAppUrl,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        orgId: f.orgId,
        projectId: f.projectId,
        idempotencyKey: 'server-live-job-1',
        executorKind: 'native',
        sandboxMode: 'docker',
        payload: { prompt: 'live-server-e2e' },
      }),
    })
    expect(enqueueRes.status).toBe(201)
    const { job } = (await enqueueRes.json()) as { job: ExecutionJob }

    const listRes = await fetch(
      `${f.baseUrl}/api/worker/jobs?projectId=${encodeURIComponent(f.projectId)}&status=queued`,
      { headers: { cookie: f.cookie } },
    )
    expect(listRes.status).toBe(200)
    expect(await listRes.json()).toMatchObject({
      jobs: [expect.objectContaining({ id: job.id, status: 'queued' })],
    })

    const workerToken = mintWorkerToken(
      {
        workerId: 'worker-live-1',
        orgIds: [f.orgId],
        permissions: ['claim', 'heartbeat', 'complete', 'fail', 'reconcile', 'read'],
        exp: Math.floor(Date.now() / 1000) + 300,
      },
      f.workerSigningSecret,
    )

    const claimRes = await fetch(`${f.baseUrl}/api/worker/jobs/claim`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ leaseDurationMs: 30_000 }),
    })
    expect(claimRes.status).toBe(200)
    const { job: leased } = (await claimRes.json()) as { job: ExecutionJob }
    expect(leased).toMatchObject({ id: job.id, status: 'leased', leaseEpoch: 1 })

    const completeRes = await fetch(`${f.baseUrl}/api/worker/jobs/${job.id}/complete`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        leaseEpoch: leased.leaseEpoch,
        inputDigest: leased.inputDigest,
        resultDigest: await digestExecutionJson({ ok: true }),
        resultSummary: { ok: true },
      }),
    })
    expect(completeRes.status).toBe(200)
    expect(await completeRes.json()).toMatchObject({ job: { id: job.id, status: 'completed' } })

    streamText = await readUntil(
      reader,
      (text) => text.includes('"status":"completed"'),
      streamText,
    )
    expect(streamText).toContain('event: execution_job.updated')
    expect(streamText).toContain('"status":"queued"')
    expect(streamText).toContain('"status":"leased"')
    expect(streamText).toContain('"status":"completed"')

    // 6. Calling server.close() cleanly ends active SSE streams without hanging.
    const closed = once(f.server, 'close')
    f.server.close()
    while (!(await reader.read()).done) {
      // Drain until stream closes cleanly.
    }
    await closed
  })

  it('rejects weak workerSigningSecret at startup and handles malformed URLs with 400', async () => {
    const repository = createSeedTeamRepository()
    expect(() =>
      createTeamApiServer({
        repository,
        sessionSecret: randomBytes(32).toString('hex'),
        workerSigningSecret: 'too-short',
      }),
    ).toThrow(/at least 32 bytes/)
    expect(() =>
      createTeamApiServer({
        repository,
        sessionSecret: randomBytes(32).toString('hex'),
        workerSigningSecret: ' '.repeat(40),
      }),
    ).toThrow(/at least 32 bytes/)

    const f = await startFixtureServer()
    const port = Number(new URL(f.baseUrl).port)
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '//[::1',
          headers: { host: 'malformed host header' },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(status).toBe(400)
  })

  it('serves worker budget reserve/settle over HTTP with x-devflow-trace-id response headers and quota audit trace propagation', async () => {
    const f = await startFixtureServer()
    const owner = (await f.repository.resolveBrowserSession('acct-demo-u-erich'))!
    await f.repository.saveRuntimeBudgetPolicy(
      {
        projectId: f.projectId,
        enabled: true,
        monthlyLimitUsd: 1000,
        warningThresholdUsd: 800,
        currency: 'USD',
        updatedAt: new Date().toISOString(),
      },
      owner,
    )

    const enqueueRes = await fetch(`${f.baseUrl}/api/worker/jobs`, {
      method: 'POST',
      headers: {
        cookie: f.cookie,
        origin: f.webAppUrl,
        'content-type': 'application/json',
        'x-devflow-trace-id': 'trace-http-enqueue',
      },
      body: JSON.stringify({
        orgId: f.orgId,
        projectId: f.projectId,
        idempotencyKey: 'http-budget-job-1',
        executorKind: 'native',
        sandboxMode: 'docker',
        payload: { prompt: 'http-budget' },
      }),
    })
    expect(enqueueRes.status).toBe(201)
    expect(enqueueRes.headers.get('x-devflow-trace-id')).toBe('trace-http-enqueue')
    expect(enqueueRes.headers.get('access-control-expose-headers')).toContain('x-devflow-trace-id')
    const { job } = (await enqueueRes.json()) as { job: ExecutionJob }

    const workerToken = mintWorkerToken(
      {
        workerId: 'worker-http-budget-1',
        orgIds: [f.orgId],
        permissions: ['claim', 'heartbeat', 'complete', 'fail', 'reconcile', 'read'],
        exp: Math.floor(Date.now() / 1000) + 300,
      },
      f.workerSigningSecret,
    )

    const claimRes = await fetch(`${f.baseUrl}/api/worker/jobs/claim`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workerToken}`,
        'content-type': 'application/json',
        'x-devflow-trace-id': 'trace-http-claim',
      },
      body: JSON.stringify({ leaseDurationMs: 30_000 }),
    })
    expect(claimRes.status).toBe(200)
    expect(claimRes.headers.get('x-devflow-trace-id')).toBe('trace-http-claim')
    const { job: leased } = (await claimRes.json()) as { job: ExecutionJob }

    const quote = {
      id: 'http-call-1',
      projectId: 'spoof',
      model: 'deepseek-flash',
      providerId: 'deepseek',
      inputTokens: 1000,
      maxOutputTokens: 100,
      billingProvider: 'deepseek',
    }
    const reserveRes = await fetch(`${f.baseUrl}/api/worker/jobs/${job.id}/budget/reserve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workerToken}`,
        'content-type': 'application/json',
        'x-devflow-trace-id': 'trace-http-reserve',
      },
      body: JSON.stringify({ leaseEpoch: leased.leaseEpoch, quote }),
    })
    expect(reserveRes.status).toBe(200)
    expect(reserveRes.headers.get('x-devflow-trace-id')).toBe('trace-http-reserve')
    expect(await reserveRes.json()).toMatchObject({ accepted: true, traceId: 'trace-http-reserve' })

    vi.spyOn(f.repository.security, 'getQuota').mockRejectedValueOnce(new Error('quota unavailable'))
    const blockedRes = await fetch(`${f.baseUrl}/api/worker/jobs/${job.id}/budget/reserve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workerToken}`,
        'content-type': 'application/json',
        'x-devflow-trace-id': 'trace-http-quota-block',
      },
      body: JSON.stringify({ leaseEpoch: leased.leaseEpoch, quote: { ...quote, id: 'http-call-blocked' } }),
    })
    expect(blockedRes.status).toBe(402)
    expect(blockedRes.headers.get('x-devflow-trace-id')).toBe('trace-http-quota-block')
    expect(await blockedRes.json()).toMatchObject({
      accepted: false,
      orgQuota: { reason: 'quota_unavailable' },
      traceId: 'trace-http-quota-block',
    })
    expect(
      await f.repository.security.listSecurityEvents(f.orgId, { eventType: 'quota_blocked', limit: 5, offset: 0 }),
    ).toEqual([
      expect.objectContaining({
        eventType: 'quota_blocked',
        projectId: f.projectId,
        traceId: 'trace-http-quota-block',
      }),
    ])

    const settleRes = await fetch(`${f.baseUrl}/api/worker/jobs/${job.id}/budget/settle`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workerToken}`,
        'content-type': 'application/json',
        'x-devflow-trace-id': 'trace-http-settle',
      },
      body: JSON.stringify({
        leaseEpoch: leased.leaseEpoch,
        settlement: {
          id: quote.id,
          projectId: 'spoof',
          state: 'completed',
          usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheMissTokens: 120, cacheStatus: 'complete' },
        },
      }),
    })
    expect(settleRes.status).toBe(200)
    expect(settleRes.headers.get('x-devflow-trace-id')).toBe('trace-http-settle')
    expect(await settleRes.json()).toEqual({ ok: true, traceId: 'trace-http-settle' })
  })
})

describe('HTTP gateway', () => {
  it('limits credentialed browser requests to the configured Web origin and rejects simple cross-site writes', async () => {
    const f = await startFixtureServer()
    const target = f.baseUrl + '/api/team/projects'
    const allowed = await fetch(target, { method: 'OPTIONS', headers: { origin: f.webAppUrl } })
    expect(allowed.headers.get('access-control-allow-origin')).toBe(f.webAppUrl)
    expect(allowed.headers.get('access-control-allow-credentials')).toBe('true')
    expect(allowed.headers.get('access-control-allow-methods')).toContain('DELETE')
    const headers = { origin: 'https://untrusted.invalid', cookie: f.cookie }
    const denied = await fetch(target, { method: 'POST', headers, body: '{}' })
    expect(denied.status).toBe(403)
    expect(denied.headers.has('access-control-allow-origin')).toBe(false)
    expect(denied.headers.get('x-devflow-trace-id')).toBeTruthy()
    const form = await fetch(target, { method: 'POST', headers: { ...headers, origin: f.webAppUrl }, body: '{}' })
    expect(form.status).toBe(415)
  })
})
