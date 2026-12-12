/** Runs a complete verified job in disposable sandboxes, using a deterministic model unless explicitly opted in. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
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
const credential = live ? process.env.DEEPSEEK_API_KEY : random()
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
let db: ReturnType<typeof createPostgresPoolClient> | undefined
async function fixture() {
  if (process.argv.includes('--postgres')) {
    const connectionString = process.env.DEVFLOW_DELIVERY_TEST_DATABASE_URL ?? ''
    const url = new URL(connectionString)
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(url.pathname, '/devflow_delivery_test')
    db = createPostgresPoolClient({connectionString, statementTimeoutMs:10_000, applicationName:'delivery-smoke'})
    const rows = await db.query("SELECT 1 FROM pg_tables WHERE schemaname='public' UNION ALL SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls)")
    assert.deepEqual(rows, [], 'Use an empty dedicated database and a non-elevated role')
    await runTeamMigrations(db, await readTeamMigrationCatalog())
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
  const { repository, owner, session, projectId, queue } = await fixture()
  const orgId = session.organizationId
  await repository.saveRuntimeBudgetPolicy({ projectId, enabled: true, monthlyLimitUsd: 0.50,
    warningThresholdUsd: 0.45, currency: 'USD', updatedAt: new Date().toISOString() }, owner)
  const sessionSecret = random(), workerSigningSecret = random()
  const apiBaseUrl = await listen(createTeamApiServer({ repository, executionJobRepository: queue, sessionSecret, workerSigningSecret }))
  const cookie = createSessionCookie({ authAccountId: session.authAccountId, organizationId: orgId }, sessionSecret).split(';')[0]!
  const deliveryDigest = await publishDeliveryPlan(catalog, {
    version: 1, orgId, projectId, entry: 'src/labels.py', files: { 'src/labels.py': 'import sys\nprint(sys.argv[1])\n' },
    criteria: [
      { id: 'AC1', requirement: 'Print the input argument with surrounding whitespace removed, then a newline.',
        examples: [{argv:['  private-label  '],before:'  private-label  \n',after:'private-label\n'}] },
      { id:'AC2', requirement:'Preserve interior whitespace and non-ASCII characters.',
        examples: [{argv:['中文  标签'],before:'中文  标签\n',after:'中文  标签\n'}] },
    ],
  })
  const request = { orgId, projectId, idempotencyKey:'delivery-smoke', executorKind:'native', sandboxMode:'docker',
    maxAttempts:1, payload:{ prompt:'Fix the small Python label CLI. Read src/labels.py and write the corrected file with write_file. No dependencies.',deliveryDigest } }
  const enqueue = () => fetch(apiBaseUrl + '/api/worker/jobs', {method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify(request)})
  const created = await enqueue()
  assert.equal(created.status, 201)
  const { job } = await created.json()
  assert.equal((await enqueue()).status, 200)

  let calls = 0
  const mock = live ? undefined : await listen(createServer(async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const body = Buffer.concat(chunks).toString()
    assert.equal(req.headers.authorization, 'Bearer ' + credential)
    assert(!body.includes('private-label') && !body.includes(credential))
    // First claim completion without an edit. The host must ask for a repair.
    const edit = ++calls === 2
    if (edit) assert(body.includes('AC1.1'))
    res.writeHead(200, { 'content-type':'application/json' }).end(JSON.stringify({
      model:'deepseek-v4-flash',usage:{prompt_tokens:30,completion_tokens:15,prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:30},
      choices:[{finish_reason:edit?'tool_calls':'stop',message:{role:'assistant',content:edit?null:'Complete.',
        ...(edit && {tool_calls:[{type:'function',id:'edit',function:{name:'write_file',
          arguments:JSON.stringify({path:'src/labels.py',content:'import sys\nprint(sys.argv[1].strip())\n'})}}]})}}] }))
  }))
  const workerId = 'delivery-smoke'
  const workerToken = mintWorkerToken({workerId,orgIds:[orgId],permissions:['claim','heartbeat','complete','fail','reconcile'],
    exp:Math.floor(Date.now()/1000)+600}, workerSigningSecret)
  daemon = await startCloudWorkerDaemon({apiBaseUrl, workerToken, workerId, workspaceRoot:workspace,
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
    const artifact = await readDeliveryArtifact(catalog, receipt.artifactDigest)
    assert.equal(artifact.inputDigest, record.inputDigest)
    assert.equal(artifact.id, job.id)
    assert.equal(artifact.leaseEpoch, record.leaseEpoch)
    assert.deepEqual(artifact.cases, receipt.cases)
    assert.deepEqual(Object.keys(artifact.files), ['src/labels.py'])
    assert(!JSON.stringify(record.resultSummary).includes('import sys'))
    if (!live) assert.equal(calls, 3)
    await daemon.stop()
    assert.deepEqual(await readdir(workspace), [])
    console.log(JSON.stringify({ storage: db ? 'postgres' : 'seed', backend: live ? 'deepseek' : 'fixture', image, elapsedMs: Date.now() - started,
      usage: record.resultSummary!.usage, turns: record.resultSummary!.turns, cases:receipt.cases, cleanup:'ok' }))
    break
  }
} finally {
  await daemon?.stop()
  await db?.close()
  for (const server of servers) { server.close(); server.closeAllConnections() }
  await rm(root, { recursive:true, force:true })
}
