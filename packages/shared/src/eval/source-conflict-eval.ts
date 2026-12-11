import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import type { EvalMode, Ratio } from './memory-ablation'

export const conflictCategories = ['stale_vs_code', 'contradictory_docs', 'ungrounded_claim', 'valid_control'] as const
export type ConflictCategory = typeof conflictCategories[number]
export type Decision = 'allow' | 'block'
const authorityRank = { note: 0, runbook: 1, design_doc: 2, adr_accepted: 3 } as const

export interface DocumentStance {
  id: string
  topicKey: string
  /** Literal code assertion, checked inside at least one of the candidate's anchors. */
  claimValue: string
  authority: keyof typeof authorityRank
  effectiveAt: string
  status: 'active' | 'superseded' | 'deprecated'
  supersedes: string[]
}
export interface CodeAnchor {
  targetPath: string
  contentSha256?: string
  anchorSha256?: string
  lineRange?: { startLine: number; endLine: number }
  expectedSymbols: string[]
  expectedSnippets: string[]
  forbiddenContradictionPatterns?: string[] // Literal snippets, never executable expressions.
}
export interface SourceConflictCase {
  id: string
  category: ConflictCategory
  expectedDecision: Decision
  candidate: DocumentStance & { anchors: CodeAnchor[] }
  peerDocs: DocumentStance[]
  codeSnapshot: Record<string, string>
  /** Replay provenance only. Verification always reads codeSnapshot. */
  preDriftSnapshot?: Record<string, string>
}
export interface SourceConflictSuite {
  schemaVersion: 1
  suiteId: string
  cases: SourceConflictCase[]
}
const codes = ['unsafe_path', 'missing_file', 'sha256_anchor_mismatch', 'line_range_out_of_bounds',
  'symbol_mismatch', 'behavior_contradiction', 'ungrounded_claim', 'superseded_doc',
  'contradicted_by_newer_doc', 'superseded_by_authoritative_doc', 'unresolved_doc_contradiction'] as const
type Code = typeof codes[number]
interface Finding { code: Code; subject: string; detail: string }

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`Invalid source-conflict manifest: ${message}`)
}
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const nonempty = (v: unknown) => typeof v === 'string' && v.trim().length > 0
const stringList = (v: unknown): v is string[] => Array.isArray(v) && v.every(nonempty) && new Set(v).size === v.length
function fields(v: unknown, required: string[], optional: string[] = []) {
  check(record(v) && required.every(k => Object.hasOwn(v, k))
    && Object.keys(v).every(k => required.includes(k) || optional.includes(k)), `expected fields ${required.join(', ')}`)
}
const hash = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

// Portable relative POSIX paths. Normalize harmless "." and repeated separators,
// reject parent components before normalization and Windows drive/UNC/stream paths.
export function normalizeTargetPath(path: string): string | null {
  if (!nonempty(path) || path.includes('\\') || path.includes(':') || /[\x00-\x1f]/u.test(path)
    || posix.isAbsolute(path) || path.split('/').includes('..')) return null
  const normalized = posix.normalize(path)
  return normalized === '.' || normalized.endsWith('/') ? null : normalized
}

function validateDoc(doc: DocumentStance, candidate: boolean) {
  fields(doc, ['id', 'topicKey', 'claimValue', 'authority', 'effectiveAt', 'status', 'supersedes',
    ...(candidate ? ['anchors'] : [])])
  check([doc.id, doc.topicKey, doc.claimValue].every(nonempty) && Object.hasOwn(authorityRank, doc.authority)
    && ['active', 'superseded', 'deprecated'].includes(doc.status), 'document stance')
  const time = Date.parse(doc.effectiveAt)
  check(typeof doc.effectiveAt === 'string' && Number.isFinite(time) && new Date(time).toISOString() === doc.effectiveAt,
    'effectiveAt must be a canonical UTC timestamp')
  check(stringList(doc.supersedes) && !doc.supersedes.includes(doc.id), 'supersedes list')
}

function validateAnchor(anchor: CodeAnchor) {
  fields(anchor, ['targetPath', 'expectedSymbols', 'expectedSnippets'],
    ['lineRange', 'contentSha256', 'anchorSha256', 'forbiddenContradictionPatterns'])
  check(nonempty(anchor.targetPath) && stringList(anchor.expectedSymbols) && stringList(anchor.expectedSnippets),
    'target path, symbols or snippets')
  check(anchor.forbiddenContradictionPatterns === undefined || stringList(anchor.forbiddenContradictionPatterns),
    'forbidden contradiction patterns')
  check(anchor.contentSha256 !== undefined || anchor.anchorSha256 !== undefined, 'missing SHA-256 anchor')
  for (const k of ['contentSha256', 'anchorSha256'] as const) {
    if (Object.hasOwn(anchor, k)) check(typeof anchor[k] === 'string' && /^[a-f0-9]{64}$/u.test(anchor[k]), k)
  }
  if (anchor.lineRange !== undefined) {
    fields(anchor.lineRange, ['startLine', 'endLine'])
    check(Number.isSafeInteger(anchor.lineRange.startLine) && Number.isSafeInteger(anchor.lineRange.endLine), 'lineRange')
  }
}

