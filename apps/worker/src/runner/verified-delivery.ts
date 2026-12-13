import { constants } from 'node:fs'
import { link, lstat, mkdir, open, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  type DeliveryHistory, type DeliveryReference, deliveryReceipt,
  canonicalExecutionJson, isApplicationExit, sameCliOutcome, digestExecutionJson, executionDigest, executionIdentifier, executionRecord, sha256Text, type ExecutionJob,
} from '@ai-devflow/shared'
import { recallDelivery, reviewedKnowledge } from './delivery-memory'
import { compileChecks, impactPlan, mismatchDimension, type DeliveryCase, type ServiceProbe } from './service-checks'
import { lineCoverage, type LineTrace, type Observation } from './service-probe'

export type FileSet = Record<string, string>
export type Binding = Pick<ExecutionJob, 'id' | 'orgId' | 'projectId' | 'leaseEpoch' | 'inputDigest'>
export type RunExample = (files: FileSet, entry: string, argv: string[], probe?: ServiceProbe) => Promise<Observation>
export type DeliveryAttempt = Awaited<ReturnType<typeof prepareDelivery>>
export class DeliveryError extends Error {
  constructor(readonly code: 'TURN_LIMIT' | 'NO_PROGRESS' | 'MODEL_ID_MISMATCH' | 'MODEL_CIRCUIT_OPEN' | 'MODEL_RESPONSE_TIMEOUT' | 'MODEL_REQUEST_FAILED' | 'MODEL_NOT_SENT' | 'CONTEXT_LIMIT' | 'PLAN_UNAVAILABLE' | 'BASELINE_MISMATCH' | 'VERIFICATION_FAILED' | 'VERIFIER_ERROR',
    message: string, readonly evidence?: Record<string, unknown>) { super(message) }
}

function boundedString(value: unknown, max: number) {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > max ||
      Buffer.from(value).toString() !== value) throw new Error('Invalid delivery text')
  return value
}

function fileSet(raw: unknown) {
  const rows = Object.entries(executionRecord(raw))
  if (!rows.length || rows.length > 32) throw new Error('Invalid delivery file count')
  const names = rows.map(([name]) => name.toLowerCase())
  if (new Set(names).size !== rows.length || names.some(name => names.some(other => other.startsWith(name + '/'))))
    throw new Error('Conflicting delivery paths')
  let bytes = 0
  return Object.fromEntries(rows.map(([name, text]) => {
    if (name.length > 180 || !name.split('/').every(part => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(part) && !part.endsWith('.')))
      throw new Error('Invalid delivery path')
    const content = boundedString(text, 128 * 1024)
    bytes += Buffer.byteLength(content)
    if (bytes > 512 * 1024) throw new Error('Delivery files exceed allowance')
    return [name, content]
  }))
}

/** Compile reviewed input/output examples into uniquely identified, host-judged checks.
 * No executable test, arbitrary command, worktree path or shell expression comes from a job.
 */
export function compileDeliveryPlan(value: unknown) {
  const plan = executionRecord(value)
  if (Object.keys(plan).some(key => !(key === 'knowledge' && plan.version === 2) &&
      !['version','orgId','projectId','files','entry','criteria'].includes(key)))
    throw new Error('Unexpected delivery plan field')
  if (plan.version !== 1 && plan.version !== 2) throw new Error('Invalid delivery plan')
  const target = deliveryTarget(plan)
  const { requirements, statements, cases } = compileChecks(plan.version, plan.criteria, Object.keys(target.files))
  return { version:plan.version, ...target, requirements, statements, cases }
}

export function deliveryTarget(plan:Record<string,unknown>) {
  const files = fileSet(plan.files)
  const entry = boundedString(plan.entry, 180)
  if (!Object.hasOwn(files, entry) || !entry.endsWith('.py')) throw new Error('Invalid delivery plan')
  return { orgId: executionIdentifier(plan.orgId, 'orgId'), projectId:executionIdentifier(plan.projectId,'projectId'),
    files, entry, knowledge:reviewedKnowledge(plan.knowledge) }
}

