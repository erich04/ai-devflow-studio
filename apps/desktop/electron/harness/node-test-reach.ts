import { redactSensitiveText } from '@ai-devflow/shared'
import type { CodingCandidateWorkspace, CodingManifest } from '../coding-candidate-workspace'
import type { CodingCommandReceipt } from '../coding-command-runner'
import { privateCodingPath } from '../coding-repository-focus'
import type { NativeCodingSession } from '../native-coding-session'
import { baselineCallWarning } from './baseline-calls'
import { extendedTestPlan, implementationPath, testSelection } from './extra-tests'
import { fileEdits } from './file-edits'
import { literalNodeImports } from './node-evidence'
import { checks, completed, row } from './public-checks'

export function safeNodeModule(path: string) {
  return (
    path.length <= 220 &&
    /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.[cm]?[jt]s$/u.test(path) &&
    !/\.d\.[cm]?ts$/iu.test(path) &&
    !privateCodingPath.test(path) &&
    !redactSensitiveText(path).redacted
  )
}

// Only the first terminal observation of the current public command can
// trigger the review. Reopening its output does not start a new review.
export function pendingTestPage(
  session: NativeCodingSession,
  receipt: Pick<CodingCommandReceipt, 'id' | 'planDigest' | 'plan'>,
) {
  if (!receipt.plan.candidateTests?.length) return false
  const receipts = completed(session)
  const last = checks(session, receipts).at(-1)
  if (!last || last.id !== receipt.id || (last.status !== 'starting' && last.status !== 'running')) return false
  const start = row(receipts[last.index]?.result)
  return (
    start?.planDigest === receipt.planDigest &&
    last.digest === receipt.plan.startRevision &&
    start?.selectionDigest === receipt.plan.selectionDigest &&
    JSON.stringify(start?.candidateTests) === JSON.stringify(receipt.plan.candidateTests)
  )
}

// A green run can exercise a helper without its edited caller. Name only
// paths already returned by this developer's successful file edits. This
// observation cannot authorize, stop or certify a submission.
export async function reviewNodeTests(
  session: NativeCodingSession,
  receipt: Pick<CodingCommandReceipt, 'status' | 'exitCode' | 'phase' | 'plan'>,
  tree: CodingManifest,
  workspace: Pick<CodingCandidateWorkspace, 'identity' | 'readManifestEntry' | 'inspect' | 'blob'>,
  readable: (path: string) => void,
) {
  const { plan } = receipt
  if (
    !session.binding?.executionGranted ||
    session.parent ||
    session.privateAcceptanceFor ||
    !session.binding?.includeNewTests ||
    receipt.status !== 'passed' ||
    receipt.exitCode !== 0 ||
    receipt.phase !== 'command' ||
    !plan.candidateTests?.length ||
    !plan.selectionDigest ||
    !plan.implementationChanged ||
    plan.startRevision !== tree.digest
  )
    return
  const saved = session.binding.testPlan
  const selection = testSelection(saved.args[1] ?? '')
  if (selection?.runner !== 'node') return
  const edited = new Set<string>()
  for (const edit of completed(session)) {
    const result = row(edit.result)
    if (
      edit.effect !== 'write' ||
      !fileEdits.has(edit.name) ||
      edit.error ||
      result?.error ||
      result?.denied ||
      result?.executed === false ||
      !Array.isArray(result?.changedPaths)
    )
      continue
    for (const path of result.changedPaths) if (typeof path === 'string' && safeNodeModule(path)) edited.add(path)
  }
  const selected = session.binding.verifyRegression ? plan.candidateTests.filter((path) => edited.has(path)) : []
  if (!edited.size) return
  try {
    const expected = extendedTestPlan(saved, workspace.identity.base.files, tree.files)
    if (
      expected.selectionDigest !== plan.selectionDigest ||
      expected.executable !== plan.executable ||
      JSON.stringify(expected.args) !== JSON.stringify(plan.args) ||
      JSON.stringify(expected.candidateTests) !== JSON.stringify(plan.candidateTests)
    )
      return
    const base = new Map(workspace.identity.base.files.map((f) => [f.path, f.hash]))
    const visible = new Map(tree.files.map((f) => [f.path, f]))
    const changed = [...edited].filter(
      (path) => implementationPath(path) && visible.has(path) && visible.get(path)?.hash !== base.get(path),
    )
    if (!changed.length) return
    for (const path of changed) readable(path)
    const read = (file: CodingManifest['files'][number]) => {
      readable(file.path)
      return workspace.readManifestEntry(file)
    }
    const graph = changed.length > 1 ? await literalNodeImports(plan.candidateTests, visible, read) : undefined
    const gaps = graph ? changed.filter((name) => !graph.has(name)).slice(0, 4) : []
    // Tests may have been written before the helper. Recheck the selected
    // files against this revision, including when graph traversal abstains.
    const baselineCalls = selected.length
      ? await baselineCallWarning(
          { files: workspace.identity.base.files, blob: (hash) => workspace.blob(hash) },
          tree.files,
          async (path) => {
            const file = visible.get(path)!
            return { hash: file.hash, bytes: await workspace.readManifestEntry(file) }
          },
          (path) => {
            readable(path)
            if (!safeNodeModule(path) || (base.get(path) !== visible.get(path)?.hash && !edited.has(path)))
              throw Error('Unobserved change')
          },
          selected,
          selection.files.filter(safeNodeModule),
        ).catch(() => undefined)
      : undefined
    if (!gaps.length && !baselineCalls) return
    // Unreached callers were not read by the graph. Recheck the revision
    // before naming any of them, even if every imported file still matches.
    if ((await workspace.inspect()).digest !== tree.digest) return
    return { ...(gaps.length && { newTestGap: gaps }), ...(baselineCalls && { baselineCalls }) }
  } catch {
    return
  }
}
