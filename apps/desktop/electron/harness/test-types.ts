import { posix } from 'node:path'
import ts from 'typescript'
import type { CodingCandidateWorkspace, CodingManifest } from '../coding-candidate-workspace'
import { isCodingTestInput } from '../coding-test-inputs'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { expectedFileDigest, patchReference } from './edit-reference'
import { eligibleNewTest, testSelection } from './extra-tests'
import { textRead } from './file-receipt'
import { observedSelection, row, type checks } from './public-checks'
import { compareTestTypes, typeReview } from './type-preview'

const limit = 32 * 1024

function dependencyOf(source: string) {
  const info = ts.preProcessFile(source, true, true)
  if (
    info.referencedFiles.length ||
    info.typeReferenceDirectives.length ||
    info.libReferenceDirectives?.length ||
    info.ambientExternalModules?.length
  )
    return
  const imported = info.importedFiles
    .map((item) => item.fileName)
    .filter((file) => !/^node:(?:test|assert(?:\/strict)?)$/u.test(file))
  const name = imported[0]
  if (imported.length === 1 && name && /^\.\.?\/[\w./-]+\.ts$/u.test(name) && !name.endsWith('.d.ts')) return name
}

type Input = { path: string; content: string; afterHash: string }
// A test can receive a hint only about a public module this developer
// read at baseline and changed in this task. Guessed paths are not opened.
export async function testUsage(
  edit: Input,
  session: NativeCodingSession | undefined,
  workspace: Pick<CodingCandidateWorkspace, 'read' | 'blob'> & {
    identity: { base: Pick<CodingManifest, 'files'> }
  },
  current: Pick<CodingManifest, 'files'>,
  readable: (path: string) => void,
  signal?: AbortSignal,
) {
  try {
    const binding = session?.binding
    if (
      signal?.aborted ||
      !session ||
      session.parent ||
      session.privateAcceptanceFor ||
      !binding?.executionGranted ||
      !binding.includeNewTests ||
      !edit.path.endsWith('.mjs') ||
      Buffer.byteLength(edit.content) > limit ||
      testSelection(binding.context.project.testCommand)?.runner !== 'node' ||
      !eligibleNewTest(binding.context.project.testCommand, edit.path)
    )
      return
    const specifier = dependencyOf(edit.content)
    if (!specifier) return
    const dependency = posix.join(posix.dirname(edit.path), specifier)
    if (dependency.startsWith('../') || isCodingTestInput(dependency)) return
    readable(dependency)
    const files = workspace.identity.base.files
    if (files.some((file) => file.path === edit.path)) return
    const before = files.find((file) => file.path === dependency)
    const after = current.files.find((file) => file.path === dependency)
    if (!before || !after || before.size > limit || after.size > limit || before.hash === after.hash) return
    if (!session.toolReceipts.some((r) => textRead(session, r, dependency)?.hash === before.hash)) return
    const written = patchReference(session, dependency, after.hash)
    if (expectedFileDigest(session, 'apply_patch', dependency, written) !== after.hash) return
    const visible = await workspace.read(dependency)
    if (signal?.aborted || visible.hash !== after.hash || visible.bytes.length !== after.size) return
    const decode = new TextDecoder('utf8', { fatal: true })
    const issues = await compareTestTypes(
      decode.decode(visible.bytes),
      decode.decode(await workspace.blob(before.hash)),
      { source: edit.content, specifier },
      signal,
    )
    if (issues) return { scope: 'test_usage' as const, hash: edit.afterHash, issues }
  } catch {
    // Preserve the edit result even when the optional comparison is unavailable.
    return
  }
}

// Carry the hint into an assertion failure on the same revision only.
export function failedTestAdvice(
  session: NativeCodingSession,
  receipts: CodingToolReceipt[],
  run: ReturnType<typeof checks>[number],
  lastEdit: number,
) {
  const edit = receipts[lastEdit]
  if (!edit || !observedSelection(receipts, run)) return
  const data = row(edit.result)
  const tests = row(receipts[run.index]?.result)?.candidateTests
  if (
    data?.revision !== run.digest ||
    row(data?.typePreview)?.scope !== 'test_usage' ||
    !Array.isArray(tests) ||
    !tests.includes(edit.input.path)
  )
    return
  return typeReview(session, edit)?.action
}
