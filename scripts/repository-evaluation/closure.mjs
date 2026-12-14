import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { contained, deliveryPath, safeJson, treeDigest } from './workspace.mjs'
import { fileSha, readJson, sha } from './study.mjs'

// The operator and grader names have historically differed between protocols.
// Check every listed script and require the entire scoring path in both.
export const scoring = [
  'closure',
  'audit',
  'workspace',
  'study',
  'judge',
  'recovery',
  'grade',
  'suite',
  'candidate',
  'witness',
  'report',
  'comparison',
  'evidence',
  'diagnostics',
  'fixture-ports',
  'mac-host',
  'reproduce',
  'replay',
]
export function verifyRunner(plan) {
  const scripts = new Map()
  for (const [key, digest] of Object.entries(plan.runner ?? {})) {
    const name = key.replace(/\.mjs$/u, '')
    if (
      !/^[a-z0-9-]+$/u.test(name) ||
      scripts.has(name) ||
      digest !== fileSha(new URL('./' + name + '.mjs', import.meta.url))
    )
      throw Error('Frozen scoring source changed')
    scripts.set(name, digest)
  }
  if (plan.closure !== 1 || scoring.some((name) => !scripts.has(name))) throw Error('Incomplete scoring protocol')
}

// Cover the same tree boundary as compareTrees plus file modes. Do not
// include dependency caches, git objects, the SQLite SHM index or raw paths.
export async function stateDigest(run, trial) {
  const tree = async (path) => (path && existsSync(path) ? treeDigest(await contained(run, path)) : null)
  const records = {}
  const delivery = await deliveryPath(run, trial)
  for (const name of [
    'operator-actions.json',
    'events.json',
    'session.json',
    'test-evidence.json',
    'model-1.json',
    'devflow.sqlite',
    'opencode-profile/data/opencode/opencode.db',
  ]) {
    for (const suffix of name.endsWith('.json') ? [''] : ['', '-wal']) {
      const file = join(run, name + suffix)
      if (!existsSync(file)) continue
      const hash = fileSha(await safeJson(run, file))
      if (!suffix || hash !== sha('')) records[name + suffix] = hash
    }
  }
  const binding = records['session.json'] && readJson(join(run, 'session.json')).binding
  return sha(
    JSON.stringify({
      delivery: await tree(delivery),
      candidate: await tree(trial.candidateWorkspace),
      commands: await tree(join(binding?.workspaceRoot ?? run, 'commands')),
      authors: await tree(join(run, 'private-acceptance')),
      records,
    }),
  )
}
export async function assertClosed(folder, receipt) {
  const run = await contained(folder, join(folder, 'worker/run'))
  const file = await safeJson(run, join(run, 'trial.json'))
  if (
    !receipt.stateDigest ||
    fileSha(file) !== receipt.result ||
    (await stateDigest(run, readJson(file))) !== receipt.stateDigest
  )
    throw Error('Trial artifacts changed after closure')
}
