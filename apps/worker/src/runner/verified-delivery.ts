import { constants } from 'node:fs'
import { link, mkdir, open, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  canonicalExecutionJson, digestExecutionJson, executionDigest, executionIdentifier, executionRecord, type ExecutionJob,
} from '@ai-devflow/shared'
import type { SandboxExecResult } from '../sandbox/sandbox-provider'

export type FileSet = Record<string, string>
type Binding = Pick<ExecutionJob, 'id' | 'orgId' | 'projectId' | 'leaseEpoch' | 'inputDigest'>
type RunExample = (files: FileSet, entry: string, argv: string[]) => Promise<SandboxExecResult>
export type DeliveryAttempt = Awaited<ReturnType<typeof prepareDelivery>>
export class DeliveryError extends Error {
  constructor(readonly code: 'PLAN_UNAVAILABLE' | 'BASELINE_MISMATCH' | 'VERIFICATION_FAILED' | 'VERIFIER_ERROR',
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
  let bytes = 0
  return Object.fromEntries(rows.map(([name, text]) => {
    if (name.length > 180 || !name.split('/').every(part => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(part)))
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
  const files = fileSet(plan.files)
  const entry = boundedString(plan.entry, 180)
  if (plan.version !== 1 || !Object.hasOwn(files, entry) || !entry.endsWith('.py') ||
      !Array.isArray(plan.criteria) || !plan.criteria.length || plan.criteria.length > 12)
    throw new Error('Invalid delivery plan')
  const ids = new Set<string>()
  const inputs = new Set<string>()
  const requirements: string[] = []
  const cases = plan.criteria.flatMap(raw => {
    const criterion = executionRecord(raw)
    const id = executionIdentifier(criterion.id, 'criterion')
    const requirement = boundedString(criterion.requirement, 2048).trim()
    if (!requirement || id.length > 60 || ids.has(id) || !Array.isArray(criterion.examples) || !criterion.examples.length)
      throw new Error('Invalid acceptance criterion')
    ids.add(id)
    requirements.push(id + ': ' + requirement)
    return criterion.examples.map((item, index) => {
      const data = executionRecord(item)
      if (!Array.isArray(data.argv) || data.argv.length > 16) throw new Error('Invalid example arguments')
      const argv = data.argv.map(arg => boundedString(arg, 2048))
      const key = JSON.stringify(argv)
      if (inputs.has(key) || inputs.size >= 24) throw new Error('Duplicate or excessive examples')
      inputs.add(key)
      const before = boundedString(data.before, 8192)
      const after = boundedString(data.after, 8192)
      return { id: id + '.' + (index + 1), criterionId: id, argv, before, after,
        kind: before === after ? 'regression' as const : 'change' as const }
    })
  })
  if (!cases.some(row => row.kind === 'change')) throw new Error('A baseline failure is required')
  return { orgId: executionIdentifier(plan.orgId, 'orgId'), projectId: executionIdentifier(plan.projectId, 'projectId'),
    files, entry, requirements, cases }
}

// The operator owns this private directory. Jobs can select only a content digest,
// never a local path. Publish atomically and never overwrite an earlier attempt.
async function readObject(root: string, collection: 'plans' | 'artifacts', digest: string) {
  const file = await open(path.join(root, collection, executionDigest(digest) + '.json'),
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
  const digest = await digestExecutionJson(data)
  const directory = path.join(root, collection)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temp = path.join(directory, randomUUID() + '.tmp')
  try {
    await writeFile(temp, canonicalExecutionJson(data), { flag: 'wx', mode: 0o600 })
    try { await link(temp, path.join(directory, digest + '.json')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      await readObject(root, collection, digest)
    }
  } finally { await rm(temp, { force: true }) }
  return digest
}

export async function publishDeliveryPlan(root: string, value: unknown) {
  compileDeliveryPlan(value)
  return publish(root, 'plans', value)
}
export async function readDeliveryArtifact(root: string, digest: string) {
  const data = await readObject(root, 'artifacts', digest)
  return { ...data, id: executionIdentifier(data.id, 'job'), orgId: executionIdentifier(data.orgId, 'org'),
    projectId: executionIdentifier(data.projectId, 'project'), deliveryDigest: executionDigest(data.deliveryDigest),
    inputDigest: executionDigest(data.inputDigest), leaseEpoch: data.leaseEpoch, cases: data.cases, files: fileSet(data.files) }
}

export async function prepareDelivery(root: string, job: Binding, deliveryDigest: string, run: RunExample) {
  const plan = compileDeliveryPlan(await readObject(root, 'plans', deliveryDigest))
  if (plan.orgId !== job.orgId || plan.projectId !== job.projectId) throw new Error('Delivery scope mismatch')
  const { id, orgId, projectId, leaseEpoch, inputDigest } = job
  const binding = { id, orgId, projectId, leaseEpoch, inputDigest, deliveryDigest }
  async function observe(files: FileSet, argv: string[]) {
    const result = await run(files, plan.entry, argv)
    if (result.timedOut || result.truncated || result.exitCode === null)
      throw new DeliveryError('VERIFIER_ERROR', 'No complete observation')
    return result
  }
  for (const row of plan.cases) {
    const actual = await observe(plan.files, row.argv)
    if (actual.exitCode !== 0 || actual.stdout !== row.before)
      throw new DeliveryError('BASELINE_MISMATCH', 'Cannot reproduce baseline', { caseId: row.id })
  }
  return {
    files: { ...plan.files },
    brief: [...plan.requirements, 'Deliver only these files: ' + Object.keys(plan.files).join(', ')].join('\n'),
    async check(candidate: FileSet) {
      const files = fileSet(candidate)
      if (canonicalExecutionJson(Object.keys(files).sort()) !== canonicalExecutionJson(Object.keys(plan.files).sort()))
        throw new DeliveryError('VERIFICATION_FAILED', 'Unexpected delivery paths')
      const cases = []
      const changedFiles = Object.keys(files).filter(name => files[name] !== plan.files[name]).sort()
      for (const row of plan.cases) {
        const actual = await observe(files, row.argv)
        cases.push({ id: row.id, criterionId: row.criterionId, kind: row.kind,
          passed: actual.exitCode === 0 && actual.stdout === row.after })
      }
      const receipt = { deliveryDigest, leaseEpoch, cases, changedFiles }
      if (!changedFiles.length || cases.some(row => !row.passed)) return { ...receipt, status: 'failed' as const }
      const artifactDigest = await publish(root, 'artifacts', { ...binding, files, cases })
      return { ...receipt, status: 'passed' as const, artifactDigest }
    },
  }
}
