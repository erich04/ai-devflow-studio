// Re-run navigation against pre-edit traces offline. Compute the lists before
// looking up the names of changed files. Never load the reference patch.
import assert from 'node:assert/strict'
import { measureNavigation } from './navigation-metrics.ts'
import { execFileSync } from 'node:child_process'
import { matchesGlob, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nearbyLines } from '../../apps/desktop/electron/harness/nearby-lines.ts'
import { publicEntryPoints } from '../../apps/desktop/electron/harness/entry-points.ts'
import { replayPlan, replayWorkspace } from './replay-workspace.mjs'

async function replay({ session, base, readable, blob }) {
  const hints = await publicEntryPoints(
    { files: base.files, blob },
    readable,
    session.binding.context.project.testCommand,
    session.objective,
    new AbortController().signal,
  )
  const links = hints?.links ?? []
  const searches = [],
    reads = []
  let literal = 0
  for (const r of session.toolReceipts) {
    if (r.status !== 'completed' || r.error || r.result?.error) continue
    if (['read_file', 'read_ranges'].includes(r.name)) reads.push(r.result?.path)
    if (r.name !== 'search_text' || r.input.offset || r.input.regex) continue
    assert.equal(r.result.revision, base.digest)
    literal++
    if (r.result.totalMatches > 0) continue
    const index = nearbyLines(r.input.query)
    let scanned = 0
    for (const file of base.files) {
      try {
        readable(file.path)
      } catch {
        continue
      }
      if (r.input.glob && !matchesGlob(file.path, r.input.glob)) continue
      const raw = await blob(file.hash)
      if (raw.includes(0)) continue
      scanned++
      index?.visit(file.path, raw.toString('utf8').split('\n'))
    }
    assert.equal(scanned, r.result.scannedTextFiles)
    searches.push(index?.result()?.candidates.map((c) => c.path) ?? [])
  }
  return { searches, literal, reads, links }
}

const totals = (rows) =>
  Object.fromEntries(
    Object.keys(rows[0])
      .filter((k) => k !== 'id')
      .map((k) => [k, rows.reduce((sum, row) => sum + row[k], 0)]),
  )
export async function navigationReplay(study, digest, repository) {
  const plan = await replayPlan(study, digest)
  // Pre-edit cohort available when the search intervention was designed.
  const observations = []
  const tasks = plan.tasks.slice(0, 22)
  assert.equal(tasks.length, 22)
  for (const task of tasks) {
    const candidates = await replay(await replayWorkspace(study, digest, plan, task))
    const names = execFileSync(
      'git',
      ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', task.baseSha, task.referenceSha, '--'],
      { cwd: repository, encoding: 'utf8' },
    ).split('\0')
    observations.push({ id: task.id, ...measureNavigation(candidates, names) })
  }
  return {
    source: digest,
    variant: 'new and v3',
    firstPageLiteralOnly: true,
    postHoc: true,
    observations,
    whole: totals(observations.slice(0, 10)),
    history: totals(observations.slice(10)),
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [study, digest, repository = process.cwd()] = process.argv.slice(2)
  console.log(JSON.stringify(await navigationReplay(study, digest, repository), null, 2))
}
