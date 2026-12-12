import { writeFile } from 'node:fs/promises'
import type { AblationReport, Ratio } from './memory-ablation'
import type { SourceConflictReport } from './source-conflict-eval'

type Report = AblationReport | SourceConflictReport

export function serializeEvalReportJson(report: Report) {
  return JSON.stringify(report, (_, value: unknown) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Non-finite evaluation metric')
    return value
  }, 2) + '\n'
}

const number = (n: number) => String(Number(n.toFixed(6)))
function usd(n: number | null) {
  if (n === null) return 'unknown'
  return `${n < 0 ? '-' : ''}$${Number(Math.abs(n).toPrecision(12))}`
}
function rate(r: Ratio, numerator = String(r.numerator)) {
  return `${numerator}/${r.denominator} (${r.value === null ? 'undefined' : (r.value * 100).toFixed(1) + '%'})`
}

// Keep exact terms visible even when the sum of ranks/recalls is a repeating decimal.
function sumTerms(terms: string[]) {
  if (!terms.length) return '0'
  const counts = new Map<string, number>()
  for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1)
  return '(' + [...counts].map(([term, n]) => n === 1 ? term : `${n}×${term}`).join(' + ') + ')'
}

function header(title: string, r: Report, count: string) {
  return [`# ${title}`, '', `Suite: ${r.suiteId} · Mode: ${r.mode} · ${count}`,
    `Manifest SHA-256: \`${r.manifestSha256}\``, '']
}

function table(columns: string[], rows: (string | number)[][]) {
  const line = (cells: (string | number)[]) => '| ' + cells.join(' | ') + ' |'
  return [line(columns), line(columns.map(() => '---')), ...rows.map(line), '']
}

export function formatMemoryAblationMarkdown(r: AblationReport) {
  const { memory_off: off, memory_on: on } = r.arms
  const p = r.paired
  const m = r.retrieval
  const recalls = r.rows.map(row => row.evidence.recallAt5).filter(v => v.denominator > 0)
  const recallSum = sumTerms(recalls.map(v => `${v.numerator}/${v.denominator}`))
  const rankSum = sumTerms(r.rows.map(({ evidence: e }) => e.firstHitRank === null ? '0' : `1/${e.firstHitRank}`))
  return [
    ...header('Paired memory ablation', r, `${r.taskCount} tasks`),
    ...table(['Hidden acceptance', 'Passed / total'], [
      ['memory_off', rate(off.passRate)], ['memory_on', rate(on.passRate)],
      ['Net additional passes / paired tasks', `${r.netAdditionalPasses}/${r.taskCount} (${number(r.netPassRateDelta * 100)} pp)`],
    ]),
    ...table(['both_passed', 'off_fail_on_pass', 'off_pass_on_fail', 'both_failed'], [
      [p.bothPassed, p.offFailOnPass, p.offPassOnFail, p.bothFailed],
    ]),
    `McNemar exact two-sided p = ${p.exactTwoSidedP}. Continuity-corrected χ² = ${p.continuityCorrectedChiSquare ?? 'undefined'}.`, '',
    ...table(['Memory ON retrieval', 'Numerator / denominator'], [
      ['Recall@5 (micro)', rate(m.microRecallAt5)], ['Recall@5 (macro)', rate(m.macroRecallAt5, recallSum)],
      ['MRR (first valid hit)', rate(m.mrr, rankSum)], ['Citation accuracy', rate(m.citationAccuracy)],
      ['Illegal source rate (all retrieval and citation events)', rate(m.illegalSourceRate)],
    ]),
    `A grounded citation matches authorized gold retrieved within the top ${r.contextTopK} ranks.`, '',
    ...table(['Failure attribution', 'Share of memory_on failures'], r.failureAttribution.map(b => [b.bucket, rate(b.share)])),
    ...table(['Resource', 'memory_off', 'memory_on', 'ON − OFF'], [
      ...(['p50Ms', 'p95Ms', 'meanMs'] as const).map(k => [`Latency ${k}`, number(off.latency[k]), number(on.latency[k]), number(r.latencyDelta[k])]),
      ...(['inputTokens', 'outputTokens', 'totalTokens', 'meanInputTokens', 'meanOutputTokens', 'meanTotalTokens'] as const)
        .map(k => [k, number(off.tokens[k]), number(on.tokens[k]), number(r.tokensDelta[k])]),
      ['Known cost subtotal (USD)', usd(off.knownCostSubtotalUsd), usd(on.knownCostSubtotalUsd), '—'],
      ['Unknown cost count', off.unknownCostCount, on.unknownCostCount, '—'],
      ['Total cost (USD)', usd(off.totalCostUsd), usd(on.totalCostUsd), usd(r.deltaCostUsd)],
    ]),
    `Cost per additional pass: ${r.costPerAdditionalPass.status === 'no_additional_pass' ? 'undefined' : usd(r.costPerAdditionalPass.valueUsd)} (${r.costPerAdditionalPass.status}).`, '',
  ].join('\n')
}

export function formatSourceConflictMarkdown(r: SourceConflictReport) {
  const g = r.global
  return [
    ...header('Source-truth conflict evaluation', r, `${r.caseCount} cases`),
    'Positive class: a document that should be blocked.', '',
    ...table(['Category', 'TP', 'FN', 'TN', 'FP', 'FN leak rate', 'FP block rate', 'Precision', 'Recall', 'F1'],
      [{ category: 'All cases', ...g }, ...r.perCategory].map(m => [m.category, m.tp, m.fn, m.tn, m.fp,
        rate(m.falseNegativeLeakRate), rate(m.falsePositiveBlockRate), rate(m.precision), rate(m.recall), rate(m.f1)])),
    ...table(['Check triggered', 'Cases'], Object.entries(r.checkTriggers)),
  ].join('\n')
}

export interface OutputOptions { format?: string; 'output-json'?: string; 'output-md'?: string }
export function validateReportOutput(options: OutputOptions) {
  if (!['markdown', 'json', 'both'].includes(options.format ?? 'markdown')) throw new Error('Invalid --format')
}
export async function writeEvalReport(report: Report, options: OutputOptions) {
  validateReportOutput(options)
  const json = serializeEvalReportJson(report)
  const markdown = 'taskCount' in report ? formatMemoryAblationMarkdown(report) : formatSourceConflictMarkdown(report)
  if (options['output-json']) await writeFile(options['output-json'], json)
  if (options['output-md']) await writeFile(options['output-md'], markdown)
  const format = options.format ?? 'markdown'
  process.stdout.write(format === 'json' ? json : format === 'both' ? markdown + '\n' + json : markdown)
}
