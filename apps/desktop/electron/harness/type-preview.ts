import { readFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import ts from 'typescript'
import { redactSensitiveText } from '@ai-devflow/shared'
import type { CodingFileEntry } from '../coding-candidate-workspace'
import { isCodingTestInput } from '../coding-test-inputs'
import { diagnosticAdvice } from './diagnostic-edit'
import { observedSource, textWrite } from './file-receipt'
import { preserveReturnShape } from './instructions'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { row } from './public-checks'
import { es2022Library } from './typescript-library'
import type { ShapeChange, TestImport, TypePreviewInput } from './type-preview-worker'

const maxBytes = 32 * 1024
const advice = new Map([
  [2339, 'Check which properties the value actually has before reading a missing member.'],
  [2741, 'Compare the required properties with the object being assigned.'],
  [2532, 'Handle a possibly undefined object before accessing it.'],
  [18048, 'Check for a missing value, including an empty array or a missing map entry.'],
  [2345, 'Compare the argument type to the declared parameter.'],
  [2554, 'Check the number of arguments at the call site.'],
  [2322, 'Compare the assigned value with the destination type.'],
  [2353, 'Check the object literal for a field outside its declared type.'],
])

function standalone(source: string) {
  if (Buffer.byteLength(source) > maxBytes || !/\bexport\b/u.test(source) || source.includes('\0')) return false
  const info = ts.preProcessFile(source, true, true)
  return (
    !info.importedFiles.length &&
    !info.referencedFiles.length &&
    !info.typeReferenceDirectives.length &&
    !info.libReferenceDirectives?.length &&
    !info.ambientExternalModules?.length
  )
}

let standard: string | undefined
type Location = { code: number; line: number; column: number }
async function locations(
  source: string,
  baseline: string | undefined,
  signal?: AbortSignal,
  test?: TestImport,
  preserveShape = false,
) {
  const script = fileURLToPath(import.meta.url)
  const dev = extname(script) === '.ts'
  const dir = dirname(script)
  standard ??= dev ? es2022Library() : readFileSync(join(dir, 'typescript-es2022.d.ts'), 'utf8')
  const worker = new Worker(join(dir, dev ? 'type-preview-worker.ts' : 'type-preview-worker.mjs'), {
    workerData: { source, baseline, standard, test, preserveShape } satisfies TypePreviewInput,
    execArgv: [],
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 112, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const abort = () => {
    void worker.terminate()
  }
  try {
    signal?.addEventListener('abort', abort, { once: true })
    return await new Promise<Location[] | ShapeChange>((resolve) => {
      timer = setTimeout(() => resolve([]), 2500)
      worker.once('error', () => resolve([]))
      worker.once('exit', () => resolve([]))
      worker.once('message', resolve)
    })
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    await worker.terminate()
  }
}

// Advisory only. A failed or inapplicable preview cannot invalidate a
// persisted edit. No successful type-check or project configuration is inferred.
export async function isolatedTypes(
  path: string,
  source: string,
  hash: string,
  before: CodingFileEntry | undefined,
  load: (hash: string) => Promise<Buffer>,
  signal?: AbortSignal,
  session?: NativeCodingSession,
) {
  if (
    !/\.(?:ts|mts)$/u.test(path) ||
    /\.d\.m?ts$/u.test(path) ||
    isCodingTestInput(path) ||
    before?.hash === hash ||
    (before && before.size > maxBytes) ||
    signal?.aborted
  )
    return
  try {
    if (!standalone(source)) return
    const baseline = before ? new TextDecoder('utf-8', { fatal: true }).decode(await load(before.hash)) : undefined
    if (signal?.aborted || (baseline !== undefined && !standalone(baseline))) return
    const preserve = !!(
      session &&
      before &&
      preserveReturnShape(session) &&
      observedSource(session, path, before.hash)
    )
    const issues = await locations(source, baseline, signal, undefined, preserve)
    if (signal?.aborted) return
    if (!Array.isArray(issues)) return { scope: 'return_shape' as const, hash, issues: [issues] }
    if (!issues.length || !issues.every((issue) => advice.has(issue.code))) return
    return { scope: 'isolated_strict' as const, hash, issues }
  } catch {
    return
  }
}

export async function compareTestTypes(source: string, baseline: string, test: TestImport, signal?: AbortSignal) {
  if (signal?.aborted || !standalone(source) || !standalone(baseline)) return
  const issues = await locations(source, baseline, signal, test)
  if (
    !signal?.aborted &&
    Array.isArray(issues) &&
    issues.length &&
    issues.every((issue) => advice.has(issue.code))
  )
    return issues
}

export function typeReview(session: NativeCodingSession, receipt: CodingToolReceipt | undefined) {
  if (!receipt || typeof receipt.input.path !== 'string') return
  const path = receipt.input.path
  const result = textWrite(session, receipt, path)
  const preview = row(result?.typePreview)
  if (
    !preview ||
    (preview.scope !== 'isolated_strict' && preview.scope !== 'test_usage' && preview.scope !== 'return_shape') ||
    !Array.isArray(preview.issues) ||
    !Array.isArray(result?.changedPaths) ||
    result.changedPaths.length !== 1 ||
    result.changedPaths[0] !== path ||
    typeof preview.hash !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(preview.hash) ||
    row(result.nextPatch)?.hash !== preview.hash
  )
    return
  const first = row(preview.issues[0])
  if (!first) return
  const { line, column, code } = first
  if (
    typeof line !== 'number' ||
    !Number.isSafeInteger(line) ||
    line <= 0 ||
    line > maxBytes ||
    typeof column !== 'number' ||
    !Number.isSafeInteger(column) ||
    column <= 0 ||
    column > maxBytes
  )
    return
  if (preview.scope === 'return_shape') {
    const { added, removed } = first
    const count = (v: unknown): v is number =>
      typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 32
    if (
      preview.issues.length !== 1 ||
      !count(added) ||
      !count(removed) ||
      !(added || removed) ||
      !preserveReturnShape(session)
    )
      return
    return {
      next: 'inspect_types' as const,
      action:
        'Check the requested return shape at ' +
        redactSensitiveText(path).value +
        ':' +
        line +
        ':' +
        column +
        '. The inferred return type differs from the original by ' +
        added +
        ' added and ' +
        removed +
        ' removed top-level fields. Compare this branch with the original caller. Keep the same nesting and test both paths before running the saved checks.',
    }
  }
  if (typeof code !== 'number' || !advice.has(code)) return
  const correction = preview.scope === 'test_usage' && diagnosticAdvice(session, receipt, path)
  return {
    next: 'inspect_types' as const,
    action:
      (preview.scope === 'test_usage'
        ? 'Your new test disagrees with both the original and edited API in an isolated check. Verify the call site against the public examples. TS'
        : 'Isolated TypeScript preview (strict ES2022, file only) flagged TS') +
      code +
      ' at ' +
      redactSensitiveText(path).value +
      ':' +
      line +
      ':' +
      column +
      '. ' +
      (correction || advice.get(code)) +
      (preview.scope === 'test_usage'
        ? ' Keep the intended assertion and its coverage. Do not change a public contract just to satisfy the test. Rerun the saved tests.'
        : ' Preserve the public contract and run the saved checks.'),
  }
}