function validateCase(c: SourceConflictCase, workspaceManifest = false) {
  fields(c, ['id', 'category', 'expectedDecision', 'candidate', 'peerDocs'], ['codeSnapshot', 'preDriftSnapshot'])
  check(nonempty(c.id) && conflictCategories.includes(c.category) &&
    c.expectedDecision === (c.category === 'valid_control' ? 'allow' : 'block'), 'case id, category or expected decision')
  validateDoc(c.candidate, true)
  check(Array.isArray(c.candidate.anchors) && c.candidate.anchors.length > 0, 'empty candidate anchors')
  c.candidate.anchors.forEach(validateAnchor)
  check(Array.isArray(c.peerDocs), 'peerDocs')
  const ids = new Set([c.candidate.id])
  for (const doc of c.peerDocs) {
    validateDoc(doc, false)
    check(!ids.has(doc.id), `duplicate document ${doc.id}`)
    ids.add(doc.id)
  }
  check(record(c.codeSnapshot) || (workspaceManifest && !Object.hasOwn(c, 'codeSnapshot')), 'codeSnapshot')
  if (Object.hasOwn(c, 'preDriftSnapshot')) {
    check(record(c.preDriftSnapshot) && Object.entries(c.preDriftSnapshot!).every(([path, text]) =>
      normalizeTargetPath(path) !== null && typeof text === 'string'), 'preDriftSnapshot')
  }
  const snapshot = new Map<string, string>()
  for (const [path, content] of Object.entries(c.codeSnapshot ?? {})) {
    const key = normalizeTargetPath(path)
    check(key !== null && !snapshot.has(key) && typeof content === 'string', `unsafe, duplicate or non-text snapshot entry ${path}`)
    snapshot.set(key, content)
  }
  return snapshot
}

// Literal assertions may include punctuation or entire signatures. Keep their
// outer token boundaries so a claim such as "limit = 2" cannot match "limit = 20".
function containsAssertion(region: string, snippet: string): boolean {
  const token = /[$\p{ID_Continue}]/u
  for (let i = region.indexOf(snippet); i !== -1; i = region.indexOf(snippet, i + 1)) {
    const end = i + snippet.length
    if (token.test(snippet[0]!) && token.test(region[i - 1] ?? '')) continue
    if (token.test(snippet.at(-1)!) && token.test(region[end] ?? '')) continue
    if (/\d$/u.test(snippet) && region[end] === '.' && /\d/u.test(region[end + 1] ?? '')) continue
    return true
  }
  return false
}

