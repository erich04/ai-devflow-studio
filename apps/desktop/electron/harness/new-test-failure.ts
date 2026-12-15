import { redactSensitiveText } from '@ai-devflow/shared'
import { codingDigest } from '../coding-candidate-workspace'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { firstUnread, type PageRange } from './page-coverage'
import { textRead } from './file-receipt'
import { testSelection } from './extra-tests'
import { observedSelection, row, type checks } from './public-checks'

type PublicCheck = ReturnType<typeof checks>[number]

// Advisory only. Never reuse a command result across revisions. Compare
// assertion details from the Node spec reporter, ignoring elapsed times
// and stack frames, only for a complete set of failures in the new tests.
function report(receipts: CodingToolReceipt[], run: PublicCheck) {
  if (run.failure !== 'assertion') return
  const terminal = observedSelection(receipts, run)
  const launch = row(receipts[run.index]?.result)
  const page = row(terminal?.result)
  const output = page?.output
  if (
    typeof output !== 'string' ||
    !Array.isArray(launch?.candidateTests) ||
    typeof launch.selectionDigest !== 'string'
  )
    return
  const [summary, ...blocks] = output.slice(0, 8192).replaceAll('\r\n', '\n').split('\ntest at ')
  if (!summary?.endsWith('✖ failing tests:\n') || !blocks.length) return
  const count = Number(/^ℹ fail (\d+)$/mu.exec(summary)?.[1])
  if (!Number.isSafeInteger(count) || count < blocks.length) return
  const paged = typeof page?.nextOffset === 'number' && page.nextOffset > 0
  return { blocks, count, files: launch.candidateTests, selection: launch.selectionDigest, paged }
}

function assertionPosition(location?: string, title?: string, error?: string) {
  if (!title?.startsWith('✖ ') || !error?.startsWith('  AssertionError [ERR_ASSERTION]')) return
  const match = /^([^:]+):([1-9]\d{0,7}):[1-9]\d{0,7}$/u.exec(location ?? '')
  if (match) return { file: match[1]!, line: Number(match[2]) }
}

export function selectedAssertionFailed(receipts: CodingToolReceipt[], run: PublicCheck, path: string) {
  const parsed = report(receipts, run)
  return parsed?.files.includes(path) &&
    parsed.blocks.some((block) => assertionPosition(...block.split('\n', 3))?.file === path)
}

function inspectedAfterFailure(
  session: NativeCodingSession,
  receipts: CodingToolReceipt[],
  run: PublicCheck,
  path: string,
) {
  // A read covers at most 400 lines. Pages can overlap or arrive out of order,
  // but the chain must cover line one through EOF on one verified snapshot.
  const pages = new Map<string, PageRange[]>()
  for (let i = run.observedAt + 1; i < receipts.length; i++) {
    const receipt = receipts[i]!
    if (receipt.name !== 'read_file') continue
    const seen = textRead(session, receipt, path)
    if (!seen || seen.result.revision !== run.digest) continue
    const { startLine: start, nextLine: next, content } = seen.result
    // The read_file schema accepts zero as the beginning of the file.
    const requested = receipt.input.startLine ?? 1
    if (
      typeof start !== 'number' ||
      !Number.isSafeInteger(start) ||
      start < 1 ||
      start !== (requested === 0 ? 1 : requested) ||
      typeof content !== 'string' ||
      (!content && start === 1 && next === null) ||
      (next !== null && (typeof next !== 'number' || next !== start + content.split('\n').length))
    )
      continue
    const parts = pages.get(seen.hash) ?? []
    parts.push({ start, next })
    pages.set(seen.hash, parts)
  }
  for (const parts of pages.values()) if (firstUnread(parts, 1) === null) return true
  return false
}

function observation(parsed: ReturnType<typeof report>) {
  if (!parsed || parsed.count !== parsed.blocks.length) return
  const { blocks, files, selection } = parsed
  const details = []
  for (const block of blocks) {
    const stack = block.indexOf('\n      at ')
    if (stack < 0) return
    const [location, title, ...assertion] = block.slice(0, stack).split('\n')
    const file = assertionPosition(location, title, assertion[0])?.file
    if (!file || !title || !files.includes(file)) return
    details.push([location, title.replace(/ \(\d+(?:\.\d+)?ms\)$/u, ''), assertion])
  }
  return codingDigest(JSON.stringify([selection, details]))
}

