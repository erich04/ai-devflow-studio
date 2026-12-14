import { redactSensitiveText } from '@ai-devflow/shared'
import { codingDigest } from '../coding-candidate-workspace'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { testSelection } from './extra-tests'
import { observedSelection, row, type checks } from './public-checks'

type PublicCheck = ReturnType<typeof checks>[number]

// Advisory only. Never reuse a command result across revisions. Compare
// assertion details from the Node spec reporter, ignoring elapsed times
// and stack frames, only for a complete set of failures in the new tests.
function observation(receipts: CodingToolReceipt[], run: PublicCheck) {
  if (run.failure !== 'assertion') return
  const terminal = observedSelection(receipts, run)
  const launch = row(receipts[run.index]?.result)
  const output = row(terminal?.result)?.output
  if (
    typeof output !== 'string' ||
    !Array.isArray(launch?.candidateTests) ||
    typeof launch.selectionDigest !== 'string'
  )
    return
  const [summary, ...blocks] = output.slice(0, 8192).replaceAll('\r\n', '\n').split('\ntest at ')
  if (
    !summary?.endsWith('✖ failing tests:\n') ||
    !blocks.length ||
    Number(/^ℹ fail (\d+)$/mu.exec(summary)?.[1]) !== blocks.length
  )
    return
  const details = []
  for (const block of blocks) {
    const stack = block.indexOf('\n      at ')
    if (stack < 0) return
    const [location, title, ...assertion] = block.slice(0, stack).split('\n')
    const file = /^([^:]+):\d+:\d+$/u.exec(location ?? '')?.[1]
    if (
      !file ||
      !launch.candidateTests.includes(file) ||
      !title?.startsWith('✖ ') ||
      !assertion[0]?.startsWith('  AssertionError [ERR_ASSERTION]')
    )
      return
    details.push([location, title.replace(/ \(\d+(?:\.\d+)?ms\)$/u, ''), assertion])
  }
  return codingDigest(JSON.stringify([launch.selectionDigest, run.status, details]))
}

export function newTestFailure(session: NativeCodingSession, receipts: CodingToolReceipt[], runs: PublicCheck[]) {
  const binding = session.binding
  const last = runs.at(-1)
  if (!last || !binding?.includeNewTests || !binding.executionGranted) return
  const suite = testSelection(binding.context.project.testCommand)
  if (suite?.runner !== 'node') return
  const key = observation(receipts, last)
  if (!key) return
  let repeats = 1
  for (let i = runs.length - 2; i >= 0 && observation(receipts, runs[i]!) === key; i--) repeats++
  // The filename comes from the authorized command. Never copy a test
  // title, a diagnostic, or another instruction from logs into the prompt.
  const example = redactSensitiveText(suite.files[0]!).value
  const action =
    (repeats > 1 ? 'Same assertions failed again. Change strategy. ' : '') +
    'An assertion in your new tests failed. Read the original public test ' +
    example +
    ' and compare its calls with yours. Trace the inputs and expected values step by step against the requirement. ' +
    'Fix the implementation or a mistaken test assumption with evidence. Do not weaken or remove coverage. Rerun the saved tests.'
  return { repeats, action }
}
