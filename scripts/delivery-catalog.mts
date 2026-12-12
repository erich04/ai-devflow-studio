import { readPlan } from './read-plan.ts'
import path from 'node:path'
import { executionIdentifier, executionRecord, parseExecutionJobRecord } from '../packages/shared/src/execution-job.ts'
import { verifiedReference } from '../packages/shared/src/delivery-evidence.ts'
import { buildIncidentPlan, compileDeliveryPlan, publishDeliveryPlan, readDeliveryArtifact } from '../apps/worker/src/runner/verified-delivery.ts'

async function loadIncident(root:string,id:string,incidentFile:string) {
  const origin = new URL(process.env.DEVFLOW_API_BASE_URL ?? '')
  const token = process.env.DEVFLOW_WORKER_TOKEN
  if (!token || origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password ||
      (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(origin.hostname))))
    throw new Error('Use a trusted API and a read-scoped worker credential')
  async function get(suffix:string) {
    const url = origin.origin + '/api/worker/jobs/' + encodeURIComponent(executionIdentifier(id,'job')) + suffix
    const r = await fetch(url,{ redirect:'error',signal:AbortSignal.timeout(10000),headers:{authorization:'Bearer '+token} })
    if (!r.ok) throw new Error('Unable to read delivery (' + r.status + ')')
    return executionRecord(await r.json())
  }
  const job = await parseExecutionJobRecord((await get('')).job)
  const ref = await verifiedReference(job)
  if (job.id !== id || !ref) throw new Error('Delivery is not verified')
  const {events} = await get('/events')
  if (!Array.isArray(events) || events.map(row=>executionRecord(row).eventType)
    .filter(type=>type==='lesson_quarantined'||type==='lesson_restored').at(-1)==='lesson_quarantined')
    throw new Error('Cannot promote a quarantined lesson')
  return buildIncidentPlan(root,job,ref,await readPlan(incidentFile))
}

const [, , action, root, value, ...rest] = process.argv
if (!root || !path.isAbsolute(root) || !value || !['publish','inspect','incident'].includes(action ?? '') ||
    rest.length !== (action==='incident' ? 1 : 0))
  throw new Error('Expected publish <root> <plan.json>, incident <root> <jobId> <incident.json> or inspect <root> <artifact sha256>')
if (action !== 'inspect') {
  const plan = action === 'incident' ? await loadIncident(root,value,rest[0]!) : await readPlan(value,1024 * 1024)
  const compiled = compileDeliveryPlan(plan)
  const deliveryDigest = await publishDeliveryPlan(root,plan)
  console.log(JSON.stringify({ deliveryDigest, orgId:compiled.orgId, projectId:compiled.projectId,
    ...(action==='incident' && { parentJobId:value }),
    cases:compiled.cases.map(({ id, criterionId, kind, probe, paths }) => ({ id, criterionId, kind, layer:probe?.layer ?? 'cli', paths })) },null,2))
} else {
  // Explicit operator action. Never apply generated code to a checkout or publish to a remote.
  console.log(JSON.stringify(await readDeliveryArtifact(root,value),null,2))
}
