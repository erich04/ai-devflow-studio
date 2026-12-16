import {
  buildGitPatchDiffView, hasSupportedCodingDiffSanitization, MAX_DIFF_CHARS,
  sanitizeCodingDiffArtifact, selectAcceptanceEvidence, sha256Text,
  type ApprovedCriteria, type CodingDiffArtifact, type GitHubDeliveryIntent, type TestEvidence, type WorkflowRun,
} from '@ai-devflow/shared'

export type Line = { side: 'old' | 'new'; line: number; text: string }
export type Anchor = Omit<Line, 'text'> & { file: number }
export type UserCheck = { verdict: 'ok' | 'issue' | 'todo'; anchors: Anchor[] }
export type Checks = Record<string, UserCheck>
export type LinkSource = {
  key: string; sha: string; files: Array<{ path: string; lines: Line[] }>
}
export type LinkInput = {
  run: WorkflowRun; account: string; delivery: GitHubDeliveryIntent; diffs: readonly CodingDiffArtifact[]
}
export type ReviewDraft = {
  commit: string; revisionDigest: string; items: ApprovedCriteria['items']; reason: string
}

export const MAX_LINKS = 8
export const sameLine = (a: Anchor, b: Anchor) => a.file === b.file && a.side === b.side && a.line === b.line
export const lineLabel = (a: Pick<Line, 'line' | 'side'>) => (a.side === 'new' ? '新' : '原') + '第 ' + a.line + ' 行'
export const describeLine = (source: LinkSource, a: Anchor) => source.files[a.file]!.path + ' · ' + lineLabel(a)

async function readPatch({ delivery, diffs, run }: LinkInput): Promise<LinkSource['files']> {
  const matches = diffs.filter(d => d.id === delivery.diffArtifactId)
  const diff = matches[0]
  if (!diff || matches.length !== 1 || diff.runId !== run.id || diff.projectId !== run.projectId ||
      !run.nodes.some(n => n.id === diff.nodeId && (n.stage === 'build' || n.stage === 'test')) ||
      diff.redacted || diff.truncated || diff.secretReplacementCount !== 0 || !hasSupportedCodingDiffSanitization(diff) ||
      !diff.patch || diff.patch.length > MAX_DIFF_CHARS || !diff.sourceDigest ||
      diff.sourceDigest !== delivery.diffSourceDigest || await sha256Text(diff.patch) !== diff.sourceDigest) return []
  try {
    // A displayed line must come from an intact, current sanitization of the exact delivered diff.
    const safe = sanitizeCodingDiffArtifact(diff)
    const paths = new Set(safe.changedPaths)
    if (safe.patch !== diff.patch || safe.redacted || safe.truncated || paths.size !== diff.changedPaths.length ||
      paths.size !== delivery.changedPaths.length || new Set(delivery.changedPaths).size !== paths.size ||
      delivery.changedPaths.some(path => !paths.has(path))) return []
    const view = buildGitPatchDiffView(safe.patch)
    if (view.files.length !== paths.size || view.files.some(file => !paths.delete(file.path))) return []
    return view.files.map(file => {
      const lines: Line[] = []
      const seen = new Set<string>()
      if (!file.unparsed && !file.tooLarge) for (const row of file.rows) {
        if (row.kind !== 'add' && row.kind !== 'del') continue
        const line = row.kind === 'add' ? row.newLine : row.oldLine
        const key = row.kind + line
        if (!Number.isSafeInteger(line) || line < 1 || seen.has(key)) return { path: file.path, lines: [] }
        seen.add(key)
        lines.push({ line, side: row.kind === 'add' ? 'new' : 'old', text: row.text })
      }
      return { path: file.path, lines }
    })
  } catch {
    return []
  }
}

/** Storage holds personal navigation marks only. Approval, review and coverage
 * never read these values. Recompute the key before reading any stored marks. */
export async function resolveLinkSource(input: LinkInput & { approval: ApprovedCriteria; evidence: TestEvidence }): Promise<LinkSource | undefined> {
  const { run, delivery, account, approval, evidence } = input
  if (!account || approval.runId !== run.id || approval.projectId !== run.projectId ||
    delivery.status !== 'completed' || !delivery.redacted || !delivery.completion?.redacted ||
    selectAcceptanceEvidence(run, [evidence], delivery) !== evidence) return
  const files = await readPatch(input)
  const sha = delivery.expectedCommitSha
  const key = await sha256Text(JSON.stringify(['acceptance-check-v1', account, run.projectId, run.id,
    approval.artifactId, approval.revisionDigest, delivery.id, delivery.intentDigest, sha, delivery.baseCommitSha,
    delivery.diffArtifactId, delivery.diffSourceDigest, evidence.id, evidence.createdAt, delivery.testEvidenceDigest,
    files.map(file => file.path)]))
  return { key, sha, files }
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
export function readChecks(source: LinkSource, approval: ApprovedCriteria, raw: string | null): Checks {
  if (!raw || raw.length > 200_000) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!record(parsed) || source.key !== parsed.key || !record(parsed.items)) return {}
    const items: Checks = {}
    for (const item of approval.items) {
      const check = parsed.items[item.id]
      if (!record(check) || !Array.isArray(check.anchors) || check.anchors.length > MAX_LINKS ||
        !(check.verdict === 'issue' || check.verdict === 'ok' || check.verdict === 'todo')) continue
      const anchors: Anchor[] = []
      for (const value of check.anchors) {
        if (!record(value) || typeof value.file !== 'number' || !Number.isInteger(value.file) ||
          !source.files[value.file]?.lines.some(row => row.side === value.side && row.line === value.line)) break
        const anchor = { file: value.file, side: value.side as Anchor['side'], line: value.line as number }
        if (anchors.some(other => sameLine(other, anchor))) break
        anchors.push(anchor)
      }
      if (anchors.length === check.anchors.length) items[item.id] = { verdict: check.verdict, anchors }
    }
    return items
  } catch { return {} }
}

export function serializeChecks(source: LinkSource, approval: ApprovedCriteria, checks: Checks) {
  const raw = JSON.stringify({ key: source.key, items: checks })
  const items = readChecks(source, approval, raw)
  if (Object.keys(items).length !== Object.keys(checks).length) throw Error('核对位置已变化，请重新选择。')
  // Strip any incidental fields, especially filenames or text.
  return JSON.stringify({ key: source.key, items })
}

export function reviewDraft(source: LinkSource, approval: ApprovedCriteria, checks: Checks): ReviewDraft {
  const items = approval.items.filter(item => checks[item.id]?.verdict === 'issue')
  const reason = ['人工核对发现以下问题，请复现、修复并补充回归用例。']
  for (const item of items) {
    const locations = checks[item.id]!.anchors.map(ref => describeLine(source, ref))
    const entry = [item.id, ...locations].join('　')
    if (entry.length + reason.join('\n').length > 2400) {
      reason.push('还有位置未列入，请补充说明。')
      break
    }
    reason.push(entry)
  }
  return { items, revisionDigest: approval.revisionDigest, commit: source.sha, reason: reason.join('\n') }
}
