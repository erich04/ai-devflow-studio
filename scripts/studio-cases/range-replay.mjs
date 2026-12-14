// Post-hoc, on exposed tasks only. Neither the agent nor the suggestions see the reference.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { redactSensitiveValue } from '../../packages/shared/src/redaction.ts'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { suggestReadingRanges } from '../../apps/desktop/electron/harness/reading-ranges.ts'
import { replayPlan, replayWorkspace } from './replay-workspace.mjs'
import { measureRanges, changedIntervals } from './range-metrics.ts'

async function proposals({ session, base, readable, blob }) {
  const seen = new Set(),
    options = []
  for (const r of session.toolReceipts) {
    if (
      !['read_file', 'read_ranges'].includes(r.name) ||
      r.status !== 'completed' ||
      r.error ||
      r.result?.error ||
      r.result?.binary ||
      !r.result?.path
    )
      continue
    const { path, revision, hash, startLine, content } = r.result
    if (seen.has(path) || !/\.[mc]?[jt]sx?$/u.test(path) || /\.(test|spec)\./u.test(path)) continue
    seen.add(path)
    if (r.name !== 'read_file' || !content || revision !== base.digest) continue
    readable(path)
    assert.equal(r.input.path, path)
    assert.equal(base.files.find((item) => item.path === path)?.hash, hash)
    const bytes = await blob(hash)
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n')
    const limit = Math.min(400, Math.max(1, Number(r.input.limit ?? 100)))
    const last = Math.min(lines.length, startLine + limit - 1)
    const page = lines.slice(startLine - 1, last).join('\n')
    assert(startLine === Math.max(1, Number(r.input.startLine ?? 1)) && startLine <= last)
    // A persisted receipt has been redacted by the tool registry. Do not print either side.
    assert(redactSensitiveValue({ content: page }).value.content === content)
    const ranges =
      bytes.length <= 512 * 1024 ? suggestReadingRanges(lines, { startLine, limit }, session.objective) : []
    options.push({ path, lines: lines.length, startLine, last, ranges })
  }
  return options
}

function add(rows) {
  const totals = {}
  for (const row of rows)
    for (const [key, value] of Object.entries(row)) {
      if (typeof value === 'number') totals[key] = (totals[key] ?? 0) + value
    }
  return totals
}

export async function rangeReplay(study, digest, repository) {
  const plan = await replayPlan(study, digest)
  const whole = plan.tasks.filter((task) => task.id.startsWith('repo-')).slice(0, 10)
  const history = plan.tasks
    .filter((task) => task.id.startsWith('devflow-history-') && task.split === 'development')
    .slice(0, 12)
  assert.equal(whole.length, 10)
  assert.equal(history.length, 12)
  const staged = []
  for (const task of [...whole, ...history]) {
    staged.push({ task, options: await proposals(await replayWorkspace(study, digest, plan, task)) })
  }
  const observations = staged.map(({ task, options }) => {
    const results = options.map((option) => {
      const diff = execFileSync(
        'git',
        [
          '--literal-pathspecs',
          'diff',
          '--no-color',
          '--no-ext-diff',
          '--no-textconv',
          '--unified=0',
          task.baseSha,
          task.referenceSha,
          '--',
          option.path,
        ],
        { cwd: repository, encoding: 'utf8' },
      )
      return measureRanges(option, changedIntervals(diff))
    })
    return { id: task.id, ...add(results) }
  })
  return {
    source: digest,
    variant: 'new and v3',
    postHoc: true,
    variantOrder: 'whole, then development history',
    observations,
    whole: add(observations.slice(0, 10)),
    history: add(observations.slice(10)),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [study, digest, repository = process.cwd()] = process.argv.slice(2)
  console.log(JSON.stringify(await rangeReplay(study, digest, repository), null, 2))
}
