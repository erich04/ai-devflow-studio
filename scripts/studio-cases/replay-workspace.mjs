import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { codingRelativePath } from '../../apps/desktop/electron/coding-candidate-workspace.ts'
import { excludedCodingInput, privateCodingInput } from '../../apps/desktop/electron/harness/input-policy.ts'
import { fileSha, readJson, sha } from '../repository-evaluation/study.mjs'
import { contained, safeJson } from '../repository-evaluation/workspace.mjs'

export async function replayPlan(study, digest) {
  const planPath = await safeJson(study, join(study, 'study.json'))
  assert.equal(fileSha(planPath), digest)
  const plan = readJson(planPath)
  assert.equal(plan.provider, 'loopback')
  return plan
}

// Read only recorded inputs and validate blob identities before extracting suggestions.
export async function replayWorkspace(study, digest, plan, task) {
  assert.match(task.id, /^(repo|devflow-history)-\d{2}$/u)
  const variant = task.id.startsWith('repo-') ? 'new' : 'v3'
  const entry = plan.schedule.find((item) => item.taskId === task.id && item.variant === variant)
  const dir = await contained(study, join(study, 'observations', task.id + '-' + variant))
  const receipt = readJson(await safeJson(dir, join(dir, 'receipt.json')))
  const run = await contained(dir, join(dir, 'worker/run'))
  assert(entry && receipt.digest === digest && receipt.scopeId === entry.scopeId)
  assert.equal(receipt.result, fileSha(await safeJson(run, join(run, 'trial.json'))))
  const session = readJson(await safeJson(run, join(run, 'session.json')))
  for (const ref of [task.baseSha, task.referenceSha]) assert.match(ref, /^[a-f0-9]{40}$/u)
  const workspace = await contained(run, session.binding.workspaceRoot)
  const { base } = readJson(await safeJson(workspace, join(workspace, 'identity.json')))
  assert.equal(base.digest, session.binding.input.digest)
  const readable = (path) => {
    codingRelativePath(path)
    if (privateCodingInput(path) || excludedCodingInput(path, base.excludedPaths)) throw Error('Excluded input')
  }
  const data = new Map()
  async function blob(hash) {
    if (data.has(hash)) return data.get(hash)
    assert.match(hash, /^[0-9a-f]{64}$/u)
    const raw = await readFile(await safeJson(workspace, join(workspace, 'blobs', hash)))
    assert.equal(sha(raw), hash)
    data.set(hash, raw)
    return raw
  }
  return { session, base, readable, blob, run }
}
