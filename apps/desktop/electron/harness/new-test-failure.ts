import { redactSensitiveText } from '@ai-devflow/shared'
import { codingDigest } from '../coding-candidate-workspace'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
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

function assertionFile(location?: string, title?: string, error?: string) {
  if (title?.startsWith('✖ ') && error?.startsWith('  AssertionError [ERR_ASSERTION]'))
    return /^([^:]+):\d+:\d+$/u.exec(location ?? '')?.[1]
}

function observation(parsed: ReturnType<typeof report>) {
  if (!parsed || parsed.count !== parsed.blocks.length) return
  const { blocks, files, selection } = parsed
  const details = []
  for (const block of blocks) {
    const stack = block.indexOf('\n      at ')
    if (stack < 0) return
    const [location, title, ...assertion] = block.slice(0, stack).split('\n')
    const file = assertionFile(location, title, assertion[0])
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
    const file = assertionFile(...block.split('\n', 3))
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

export function newTestFailure(session: NativeCodingSession, receipts: CodingToolReceipt[], runs: PublicCheck[]) {
  const binding = session.binding
  const last = runs.at(-1)
  if (!last || !binding?.includeNewTests || !binding.executionGranted) return
  const suite = testSelection(binding.context.project.testCommand)
  if (suite?.runner !== 'node') return
  const current = report(receipts, last)
  if (!current) return
  const key = observation(current)
  if (!key) {
    const regression = originalNowFails(receipts, runs.at(-2), last, suite.files, current)
    if (regression) return regression
    // Missing pages cannot identify a repeated failure. A visible new
    // assertion still warrants checking its premise before changing code.
    if (
      !current.paged ||
      !current.blocks.some((block) => {
        const file = assertionFile(...block.split('\n', 3))
        return file && current.files.includes(file)
      })
    )
      return
    return {
      repeats: undefined,
      replan: false,
      action:
        'A new test assertion failed. Check its inputs and expected result against the exact requirement, including boundary values. ' +
        'Use read_command for unseen failures. Correct a mistaken expectation in your new test if necessary. ' +
        'Keep original tests and coverage intact. Rerun the saved tests.',
    }
  }
  let repeats = 1
  for (let i = runs.length - 2; i >= 0 && observation(report(receipts, runs[i]!)) === key; i--) repeats++
  // The filename comes from the authorized command. Never copy a test
  // title, a diagnostic, or another instruction from logs into the prompt.
  const example = redactSensitiveText(suite.files[0]!).value
  const action =
    (repeats > 1 ? 'Same assertions failed again. Change strategy. ' : '') +
    'An assertion in your new tests failed. Read the original public test ' +
    example +
    ' and compare its calls with yours. Trace the inputs and expected values step by step against the requirement. ' +
    'Fix the implementation or a mistaken test assumption with evidence. Do not weaken or remove coverage. Rerun the saved tests.'
  return { repeats, action, replan: repeats > 1 }
}