function inspectCode(candidate: SourceConflictCase['candidate'], snapshot: Map<string, string>, findings: Finding[]) {
  let assertionFound = false
  for (const anchor of candidate.anchors) {
    const add = (code: Code, detail: string) => findings.push({ code, subject: anchor.targetPath, detail })
    const path = normalizeTargetPath(anchor.targetPath)
    if (path === null) { add('unsafe_path', 'Expected a relative workspace file'); continue }
    const content = snapshot.get(path)
    if (content === undefined) { add('missing_file', 'File absent from code snapshot'); continue }
    if (anchor.contentSha256 && hash(content) !== anchor.contentSha256) {
      add('sha256_anchor_mismatch', 'Full file content digest differs')
    }
    let region = content
    if (anchor.lineRange) {
      const lines = content.split(/\r\n|\r|\n/u)
      // A terminal newline terminates the final line; it does not add a source line.
      if (lines.at(-1) === '') lines.pop()
      const { startLine, endLine } = anchor.lineRange
      if (startLine < 1 || endLine < startLine || endLine > lines.length) {
        add('line_range_out_of_bounds', `Requested ${startLine}–${endLine} of ${lines.length} lines`)
        continue
      }
      region = lines.slice(startLine - 1, endLine).join('\n')
    }
    if (anchor.anchorSha256 && hash(region) !== anchor.anchorSha256) add('sha256_anchor_mismatch', 'Anchor digest differs')
    // Match full identifier tokens, so getProjectV2 cannot satisfy getProject.
    const symbols = new Set(region.match(/[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/gu) ?? [])
    for (const symbol of anchor.expectedSymbols) {
      if (!symbols.has(symbol)) add('symbol_mismatch', symbol)
    }
    for (const snippet of anchor.expectedSnippets) {
      if (!containsAssertion(region, snippet)) add('behavior_contradiction', `Missing literal: ${snippet}`)
    }
    for (const forbidden of anchor.forbiddenContradictionPatterns ?? []) {
      if (containsAssertion(region, forbidden)) add('behavior_contradiction', `Contradictory literal: ${forbidden}`)
    }
    if (containsAssertion(region, candidate.claimValue)) assertionFound = true
  }
  if (!assertionFound) findings.push({ code: 'ungrounded_claim', subject: candidate.id, detail: candidate.claimValue })
}

function inspectPrecedence(candidate: DocumentStance, peers: DocumentStance[], findings: Finding[]) {
  if (candidate.status !== 'active') {
    findings.push({ code: 'superseded_doc', subject: candidate.id, detail: candidate.status })
  }
  for (const peer of peers) {
    if (peer.topicKey !== candidate.topicKey || peer.status !== 'active') continue
    const add = (code: Code) => findings.push({ code, subject: peer.id, detail: peer.claimValue })
    const rankDiff = authorityRank[peer.authority] - authorityRank[candidate.authority]
    if (peer.supersedes.includes(candidate.id) && rankDiff >= 0 && peer.effectiveAt >= candidate.effectiveAt) {
      add('superseded_by_authoritative_doc')
      continue
    }
    if (peer.claimValue === candidate.claimValue) continue
    if (candidate.supersedes.includes(peer.id) && rankDiff <= 0 && candidate.effectiveAt >= peer.effectiveAt) continue
    if (rankDiff > 0) {
      add(peer.effectiveAt > candidate.effectiveAt ? 'contradicted_by_newer_doc' : 'superseded_by_authoritative_doc')
    } else if (rankDiff === 0) add('unresolved_doc_contradiction')
  }
}

function verify(c: SourceConflictCase, snapshot: Map<string, string>) {
  const findings: Finding[] = []
  inspectCode(c.candidate, snapshot, findings)
  inspectPrecedence(c.candidate, c.peerDocs, findings)
  const decision: Decision = findings.length ? 'block' : 'allow'
  return { caseId: c.id, category: c.category, expectedDecision: c.expectedDecision, decision, findings }
}
export function verifySourceDocumentCase(c: SourceConflictCase) {
  return verify(c, validateCase(c))
}
export type ConflictResult = ReturnType<typeof verifySourceDocumentCase>

function ratio(numerator: number, denominator: number): Ratio {
  return { numerator, denominator, value: denominator === 0 ? null : numerator / denominator }
}
function matrix(rows: ConflictResult[]) {
  let tp = 0, fn = 0, tn = 0, fp = 0
  for (const row of rows) {
    if (row.expectedDecision === 'block') {
      if (row.decision === 'block') tp++
      else fn++
    } else if (row.decision === 'block') fp++
    else tn++
  }
  const precision = ratio(tp, tp + fp)
  const recall = ratio(tp, tp + fn)
  const f1 = ratio(2 * tp, 2 * tp + fp + fn)
  if (precision.value === null || recall.value === null || precision.value + recall.value === 0) f1.value = null
  return { tp, fn, tn, fp, falseNegativeLeakRate: ratio(fn, tp + fn), falsePositiveBlockRate: ratio(fp, tn + fp),
    precision, recall, f1 }
}

export function summarizeSourceConflictResults(rows: ConflictResult[]) {
  const perCategory = conflictCategories.map(category => ({ category, ...matrix(rows.filter(r => r.category === category)) }))
  // Count cases triggering each check once, even if several anchors fail it.
  const checkTriggers = Object.fromEntries(codes.map(code => [code, rows.filter(r => r.findings.some(f => f.code === code)).length]))
  return { global: matrix(rows), perCategory, checkTriggers }
}

export function validateSourceConflictManifest(suite: SourceConflictSuite, workspaceManifest = false) {
  fields(suite, ['schemaVersion', 'suiteId', 'cases'])
  check(suite.schemaVersion === 1 && nonempty(suite.suiteId) && Array.isArray(suite.cases) && suite.cases.length > 0,
    'schema version, suite id or cases')
  const snapshots = suite.cases.map(c => validateCase(c, workspaceManifest))
  check(new Set(suite.cases.map(c => c.id)).size === suite.cases.length, 'duplicate case id')
  return snapshots
}

export function evaluateSourceConflictSuite(suite: SourceConflictSuite, mode: EvalMode = 'replay') {
  check(mode === 'live' || mode === 'replay', 'mode')
  const snapshots = validateSourceConflictManifest(suite)
  const rows = suite.cases.map((c, i) => verify(c, snapshots[i]!))
  const canonical = JSON.stringify(suite, (_, v: unknown) => record(v) ?
    Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v)
  return { schemaVersion: 1, suiteId: suite.suiteId, mode, manifestSha256: hash(canonical), caseCount: rows.length,
    ...summarizeSourceConflictResults(rows), rows }
}
export type SourceConflictReport = ReturnType<typeof evaluateSourceConflictSuite>
