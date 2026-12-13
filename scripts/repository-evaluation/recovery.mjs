import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { safeJson } from './workspace.mjs'
import { readJson } from './study.mjs'
import { recovery } from './judge.mjs'

const changed = (path) => ({ name: 'write_file', status: 'completed', effect: 'write', input: { path } })
const check = (planDigest, exitCode) => ({
  name: 'run_test_plan',
  effect: 'command',
  result: {
    planDigest,
    phase: 'command',
    exitCode,
    status: exitCode === 0 ? 'passed' : 'failed',
  },
})
function finished(result) {
  return (
    result?.phase === 'command' &&
    ((result.status === 'passed' && result.exitCode === 0) ||
      (result.status === 'failed' && Number.isInteger(result.exitCode) && result.exitCode > 0))
  )
}

export function nativeReceipts(receipts) {
  const rows = [],
    running = new Map()
  let edits = 0
  for (const r of receipts) {
    if (
      !r ||
      r.status !== 'completed' ||
      r.error ||
      r.result?.error ||
      r.result?.denied ||
      r.result?.executed === false
    )
      continue
    if (r.effect === 'write' && Array.isArray(r.result?.changedPaths) && !r.result.alreadyMerged) {
      for (const path of r.result.changedPaths)
        if (typeof path === 'string') {
          edits++
          rows.push(changed(path))
        }
    }
    const launch = ['run_test_plan', 'run_command'].includes(r.name)
    const result = launch ? r.result : r.name === 'read_command' ? r.result?.receipt : null
    if (!result?.id) continue
    if (launch) running.set(result.id, { edits, name: r.name, digest: result.planDigest })
    else if (r.input?.id !== result.id) continue
    const original = running.get(result.id)
    if (!original || !finished(result)) continue
    running.delete(result.id)
    if (original.edits === edits && original.digest === result.planDigest)
      rows.push({ name: original.name, effect: 'command', result })
  }
  return rows
}

export function v2Receipts(events, changes, tests, id) {
  const seen = new Set(),
    rows = []
  for (const event of events) {
    if (event.kind !== 'test' || event.codingRunId !== id || !event.metadata) continue
    const info = event.metadata
    const change = changes.find(
      (c) => c.id === info.changeSetId && c.codingRunId === id && c.changeSetDigest === info.changeSetDigest,
    )
    const test = tests.find((t) => t.id === info.evidenceId && t.status === info.status)
    if (
      !change ||
      !test?.command ||
      test.reusedFrom ||
      !finished({ ...test, phase: 'command' }) ||
      seen.has(test.id)
    )
      continue
    seen.add(test.id)
    for (const operation of change.changes) rows.push(changed(operation.path))
    rows.push(check(test.command, test.exitCode))
  }
  return rows
}

// Limit the comparison to literal commands with one program. Compound shell
// status can mask an earlier failure. Concurrent edits give no causal order.
const literal =
  /^(?:(?:corepack )?(?:pnpm|npm|yarn)(?: exec| run)? |npx )?(?:vitest|test|typecheck|node --test)(?: [a-zA-Z0-9_.@/-]+)*$/u
export function opencodeReceipts(parts) {
  const rows = []
  const relevant = parts.filter(
    (p) =>
      ['edit', 'write', 'bash'].includes(p.tool) &&
      p.status === 'completed' &&
      Number.isSafeInteger(p.start) &&
      Number.isSafeInteger(p.end) &&
      p.start <= p.end,
  )
  for (const p of relevant.sort((a, b) => a.start - b.start)) {
    if (relevant.some((s) => s !== p && s.start < p.end && s.end > p.start)) continue
    if (p.tool === 'bash') {
      if (Number.isInteger(p.exit) && p.exit >= 0 && typeof p.command === 'string' && literal.test(p.command))
        rows.push(check(p.command, p.exit))
    } else if (typeof p.path === 'string') rows.push(changed(p.path))
  }
  return rows
}

async function localDatabase(root, path, read) {
  if (!existsSync(path)) return null
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(await safeJson(root, path), { readOnly: true, allowExtension: false })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;')
    return read(db)
  } finally {
    db.close()
  }
}

export async function externalRecovery(root, trial) {
  if (trial.engine === 'opencode') {
    const path = join(root, 'opencode-profile/data/opencode/opencode.db')
    return localDatabase(root, path, (db) => {
      const rows = db
        .prepare(
          "SELECT json_extract(data,'$.tool') tool,json_extract(data,'$.state.status') status, " +
            "json_extract(data,'$.state.input.command') command,json_extract(data,'$.state.metadata.exit') exit, " +
            "json_extract(data,'$.state.input.filePath') path,json_extract(data,'$.state.time.start') start, " +
            "json_extract(data,'$.state.time.end') end FROM part WHERE json_extract(data,'$.type')='tool' ORDER BY time_created LIMIT 512",
        )
        .all()
      return rows.length ? recovery(opencodeReceipts(rows)) : null
    })
  }
  if (trial.engine !== 'native-v2' || !trial.codingRun?.id) return null
  const id = trial.codingRun.id
  const events = readJson(await safeJson(root, join(root, 'events.json')))
  const evidence = readJson(await safeJson(root, join(root, 'test-evidence.json')))
  return localDatabase(root, join(root, 'devflow.sqlite'), (db) => {
    const changes = db
      .prepare('SELECT json FROM coding_change_sets WHERE coding_run_id = ? ORDER BY created_at LIMIT 32')
      .all(id)
      .map((item) => JSON.parse(item.json))
    const normalized = v2Receipts(events, changes, evidence, id)
    return normalized.length ? recovery(normalized) : null
  })
}