// The operator owns this private directory. Jobs can select only a content digest,
// never a local path. Publish atomically and never overwrite an earlier attempt.
async function collectionDirectory(root: string, collection: 'plans' | 'artifacts', create = false) {
  const directory = path.join(root, collection)
  if (create) await mkdir(directory, { recursive:true, mode:0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid delivery collection')
  return directory
}

async function readObject(root: string, collection: 'plans' | 'artifacts', digest: string) {
  const directory = await collectionDirectory(root, collection)
  const file = await open(path.join(directory, executionDigest(digest) + '.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 1_048_576) throw new Error('Invalid delivery object')
    const data: unknown = JSON.parse(await file.readFile('utf8'))
    if (await digestExecutionJson(data) !== digest) throw new Error('Delivery digest mismatch')
    return executionRecord(data)
  } finally { await file.close() }
}
async function publish(root: string, collection: 'plans' | 'artifacts', data: unknown) {
  const bytes = canonicalExecutionJson(data)
  if (collection === 'plans') compileDeliveryPlan(JSON.parse(bytes))
  const digest = await sha256Text(bytes)
  const directory = await collectionDirectory(root, collection, true)
  const temp = path.join(directory, randomUUID() + '.tmp')
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 })
    try { await link(temp, path.join(directory, digest + '.json')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      await readObject(root, collection, digest)
    }
  } finally { await rm(temp, { force: true }) }
  return digest
}

export async function publishDeliveryPlan(root: string, value: unknown) {
  return publish(root, 'plans', value)
}
export async function readDeliveryArtifact(root: string, digest: string) {
  const data = await readObject(root, 'artifacts', digest)
  return { ...data, id: executionIdentifier(data.id, 'job'), orgId: executionIdentifier(data.orgId, 'org'),
    projectId: executionIdentifier(data.projectId, 'project'), deliveryDigest: executionDigest(data.deliveryDigest),
    inputDigest: executionDigest(data.inputDigest), leaseEpoch: data.leaseEpoch, cases: data.cases, ...(data.coverage !== undefined && {coverage:data.coverage}), files: fileSet(data.files) }
}

/** A catalog blob can outlive a rejected lease. Require the server's committed reference as well. */
export async function readAcceptedDelivery(root:string, scope:Pick<Binding,'orgId'|'projectId'>, ref:DeliveryReference) {
  const artifact = await readDeliveryArtifact(root,ref.artifactDigest)
  if (artifact.orgId !== scope.orgId || artifact.projectId !== scope.projectId || artifact.id !== ref.id ||
      artifact.leaseEpoch !== ref.leaseEpoch || artifact.deliveryDigest !== ref.deliveryDigest ||
      artifact.inputDigest !== ref.inputDigest) throw new Error('Unbound delivery')
  const raw = await readObject(root,'plans',ref.deliveryDigest)
  const plan = compileDeliveryPlan(raw)
  const { cases } = deliveryReceipt({...artifact,status:'passed',artifactDigest:ref.artifactDigest},ref.deliveryDigest,ref.leaseEpoch)
  if (plan.orgId !== scope.orgId || plan.projectId !== scope.projectId || cases.length !== plan.cases.length ||
      !plan.cases.every(row=>cases.some(c=>row.id===c.id && row.criterionId===c.criterionId && row.kind===c.kind && row.probe?.layer===c.layer)) ||
      await digestExecutionJson(cases) !== ref.casesDigest ||
      canonicalExecutionJson(Object.keys(artifact.files).sort()) !== canonicalExecutionJson(Object.keys(plan.files).sort()) ||
      canonicalExecutionJson(artifact.files) === canonicalExecutionJson(plan.files)) throw new Error('Invalid delivery evidence')
  return { raw,plan,artifact }
}

export async function prepareDelivery(root: string, job: Binding, deliveryDigest: string, run: RunExample) {
  const plan = compileDeliveryPlan(await readObject(root, 'plans', deliveryDigest))
  if (plan.orgId !== job.orgId || plan.projectId !== job.projectId) throw new Error('Delivery scope mismatch')
  const { id, orgId, projectId, leaseEpoch, inputDigest } = job
  const binding = { id, orgId, projectId, leaseEpoch, inputDigest, deliveryDigest }
  async function observe(files: FileSet, row: DeliveryCase, traces?: LineTrace[]) {
    const result = await run(files, plan.entry, row.argv, row.probe)
    if (result.lines) traces?.push(...result.lines)
    if (result.timedOut || result.truncated || result.invalidUtf8 || !isApplicationExit(result.exitCode))
      throw new DeliveryError('VERIFIER_ERROR', 'No complete observation')
    if (row.probe && result.exitCode === 0 && !result.stderr) {
      try { return canonicalExecutionJson(JSON.parse(result.stdout)) }
      catch { throw new DeliveryError('VERIFIER_ERROR', 'Invalid service observation') }
    }
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode }
  }
  for (const row of plan.cases) {
    const actual = await observe(plan.files, row)
    if (!sameCliOutcome(actual, row.before))
      throw new DeliveryError('BASELINE_MISMATCH', 'Cannot reproduce baseline', { caseId: row.id })
  }
  const steps = [...new Set(plan.cases.map(row => row.criterionId))].map(criterionId => ({
    criterionId, files:[...new Set(plan.cases.filter(row => row.criterionId === criterionId).flatMap(row => row.paths))],
  }))
  const failed = new Set<string>()
  return {
    files: { ...plan.files }, steps,
    recall:(query:string,load?:()=>Promise<DeliveryHistory>)=>recallDelivery(plan,query,ref=>readAcceptedDelivery(root,job,ref),load),
    brief: [...plan.requirements, 'Deliver only these files: ' + Object.keys(plan.files).join(', ')].join('\n'),
    async check(candidate: FileSet, mode:'focus-first'|'complete'='focus-first') {
      const files = fileSet(candidate)
      if (canonicalExecutionJson(Object.keys(files).sort()) !== canonicalExecutionJson(Object.keys(plan.files).sort()))
        throw new DeliveryError('VERIFICATION_FAILED', 'Unexpected delivery paths')
      const changedFiles = Object.keys(files).filter(name => files[name] !== plan.files[name]).sort()
      const { focus, remaining, unmapped } = impactPlan(plan.cases, Object.keys(files), changedFiles, failed)
      const traces: LineTrace[] = []
      async function test(row: DeliveryCase) {
        const actual = await observe(files, row, traces)
        const passed = sameCliOutcome(actual, row.after)
        if (passed) failed.delete(row.id)
        else failed.add(row.id)
        const dimension = passed ? undefined : mismatchDimension(row,actual)
        // A missing rendering (including a timeout) supplies no comparison
        // with the private oracle. It cannot count as a detected mutation.
        const reason = dimension === 'page_contract' ? 'no_observation'
          : dimension === 'service_execution' || (dimension === 'exit_code' && typeof actual !== 'string' && actual.exitCode !== 0)
            ? 'application_exit' : 'unexpected_result'
        return { id:row.id, criterionId:row.criterionId, kind:row.kind, passed,
          ...(row.probe && { layer:row.probe.layer }),
          ...(dimension && { dimension, reason, inspect:row.paths }) }
      }
      const cases = []
      for (const row of focus) cases.push(await test(row))
      // Offline test-quality checks need all signals even when a focused check failed.
      const skipped = failed.size && mode !== 'complete' ? remaining.map(row => row.id) : []
      if (!skipped.length) for (const row of remaining) cases.push(await test(row))
      const coverage = { lines:lineCoverage(traces), total:plan.cases.length, executed:cases.length, focused:focus.map(row => row.id),
        skipped, unmapped, criteria:new Set(plan.cases.map(row => row.criterionId)).size }
      const receipt = { deliveryDigest, leaseEpoch, cases, changedFiles, coverage }
      if (!changedFiles.length || failed.size || skipped.length) return { ...receipt, status: 'failed' as const }
      const artifactDigest = await publish(root, 'artifacts', { ...binding, files, cases, coverage })
      return { ...receipt, status: 'passed' as const, artifactDigest }
    },
  }
}

/** Operator-reviewed incident, never a model-generated patch or an arbitrary worktree. */
export async function buildIncidentPlan(root:string, scope:Pick<Binding,'orgId'|'projectId'>, ref:DeliveryReference, input:unknown) {
  const incident = executionRecord(input)
  if (Object.keys(incident).length !== 2 || !incident.source || !incident.criterion) throw new Error('Expected source and criterion')
  const { raw,plan,artifact } = await readAcceptedDelivery(root,scope,ref)
  if (plan.version !== 2 || !Array.isArray(raw.criteria)) throw new Error('Incident requires a service delivery')
  const criteria = raw.criteria.map(value => {
    const prior = executionRecord(value)
    if (!Array.isArray(prior.examples)) throw new Error('Expected service examples')
    return { ...prior, examples:prior.examples.map(sample=>{
      const row = executionRecord(sample)
      return { ...row, before:row.after }
    }) }
  })
  const next = { ...raw, files:artifact.files,criteria:[...criteria,incident.criterion],
    knowledge:{lessons:plan.knowledge.lessons,sources:[...plan.knowledge.sources,incident.source]} }
  compileDeliveryPlan(next)
  return next
}
