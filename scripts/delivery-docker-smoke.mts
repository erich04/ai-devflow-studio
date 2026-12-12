/** Runs a complete verified job in disposable sandboxes, using a deterministic model unless explicitly opted in. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import type { Server } from 'node:http'
import { createDeliveryModel } from './delivery-test-model.mts'
import { startDeliveryCompose } from './delivery-compose.mts'
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createSessionCookie } from '../apps/api/src/auth/session-cookie.ts'
import { mintWorkerToken } from '../apps/api/src/auth/worker-auth.ts'
import { SeedExecutionJobRepository } from '../apps/api/src/repositories/seed-execution-job-repository.ts'
import { createSeedTeamRepository } from '../apps/api/src/repositories/team-repository.ts'
import { createPostgresPoolClient } from '../apps/api/src/db/postgres-client.ts'
import { readTeamMigrationCatalog, runTeamMigrations } from '../apps/api/src/db/migrate.ts'
import { createPostgresTeamRepository } from '../apps/api/src/repositories/postgres-team-repository.ts'
import { PostgresExecutionJobRepository } from '../apps/api/src/repositories/postgres-execution-job-repository.ts'
import { createTeamApiServer } from '../apps/api/src/server.ts'
import { startCloudWorkerDaemon } from '../apps/worker/src/daemon.ts'
import { publishDeliveryPlan, readDeliveryArtifact } from '../apps/worker/src/runner/verified-delivery.ts'
import { deliveryReceipt, digestExecutionJson } from '../packages/shared/src/execution-job.ts'

const live = process.argv.includes('--deepseek')
const image = process.env.DEVFLOW_SANDBOX_IMAGE || execFileSync('docker',
  ['image','inspect','python:3.13-alpine','--format','{{index .RepoDigests 0}}'], { encoding: 'utf8' }).trim()
const random = () => randomBytes(32).toString('hex')
const inCompose = process.argv.includes('--compose')
const browser = process.argv.includes('--browser')
if (browser && !inCompose) throw new Error('Web smoke requires --compose --browser')
let web: Awaited<ReturnType<typeof import('./delivery-web.mts').openDeliveryWeb>> | undefined
if (inCompose && (live || process.argv.includes('--postgres'))) throw new Error('Compose has its own isolated database and synthetic model')
const credential = live ? process.env.DEEPSEEK_API_KEY : 'fixture-' + random()
delete process.env.DEEPSEEK_API_KEY
if (!credential) throw new Error('Provide a DeepSeek credential for the explicit live smoke')
const servers: Server[] = []
async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  servers.push(server)
  const address = server.address()
  assert(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}
const root = await realpath(await mkdtemp(path.join(tmpdir(), 'devflow-verified-')))
const catalog = path.join(root, 'private'), workspace = path.join(root, 'workspaces')
const started = Date.now()
let compose: Awaited<ReturnType<typeof startDeliveryCompose>> | undefined
let db: ReturnType<typeof createPostgresPoolClient> | undefined
async function fixture() {
  if (compose || process.argv.includes('--postgres')) {
    const connectionString = compose?.dbUrl ?? process.env.DEVFLOW_DELIVERY_TEST_DATABASE_URL ?? ''
    const url = new URL(connectionString)
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(url.pathname, compose ? '/devflow' : '/devflow_delivery_test')
    db = createPostgresPoolClient({connectionString, statementTimeoutMs:10_000, applicationName:'delivery-smoke'})
    const rows = await db.query("SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls)")
    if (!compose) assert.deepEqual(await db.query("SELECT 1 FROM pg_tables WHERE schemaname='public'"), [])
    assert.deepEqual(rows, [], 'Use an empty dedicated database and a non-elevated role')
    if (!compose) await runTeamMigrations(db, await readTeamMigrationCatalog())
    const repository = createPostgresTeamRepository(db, {multiOrganizationEnabled:true})
    const result = await repository.resolveOrBootstrapGitHubIdentity({providerAccountId:'612001',name:'Test operator'})
    assert(result.status === 'created')
    const owner = (await repository.resolveBrowserSession(result.identity.authAccount.id))!
    const project = await repository.createProject({name:'Labels',slug:'labels',description:'',repository:'demo/labels'},owner)
    const session = (await repository.resolveBrowserSession(result.identity.authAccount.id, owner.organizationId))!
    return {repository, owner, session, projectId:project.id, queue:new PostgresExecutionJobRepository(db)}
  }
  const repository = createSeedTeamRepository()
  const session = (await repository.resolveBrowserSession('acct-demo-u-yu'))!
  const owner = (await repository.resolveBrowserSession('acct-demo-u-erich'))!
  const projectId = session.projectMemberships[0]!.projectId
  const queue = new SeedExecutionJobRepository({projectExists: (o,p) => o === session.organizationId && p === projectId})
  return {repository, owner, session, projectId, queue}
}

let daemon: Awaited<ReturnType<typeof startCloudWorkerDaemon>> | undefined
try {
  await mkdir(workspace)
  await mkdir(catalog, { mode: 0o700 })
  if (inCompose) await mkdir(path.join(catalog, 'artifacts'), { mode: 0o700 })
  const sessionSecret = random(), workerSigningSecret = random()
  if (inCompose) compose = await startDeliveryCompose({ browser, root, workspace, catalog, image, sessionSecret, workerSigningSecret, credential })
  const { repository, owner, session, projectId, queue } = await fixture()
  const orgId = session.organizationId
  await repository.saveRuntimeBudgetPolicy({ projectId, enabled: true, monthlyLimitUsd: 0.50,
    warningThresholdUsd: 0.45, currency: 'USD', updatedAt: new Date().toISOString() }, owner)
  const apiBaseUrl = compose?.apiUrl ?? await listen(createTeamApiServer({ repository, executionJobRepository: queue, sessionSecret, workerSigningSecret }))
  const cookie = createSessionCookie({ authAccountId: session.authAccountId, organizationId: orgId }, sessionSecret).split(';')[0]!
  const deliveryDigest = await publishDeliveryPlan(catalog, {
    version: 1, orgId, projectId, entry: 'src/labels.py', files: { 'src/labels.py': 'import sys\nprint(sys.argv[1])\n' },
    criteria: [
      { id: 'AC1', requirement: 'Print the input argument with surrounding whitespace removed, then a newline.',
        examples: [{argv:['  private-label  '],before:'  private-label  \n',after:'private-label\n'}] },
      { id:'AC2', requirement:'Preserve interior whitespace and non-ASCII characters.',
        examples: [{argv:['中文  标签'],before:'中文  标签\n',after:'中文  标签\n'}] },
      { id:'AC3', requirement:'For whitespace-only input, emit no stdout, write "Empty label" with one newline to stderr and exit 2.',
        examples: [{ argv:['   '], before:'   \n', after:{ stdout:'', stderr:'Empty label\n', exitCode:2 } }] },
    ],
  })
  const request = { orgId, projectId, idempotencyKey:'delivery-smoke', executorKind:'native', sandboxMode:'docker',
    maxAttempts:1, payload:{ prompt:'Fix the small Python label CLI. Read src/labels.py and write the corrected file with write_file. No dependencies.',deliveryDigest } }
  if (compose) {
    const refused = await fetch(apiBaseUrl + '/api/worker/jobs', { method:'POST',headers:{ cookie,origin:'https://unrelated.invalid','content-type':'application/json' },body:JSON.stringify(request) })
    assert.equal(refused.status, 403)
    assert(!refused.headers.get('access-control-allow-origin'))
    await refused.body?.cancel()
  }
  async function dispatch() {
    if (compose?.webUrl) {
      web = await (await import('./delivery-web.mts')).openDeliveryWeb({ webUrl: compose.webUrl, projectId, cookie })
      return { id: await web.dispatch(request.payload.prompt, deliveryDigest) }
    }
    const enqueue = () => fetch(apiBaseUrl + '/api/worker/jobs', {method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify(request)})
    const created = await enqueue()
    assert.equal(created.status, 201)
    const { job } = await created.json()
    assert.equal((await enqueue()).status, 200)
    return { id: job.id as string }
  }
  const job = await dispatch()

  const model = live || compose ? undefined : createDeliveryModel(credential)
  const mock = model ? await listen(model.server) : undefined
  const workerId = 'delivery-smoke'
  const workerToken = mintWorkerToken({workerId,orgIds:[orgId],permissions:['claim','heartbeat','complete','fail','reconcile'],
    exp:Math.floor(Date.now()/1000)+600}, workerSigningSecret)
  if (compose) {
    try { compose.runWorker(workerToken) }
    catch (cause) {
      const record = await queue.getExecutionJob(job.id)
      throw new Error('Container worker failed: ' + (record?.failureCode ?? record?.status ?? 'missing'), { cause })
    }
  } else daemon = await startCloudWorkerDaemon({apiBaseUrl, workerToken, workerId, workspaceRoot:workspace,
    deliveryRoot:catalog, sandboxMode:'docker', sandboxImage:image, signingSecret:random(), provider:'deepseek',
    model:'deepseek-v4-flash', maxTurns:6, pollIntervalMs:150, taskTimeoutMs:180_000, leaseDurationMs:5000,
    budgetEnabled:true, credentialStore:{getCredential:()=>credential},
    ...(mock && {testUpstreamOverrides:{deepseek:mock}}),
    allowTunFakeIp:process.env.DEVFLOW_ALLOW_TUN_FAKE_IP === 'true',
  })
  for (;;) {
    const record = (await queue.getExecutionJob(job.id))!
    if (record.status === 'queued' || record.status === 'leased') {
      assert(Date.now()-started < 200_000, 'Worker did not settle the lease')
      await delay(200)
      continue
    }
    assert.equal(record.status, 'completed', 'Execution failed: ' + record.failureCode)
    assert.equal(await digestExecutionJson(record.resultSummary), record.resultDigest)
    const receipt = deliveryReceipt(record.resultSummary!.verification, deliveryDigest, record.leaseEpoch)
    const artifact = compose ? compose.inspectArtifact(receipt.artifactDigest) : await readDeliveryArtifact(catalog, receipt.artifactDigest)
    assert.equal(artifact.inputDigest, record.inputDigest)
    assert.equal(artifact.id, job.id)
    assert.equal(artifact.leaseEpoch, record.leaseEpoch)
    assert.deepEqual(artifact.cases, receipt.cases)
    assert.deepEqual(receipt.cases.map(c => [c.id, c.kind, c.passed]), [
      ['AC1.1', 'change', true], ['AC2.1', 'regression', true], ['AC3.1', 'change', true],
    ])
    assert.deepEqual(Object.keys(artifact.files), ['src/labels.py'])
    assert(!JSON.stringify(record.resultSummary).includes('import sys'))
    if (model) assert.equal(model.count(), 3)
    await daemon?.stop()
    assert.deepEqual(await readdir(workspace), [])
    const browserEvidence = await web?.verify(job.id, receipt.artifactDigest)
    console.log(JSON.stringify({ browserEvidence, storage: compose ? 'compose-tls-postgres' : db ? 'postgres' : 'seed', backend: live ? 'deepseek' : 'fixture', image, elapsedMs: Date.now() - started,
      usage: record.resultSummary!.usage, turns: record.resultSummary!.turns, cases:receipt.cases, cleanup:'ok' }))
    break
  }
} finally {
  await web?.close()
  await daemon?.stop()
  await db?.close()
  await compose?.stop()
  for (const server of servers) { server.close(); server.closeAllConnections() }
  await rm(root, { recursive:true, force:true })
}
