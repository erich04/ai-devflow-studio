/** End-to-end HTTP load, not simultaneous model calls or containers. */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import type { ChildProcess } from 'node:child_process'
import {applyFleetPolicy, inspectFleet} from '../apps/api/src/repositories/worker-fleet.ts'
import { mintWorkerToken } from '../apps/api/src/auth/worker-auth.ts'
import { HttpExecutionJobQueue } from '../apps/worker/src/runner/http-execution-job-queue.ts'
import { createTenant, secret, startFixtureChild, stopChild, withDatabase } from './disposable-team.mts'

const count = Number(process.argv[2] ?? 10000)
const concurrency = Number(process.argv[3] ?? 24)
const tenants = 20, slots = 4
const managed = process.argv[4]==='--managed'
assert(Number.isSafeInteger(count) && count >= 100 && count <= 100000 && count % tenants === 0)
assert(Number.isSafeInteger(concurrency) && concurrency > 0 && concurrency <= 64)

async function parallel(size: number, width: number, run: (index: number) => Promise<void>) {
  let next = 0
  const results = await Promise.allSettled(Array.from({ length: width }, async () => {
    while (next < size) await run(next++)
  }))
  for (const r of results) if (r.status === 'rejected') throw r.reason
}
function latencies(values: number[]) {
  values.sort((a, b) => a - b)
  const pct = (p: number) => Math.round(values[Math.ceil(p * values.length) - 1]! * 10) / 10
  return { samples: values.length, p50Ms:pct(.5), p95Ms:pct(.95), p99Ms:pct(.99) }
}
const receipt = await withDatabase(async ({ db, connectionString }) => {
  const sessionSecret = secret(), workerSigningSecret = secret()
  const children: ChildProcess[] = []
  try {
    const replicas: string[] = []
    for (let i = 0; i < 2; i++) {
      const { child, value } = await startFixtureChild('api', { connectionString, sessionSecret, workerSigningSecret })
      children.push(child)
      replicas.push(value)
    }
    const teams: Team[] = []
    for (let i = 0; i < tenants; i++) teams.push(await createTenant(db, sessionSecret, i))
    type Team = Awaited<ReturnType<typeof createTenant>>
    const post = async (replica: number, team: Team, key: string) => {
      const response = await fetch(replicas[replica] + '/api/worker/jobs', {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(30000),
        headers: { 'content-type':'application/json', cookie:team.cookie },
        body:JSON.stringify({ orgId:team.orgId, projectId:team.projectId, executorKind:'native',
          sandboxMode:'docker', idempotencyKey:key, payload:{ prompt:'Synthetic queue probe' } }),
      })
      const body = await response.json()
      if (response.status === 429) {
        assert.equal(body.code, 'QUEUE_RATE_LIMIT')
        assert(Number(response.headers.get('retry-after')) > 0)
      }
      return { status:response.status, id:body.job?.id }
    }

    const isolated = await createTenant(db, sessionSecret, tenants)
    await db.query('INSERT INTO execution_queue_limits(org_id, rate_per_minute, burst, tokens) VALUES ($1,1,2,2)', [isolated.orgId])
    const burst = await Promise.all(Array.from({ length: 24 }, (_, i) => post(i % 2, isolated, 'burst-' + i)))
    const admitted = burst.filter(r => r.status === 201).length
    const denied = burst.filter(r => r.status === 429).length
    assert.equal(admitted, 2)
    assert.equal(denied, 22)
    const winner = burst.findIndex(r => r.status === 201)
    assert.deepEqual(await post(1 - winner % 2, isolated, 'burst-' + winner), { status:200, id:burst[winner]!.id })

    function token(workerId: string, orgIds: string[]) {
      return mintWorkerToken({ workerId, orgIds, permissions:['claim','heartbeat','complete','fail','reconcile'],
        exp:Math.floor(Date.now()/1000) + 3600 }, workerSigningSecret)
    }
    const lost = await startFixtureChild('lease', { origin:replicas[0]!, token:token('interrupted', [isolated.orgId]) })
    children.push(lost.child)
    const killedAt = performance.now()
    await stopChild(lost.child, 'SIGKILL')
    const queues = replicas.map((origin, i) => new HttpExecutionJobQueue(origin, () => token('recovery-' + i, [isolated.orgId])))
    const recovered: string[] = []
    while (!recovered.length && performance.now() - killedAt < 5000) {
      await delay(75)
      const checks = await Promise.all(queues.map(q => q.reconcileExpiredLeases(new Date())))
      recovered.push(...checks.flatMap(r => r.requeuedJobIds))
    }
    assert.deepEqual(recovered, [lost.value])
    const replacement = await queues[1]!.claimNextExecutionJob('recovery-1', 30000)
    assert.equal(replacement?.id, lost.value)
    assert.equal(replacement?.leaseEpoch, 2)
    const takeoverMs = Math.round(performance.now() - killedAt)
    const stale = new HttpExecutionJobQueue(replicas[0]!, () => token('interrupted', [isolated.orgId]))
    await assert.rejects(stale.heartbeatExecutionJob(lost.value, 'interrupted', 1, 30000), { code: 'FENCED' })
    const orgIds = teams.map(t => t.orgId)
    await db.query(`INSERT INTO execution_queue_limits(org_id,rate_per_minute,burst,tokens,max_outstanding,max_active)
      SELECT org,100000,$2::int,$2::int,$2::int,$3 FROM unnest($1::text[]) org`, [orgIds, count / tenants, slots])
    const enqueues: number[] = []
    const start = performance.now()
    await parallel(count, concurrency, async index => {
      const at = performance.now()
      const r = await post((index + Math.floor(index/tenants)) % 2, teams[index % tenants]!, 'bench-' + index)
      assert.equal(r.status, 201)
      enqueues.push(performance.now() - at)
    })
    const elapsedMs = Math.round(performance.now() - start)
    const [stored] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM execution_jobs WHERE org_id=ANY($1) AND status='queued'", [orgIds])
    assert.equal(stored?.n, count)
    const workers = replicas.map((origin, i) => new HttpExecutionJobQueue(origin, () => token('pool-' + i, orgIds)))
    const claims: number[] = [], ids = new Set<string>(), orgs = new Map<string, number>()
    const fleet: Array<{nodes:number;leases:number[];queued:number;eligible:number;additional:number}>=[]
    const provision=async (index:number,slots:number)=>{
      await applyFleetPolicy(db,{nodes:[{workerId:'pool-'+index,cpuMillis:slots*1000,memoryMiB:slots*512,scratchMiB:slots*128,
        maxLeases:slots,allowCommand:false,allowNative:true,allowDelivery:false,draining:false}],
        organizations:index===0?orgIds.map(orgId=>({orgId,managedWorkersOnly:true})):[]})
    }
    async function measure(){
      const result=await inspectFleet(db)
      const lane=result.managedDockerQueue.find(row=>row.kind==='native')!
      fleet.push({nodes:result.nodes.length,leases:result.nodes.map(n=>n.active),queued:lane.queued,
        eligible:lane.ready,additional:result.suggestedAdditionalNodes})
    }
    if(managed){
      await provision(0,24);await provision(1,24)
      for(const worker of workers)assert.equal(await worker.claimableExecutionJobs({}),24)
      await measure()
      assert.equal(fleet[0]!.additional,8)
    }
    async function claim(index: number) {
      const at = performance.now()
      const owner=index%workers.length
      const job = await workers[owner]!.claimNextExecutionJob('pool-' + owner, 120000)
      if (!job) return
      claims.push(performance.now() - at)
      assert(!ids.has(job.id))
      ids.add(job.id)
      orgs.set(job.orgId, (orgs.get(job.orgId) ?? 0) + 1)
    }
    for (let i = 0; i < tenants; i++) await claim(i)
    assert.equal(orgs.size, tenants, 'First rotation should serve every tenant once')
    await parallel(tenants * slots * 2, 8, claim)
    if(managed){
      await measure()
      assert.deepEqual(fleet[1]!.leases,[24,24])
      assert.equal(fleet[1]!.eligible,32)
      const third=new HttpExecutionJobQueue(replicas[0]!,()=>token('pool-2',orgIds))
      assert.equal(await third.claimableExecutionJobs({}),0)
      await provision(2,32)
      workers.push(third)
      await parallel(40,6,i=>claim(i*3+2))
      await measure()
      assert.deepEqual(fleet[2]!.leases,[24,24,32])
      assert.equal(fleet[2]!.additional,0)
      assert.equal(fleet[2]!.eligible,0)
    }
    assert.equal(ids.size, slots * tenants)
    assert([...orgs.values()].every(n => n === slots))
    assert.equal(await workers[0]!.claimableExecutionJobs({}), 0)
    return { apiProcesses:replicas.length, clients:concurrency, ...(managed&&{fleet}), sharedBurst:{admitted, denied, replay:200},
      takeover:{leaseMs:750, takeoverMs, requeues:recovered.length, epoch:2, staleHeartbeat:'FENCED'},
      tenants, queued:count, elapsedMs, acceptedPerSecond:Math.round(count*1000/elapsedMs),
      enqueue:latencies(enqueues), claim:latencies(claims), firstRotationOrgs:orgs.size, concurrentLeases:ids.size,
      leasesPerTenant:slots, duplicateClaims:0, saturatedDemand:0, modelsCalled:0 }
  } finally { await Promise.all(children.map(child => stopChild(child))) }
})
console.log(JSON.stringify(receipt))