// Advice only. A complete previous report identified failures in added
// tests alone. On the next revision one visible original assertion is
// enough to investigate, even when other failures span multiple pages.
function originalNowFails(
  receipts: CodingToolReceipt[],
  previous: PublicCheck | undefined,
  last: PublicCheck,
  files: readonly string[],
  current: NonNullable<ReturnType<typeof report>>,
) {
  if (!previous || previous.digest === last.digest || last.failure !== 'assertion') return
  const before = row(receipts[previous.index]?.result)
  const after = row(receipts[last.index]?.result)
  if (
    before?.controlsPreserved !== true ||
    after?.controlsPreserved !== true ||
    after.implementationChanged !== true ||
    before.selectionDigest !== after.selectionDigest ||
    JSON.stringify(before.candidateTests) !== JSON.stringify(after.candidateTests) ||
    !observation(report(receipts, previous))
  )
    return
  for (const block of current.blocks) {
    const file = assertionPosition(...block.split('\n', 3))?.file
    if (file && files.includes(file)) {
      return {
        replan: true,
        repeats: 1,
        action:
          'The previous run reported failures only in your new tests. An original test now fails too. Read ' +
          redactSensitiveText(file).value +
          ' and compare the last implementation change with the requirement. Restore the behavior that was lost. Check whether your new expectation contradicts the requirement. Do not weaken coverage. Rerun the saved tests.',
      }
    }
  }
}

// Node's spec reporter may print two different objects identically.
// Keep this hint out of the verdict and never echo either value.
function looksLikeIdentityComparison(block: string) {
  const pair = /^    actual: (.+),\n    expected: (.+),\n    operator: 'strictEqual',?$/mu.exec(block)
  const actual = pair?.[1]
  return (
    actual !== undefined &&
    actual === pair?.[2] &&
    ((actual.startsWith('{') && actual.endsWith('}')) || (actual.startsWith('[') && actual.endsWith(']')))
  )
}

export function newTestFailure(session: NativeCodingSession, receipts: CodingToolReceipt[], runs: PublicCheck[]) {
  const binding = session.binding
  const last = runs.at(-1)
  if (!last || !binding?.includeNewTests || !binding.executionGranted) return
  const suite = testSelection(binding.context.project.testCommand)
  if (suite?.runner !== 'node') return
  const current = report(receipts, last)
  if (!current) return
  const added = current.blocks.flatMap((block) => {
    const position = assertionPosition(...block.split('\n', 3))
    return position && current.files.includes(position.file) ? [{ ...position, block }] : []
  })
  const comparison = added.some(({ block }) => looksLikeIdentityComparison(block))
    ? 'A new assertion uses strictEqual on objects that print alike. Check whether the contract requires the same instance. ' +
      'If it requires matching fields, use deepStrictEqual with the same expected values. If identity matters, inspect the returned reference. '
    : ''
  const key = observation(current)
  if (!key) {
    const regression = originalNowFails(receipts, runs.at(-2), last, suite.files, current)
    if (regression) return regression
    // Missing pages cannot identify a repeated failure. A visible new
    // assertion still warrants checking its premise before changing code.
    if (!added.length || !(current.paged || comparison)) return
    return {
      repeats: undefined,
      replan: false,
      action:
        (comparison ||
          'A new test assertion failed. Check its inputs and expected result against the exact requirement, including boundary values. ') +
        (current.paged ? 'Use read_command for unseen failures. ' : '') +
        'Keep original tests and coverage intact. Rerun the saved tests.',
    }
  }
  let repeats = 1
  for (let i = runs.length - 2; i >= 0 && observation(report(receipts, runs[i]!)) === key; i--) repeats++
  // The filename comes from the authorized command. Never copy a test
  // title, a diagnostic, or another instruction from logs into the prompt.
  const original = suite.files[0]!
  const focus = added[0]
  const followUp =
    focus && inspectedAfterFailure(session, receipts, last, original)
      ? 'You already read the original test. Focus on the failing case starting at ' +
        redactSensitiveText(focus.file).value +
        ':' +
        focus.line +
        '. Derive the expected result for this input from the task. Prefer a small apply_patch. '
      : 'Read the original public test ' +
        redactSensitiveText(original).value +
        ' and compare its calls with yours. Trace the inputs and expected values step by step against the requirement. '
  const action =
    (repeats > 1 ? 'Same assertions failed again. Change strategy. ' : '') +
    (comparison || 'An assertion in your new tests failed. ') +
    followUp +
    'Fix the implementation or a mistaken test assumption with evidence. Do not weaken or remove coverage. Rerun the saved tests.'
  return { repeats, action, replan: repeats > 1 }
}
