// Aggregate a complete set of newline-delimited receipts. Incomplete and
// duplicate panels fail validation before any result file is written.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { panel, type Trial } from './score.ts'

const [out, ...files] = process.argv.slice(2)
if (!out || !files.length) throw Error('Use report.mts OUT_DIR RECEIPTS.jsonl [MORE.jsonl]')
const rows = files
  .flatMap((file) =>
    readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((s) => JSON.parse(s) as Trial),
  )
  .sort((a, b) => a.index - b.index)
const summary = panel(rows)
// Keep only receipt fields needed for independently reproducing the table.
// Omit arbitrary diagnostics, messages, tool inputs, environment and workspace.
const evidence = rows.map(
  ({
    index,
    arm,
    scenario,
    category,
    split,
    fingerprint,
    image,
    baseline,
    controls,
    baselineFailures,
    provider,
    model,
    ok,
    calls,
    reported,
    priced,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    estimatedUsd,
    assessments,
    firstCandidateMs,
    elapsedMs,
    toolStats,
    folds,
    approvals,
    trace,
    stage,
    pause,
    blocked,
    policy,
  }) => ({
    index,
    arm,
    scenario,
    category,
    split,
    fingerprint,
    image,
    baseline,
    controls,
    baselineFailures,
    provider,
    model,
    ok,
    calls,
    reported,
    priced,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    estimatedUsd,
    assessments: assessments.map(({ hash, passed, failed, calls, changed }) => ({
      hash,
      passed,
      failed,
      calls,
      changed,
    })),
    firstCandidateMs,
    elapsedMs,
    toolStats,
    folds,
    approvals,
    trace,
    stage,
    pause,
    blocked,
    ...(policy && { policy }),
  }),
)
mkdirSync(out, { recursive: true })
writeFileSync(join(out, 'trials.jsonl'), evidence.map((r) => JSON.stringify(r)).join('\n') + '\n', { flag: 'wx' })
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' })
