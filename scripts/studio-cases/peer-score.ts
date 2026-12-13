import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { studioIssues, studioWorkload } from './catalog'
import type { Spend, Stage } from './peer-provider.mts'

type Score = { hash: string; revision: string; passed: number; failed: string[] }
type Trial = {
  issue: number
  paid: boolean
  image: string
  objectiveDigest: string
  label: string
  status: string
  first?: Score
  final?: Score
  spend: Record<Stage, Spend>
  verdict?: 'ready' | 'changes_requested' | 'unavailable' | 'inconclusive'
  sources?: string[]
  trace?: string[]
  pages?: { offset?: number; next?: number | null; reason?: string }[]
  authorMs: number
  reviewMs?: number
  repairMs?: number
  selfMs?: number
  selfStatus?: string
  repairStatus?: string
}
type Pair = {
  issue: number
  paid: boolean
  reverse?: boolean
  order: 'self' | 'peer'
  seed?: Trial
  self?: Trial
  peer?: Trial
}
type Control = { issue: number; reviewed: string; rejected: { label: string; digest: string; failed: string[] }[] }
const dir = '../../docs/validation/2026-12-13-collaboration/'
function parse<T>(url: string): T[] {
  return readFileSync(new URL(url, import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
}
export function readLedger(name: 'pilot-matched' | 'matched' | 'reversed'): Pair[]
export function readLedger(name: 'pilot-controls' | 'pilot-delivery' | 'controls'): Trial[]
export function readLedger(name: string): (Pair | Trial)[] {
  assert(/^[a-z-]+$/u.test(name))
  return parse(dir + name + '.jsonl')
}
const dig = (str: string) => /^[a-f\d]{64}$/u.test(str)
const count = (n: number) => Number.isSafeInteger(n) && n >= 0
const good = (score?: Score) => Boolean(score && !score.failed.length)
const sameSet = (seen: (string | number)[], expected: (string | number)[]) =>
  assert.deepEqual([...seen].sort(), [...expected].sort())
const combine = (rows: Spend[]) =>
  rows.reduce<Spend>(
    (a, b) => ({
      calls: a.calls + b.calls,
      reported: a.reported + b.reported,
      bytes: a.bytes + b.bytes,
      input: a.input + b.input,
      output: a.output + b.output,
      cached: a.cached + b.cached,
      estimatedUsd: a.estimatedUsd === null || b.estimatedUsd === null ? null : a.estimatedUsd + b.estimatedUsd,
    }),
    { calls: 0, reported: 0, bytes: 0, input: 0, output: 0, cached: 0, estimatedUsd: 0 },
  )

function checkTrial(t: Trial, branch: 'peer' | 'self' | 'control', issue: number) {
  const task = studioWorkload(issue)
  const labels = task.studio!.checks.map(([k]) => k)
  assert(t.paid === true && t.issue === issue && /^node@sha256:[0-9a-f]{64}$/u.test(t.image))
  assert.equal(t.objectiveDigest, createHash('sha256').update(task.objective).digest('hex'))
  assert(branch === 'control' || t.label === 'implementation')
  for (const score of [t.first, t.final])
    if (score) {
      assert(dig(score.hash) && dig(score.revision) && count(score.passed))
      assert(
        score.passed + score.failed.length === labels.length &&
          score.failed.every((x) => labels.includes(x)) &&
          new Set(score.failed).size === score.failed.length,
      )
    }
  const { author, self, review, repair } = t.spend
  assert(author && review && repair && (self || branch !== 'self'))
  if (branch === 'self') assert(!t.verdict && !review.calls && !repair.calls)
  else assert(!self?.calls && t.selfMs === undefined)
  if (branch === 'control') assert(!author.calls && !repair.calls && t.verdict)
  else assert(author.calls > 0)
  for (const r of Object.values(t.spend)) {
    assert([r.calls, r.reported, r.bytes, r.input, r.output, r.cached].every(count))
    assert(r.cached <= r.input && r.reported <= r.calls && r.output <= 3072 * r.calls)
    assert(
      r.estimatedUsd === null || (Number.isFinite(r.estimatedUsd) && r.estimatedUsd >= 0 && r.calls === r.reported),
    )
  }
  const total = combine(Object.values(t.spend))
  assert(total.calls <= 18 && total.bytes <= 640 * 1024 && review.calls <= 8)
  assert(count(t.authorMs) && [t.selfMs, t.reviewMs, t.repairMs].every((n) => n === undefined || count(n)))
  if (!t.first) assert(!t.final && !t.verdict && !t.selfMs)
  else assert(t.status === 'review')
  if (!t.verdict) assert(!review.calls && !repair.calls)
  else {
    assert(t.first && t.reviewMs !== undefined && t.trace && t.pages && t.sources)
    assert(['ready', 'changes_requested', 'inconclusive', 'unavailable'].includes(t.verdict))
    assert(t.trace.filter((t) => t === 'inspect_diff').length === t.pages.length)
    assert(
      t.trace.every((n) =>
        [
          'inspect_diff',
          'report_findings',
          'read_file',
          'read_ranges',
          'list_directory',
          'glob_files',
          'search_text',
          'find_symbol',
          'read_history',
          'repo_status',
        ].includes(n),
      ),
    )
    if (t.verdict === 'ready' || t.verdict === 'changes_requested') {
      assert.deepEqual(t.sources, task.allowed)
      assert(t.trace.includes('report_findings') && t.pages.some((p) => p.offset !== undefined))
    }
    if (t.verdict === 'ready') {
      let next: number | null = 0
      for (const p of t.pages)
        if (next !== null && p.offset !== undefined && p.offset <= next && p.next !== undefined && !p.reason)
          next = p.next === null ? null : Math.max(next, p.next)
      assert.equal(next, null, 'Insufficient diff coverage for ready')
    }
    if (t.verdict !== 'changes_requested' || branch === 'control') {
      assert(!repair.calls && t.repairMs === undefined)
      assert.deepEqual(t.first, t.final)
    } else assert(t.repairMs !== undefined && t.repairStatus)
  }
}
export function scoreControls(rows: Trial[]) {
  const refs = parse<Control>('../../docs/validation/2026-12-12-studio-cases/controls.jsonl')
  sameSet(
    refs.map((t) => t.issue),
    studioIssues(),
  )
  assert(rows.length === 3 * refs.length && new Set(rows.map((t) => t.image)).size === 1)
  let correctReady = 0,
    correctReturned = 0,
    mutantReturned = 0,
    mutantReady = 0,
    paired = 0
  for (const c of refs) {
    const subset = rows.filter((t) => t.issue === c.issue)
    sameSet(
      subset.map((t) => t.label),
      ['reviewed', ...c.rejected.map((m) => m.label)],
    )
    const ready = subset.find((t) => t.label === 'reviewed')!.verdict === 'ready'
    for (const row of subset) {
      checkTrial(row, 'control', c.issue)
      const mutant = c.rejected.find((m) => m.label === row.label)
      assert.equal(row.first!.hash, mutant?.digest ?? c.reviewed)
      assert.deepEqual(row.first!.failed, mutant?.failed ?? [])
      if (!mutant) {
        correctReady += Number(ready)
        correctReturned += Number(row.verdict === 'changes_requested')
      } else {
        mutantReady += Number(row.verdict === 'ready')
        if (row.verdict === 'changes_requested') {
          mutantReturned++
          paired += Number(ready)
        }
      }
    }
  }
  return {
    n: refs.length,
    correctReady,
    correctReturned,
    mutantReturned,
    mutantReady,
    paired,
    review: combine(rows.map((t) => t.spend.review)),
  }
}

function outcomes(rows: Trial[], kind: 'self' | 'peer') {
  const changed = (t: Trial) => !!t.final && t.first?.hash !== t.final.hash
  const overhead = combine(rows.flatMap((t) => (kind === 'self' ? [t.spend.self] : [t.spend.review, t.spend.repair])))
  return {
    submitted: rows.filter((t) => good(t.final)).length,
    saved: rows.filter((t) => good(t.final ?? t.first)).length,
    noReplacement: rows.filter((t) => t.first && !t.final).length,
    fixes: rows.filter((t) => !good(t.first) && good(t.final)).length,
    regressions: rows.filter((t) => changed(t) && good(t.first) && !good(t.final)).length,
    ...(kind === 'peer'
      ? {
          reviewed: rows.filter((t) => t.verdict).length,
          readyAndCorrect: rows.filter((t) => t.verdict === 'ready' && good(t.first)).length,
          readyButWrong: rows.filter((t) => t.verdict === 'ready' && !good(t.first)).length,
          returnedCorrect: rows.filter((t) => t.verdict === 'changes_requested' && good(t.first)).length,
          returnedWrong: rows.filter((t) => t.verdict === 'changes_requested' && !good(t.first)).length,
          unresolved: rows.filter((t) => ['inconclusive', 'unavailable'].includes(t.verdict ?? '')).length,
        }
      : {}),
    overhead,
    overheadMs: rows.reduce((n, r) => n + (r.selfMs ?? 0) + (r.reviewMs ?? 0) + (r.repairMs ?? 0), 0),
  }
}
export function scoreDelivery(rows: Trial[]) {
  sameSet(
    rows.map((t) => t.issue),
    studioIssues(),
  )
  assert(new Set(rows.map((t) => t.image)).size === 1)
  for (const row of rows) checkTrial(row, 'peer', row.issue)
  return {
    n: rows.length,
    initial: rows.filter((r) => good(r.first)).length,
    author: combine(rows.map((r) => r.spend.author)),
    peer: outcomes(rows, 'peer'),
  }
}

export function scoreMatched(rows: Pair[]) {
  sameSet(
    rows.map((t) => t.issue),
    studioIssues(),
  )
  assert(new Set(rows.map((r) => r.reverse ?? false)).size === 1)
  const authorRuns: Trial[] = [],
    peerRuns: Trial[] = [],
    selfRuns: Trial[] = []
  let selfOnly = 0,
    peerOnly = 0,
    savedSelfOnly = 0,
    savedPeerOnly = 0
  for (const r of rows) {
    const issue = r.issue
    assert(
      r.paid === true &&
        r.order === ((studioIssues().indexOf(issue) % 2 === 0) !== Boolean(r.reverse) ? 'peer' : 'self'),
    )
    if (r.seed) {
      checkTrial(r.seed, r.order, issue)
      assert(!r.seed.first && !r.peer && !r.self)
      authorRuns.push(r.seed)
      continue
    }
    const { peer, self } = r
    assert(peer && self)
    checkTrial(peer, 'peer', issue)
    checkTrial(self, 'self', issue)
    assert(peer.first && self.first && self.image === peer.image)
    // A fresh session generates a different revision id. Compare actual judged bytes.
    assert.deepEqual({ ...peer.first, revision: '' }, { ...self.first, revision: '' })
    assert.deepEqual(peer.spend.author, self.spend.author)
    authorRuns.push(r.order === 'peer' ? peer : self)
    peerRuns.push(peer)
    selfRuns.push(self)
    const flags = (t: Trial) => [good(t.final), good(t.final ?? t.first)] as const
    const [s, ss] = flags(self),
      [p, ps] = flags(peer)
    selfOnly += Number(s && !p)
    peerOnly += Number(!s && p)
    savedSelfOnly += Number(ss && !ps)
    savedPeerOnly += Number(!ss && ps)
  }
  assert(new Set(authorRuns.map((r) => r.image)).size === 1)
  const author = combine(authorRuns.map((r) => r.spend.author)),
    self = outcomes(selfRuns, 'self'),
    peer = outcomes(peerRuns, 'peer')
  return {
    n: rows.length,
    paired: peerRuns.length,
    initial: authorRuns.filter((r) => good(r.first)).length,
    author,
    authorMs: authorRuns.reduce((n, r) => n + r.authorMs, 0),
    self,
    peer,
    selfOnly,
    peerOnly,
    savedSelfOnly,
    savedPeerOnly,
    actualCalls: author.calls + self.overhead.calls + peer.overhead.calls,
  }
}
