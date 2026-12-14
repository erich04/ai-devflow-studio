// A transport ablation on sealed private traces. No prompts, tool arguments,
// repository paths or test bodies leave the local directory.
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readdir } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { continuePrivateAuthor } from '../../apps/desktop/electron/native-coding-author-continuation.ts'
import { selectionRepair } from '../../apps/desktop/electron/harness/coverage-repair.ts'
import { selectionIndex } from '../../apps/desktop/electron/harness/selection-focus.ts'
import { deliveryHints } from '../../apps/desktop/electron/harness/deliverables.ts'
import { fileSha, readJson } from '../repository-evaluation/study.mjs'
import { contained, safeJson } from '../repository-evaluation/workspace.mjs'

const bytes = (m) => Buffer.byteLength(JSON.stringify(m))
function inputs(d) {
  return {
    objectiveVersion: d.objectiveVersion,
    baselineDigest: d.authorTurn.baselineDigest,
    sourceDigest: d.sourceDigest,
  }
}
function gap(d) {
  const brief = JSON.parse(d.authorTurn.messages[0].content)
  // Reconstruct only the public anchor keys the selector was actually offered.
  const fixtures = brief.fixtures.map((f) => ({
    anchors: f.anchors.map((a) => ({ id: a.key.split(':')[1], selectable: true })),
  }))
  const replay = selectionRepair({ ...inputs(d), criteria: brief.approved }, fixtures, [d])
  if (!replay) throw Error('First turn not recoverable')
  const delivery = new Set(deliveryHints(brief.units).map((u) => u.unit))
  // Apply only the new selection projection to the already redacted input.
  // This measures one user message. It is independent of the continuation
  // comparison below and the two reductions cannot be added.
  const indexed = selectionIndex(
    brief.approved.map((c) => c.text).join('\n'),
    brief.units,
    brief.fixtures,
    brief.baselineContractExcerpts,
  )
  const anchors = (items) => items.flatMap((f) => f.anchors.map((a) => a.key))
  if (
    !isDeepStrictEqual(anchors(indexed.fixtures), anchors(brief.fixtures)) ||
    !isDeepStrictEqual(
      indexed.coverageChecklist.all,
      brief.units.map((u) => u.id),
    )
  )
    throw Error('Lost selection control')
  const focused = { ...brief, ...indexed, deliveryHints: deliveryHints(brief.units) }
  return {
    controls: anchors(indexed.fixtures).length,
    indexBefore: bytes(brief),
    indexAfter: bytes(focused),
    units: brief.units.length,
    pending: replay.pending.length,
    delivery: replay.pending.filter((k) => delivery.has(k)).length,
  }
}
export async function replayPrivateContinuations(study, digest) {
  const file = await safeJson(study, join(study, 'study.json'))
  if (fileSha(file) !== digest) throw Error('Expected the original local study')
  const plan = readJson(file),
    rows = []
  const tasks = plan.schedule.slice(0, 30).filter((r) => r.variant === 'new')
  if (tasks.length !== 10 || plan.provider !== 'loopback') throw Error('Missing whole-project series')
  for (const { scopeId, taskId } of tasks) {
    if (!/^repo-\d{2}$/u.test(taskId)) throw Error('Unrecognized task')
    const dir = join(study, 'observations', taskId + '-new'),
      run = join(dir, 'worker/run')
    const receipt = readJson(await safeJson(study, join(dir, 'receipt.json')))
    const read = async (name) => readJson(await safeJson(study, join(run, name)))
    if (
      receipt.digest !== digest ||
      receipt.scopeId !== scopeId ||
      receipt.result !== fileSha(await safeJson(study, join(run, 'trial.json')))
    )
      throw Error('Unsealed trial')
    const [only, ...other] = await readdir(await contained(study, join(run, 'private-acceptance')))
    if (!only || other.length) throw Error('Expected exactly one author')
    const drafts = (await read(join('private-acceptance', only))).independentVerification.drafts
    const row = { taskId, trial: receipt.result, ...gap(drafts[0]), turns: 0, before: 0, after: 0 }
    for (const name of (await readdir(run)).filter((name) => /^model-\d+\.json$/u.test(name))) {
      const { request: q } = await read(name)
      const tool = q.tools?.[0]?.function?.name
      if (
        q.messages.length !== 4 ||
        q.tools.length !== 1 ||
        !['select_behavior_contract', 'submit_fixture_cases', 'submit_independent_checks'].includes(tool)
      )
        continue
      const d = drafts.find(
        (d) =>
          isDeepStrictEqual(d.authorTurn?.assistant, q.messages[1]) &&
          isDeepStrictEqual(d.authorTurn?.messages, [q.messages[0]]),
      )
      if (!d) throw Error('Missing corresponding turn')
      const messages = continuePrivateAuthor(inputs(d), [q.messages[3]], { drafts: [d] }, tool)
      if (!isDeepStrictEqual(messages.slice(0, 3), q.messages.slice(0, 3)))
        throw Error('Changed correction history')
      row.turns++
      row.before += bytes(q.messages)
      row.after += bytes(messages)
    }
    rows.push(row)
  }
  const totals = Object.fromEntries(
    ['units', 'pending', 'delivery', 'controls', 'indexBefore', 'indexAfter', 'turns', 'before', 'after'].map(
      (key) => [key, rows.reduce((sum, row) => sum + row[key], 0)],
    ),
  )
  return { study: digest, rows, totals }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [study, digest] = process.argv.slice(2)
  console.log(JSON.stringify(await replayPrivateContinuations(study, digest), null, 2))
}
