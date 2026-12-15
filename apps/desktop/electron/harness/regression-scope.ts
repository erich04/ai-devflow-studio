import { isDeepStrictEqual } from 'node:util'
import { codingDigest } from '../coding-candidate-workspace'
import type { NativeCodingSession } from '../native-coding-session'
import { testSelection } from './extra-tests'

export function comparisonRunner(command: string) {
  const selection = testSelection(command)
  if (
    selection &&
    (selection.runner === 'node' ||
      selection.runner === 'vitest' ||
      selection.runner === 'unittest' ||
      selection.runner === 'minitest') &&
    new Set(selection.files).size === selection.files.length
  )
    return selection.runner
}

export function validateRegressionScope(session: NativeCodingSession, previous?: NativeCodingSession) {
  const binding = session.binding
  const enabled = binding?.verifyRegression
  if (previous?.binding?.executionGranted && previous.binding.verifyRegression !== enabled)
    throw new Error('Regression comparison scope changed')
  if (
    enabled !== undefined &&
    (enabled !== true ||
      !binding?.includeNewTests ||
      binding.profile.kind !== 'os_sandbox' ||
      binding.profile.network !== 'none' ||
      !comparisonRunner(binding.context.project.testCommand))
  )
    throw new Error('Invalid regression authorization')
  for (const [i, revision] of session.revisions.entries()) {
    const proof = revision.regression
    if (previous?.revisions[i] && !isDeepStrictEqual(previous.revisions[i]!.regression, proof))
      throw new Error('Changed regression proof')
    if (!enabled && !proof) continue
    if (
      !enabled ||
      !proof ||
      proof.runner !== comparisonRunner(binding!.context.project.testCommand) ||
      proof.runs !== 4 ||
      Object.keys(proof).length !== 9 ||
      ![proof.controls, proof.newTests, proof.failedBefore].every((n) => Number.isSafeInteger(n) && n > 0) ||
      proof.controls + proof.newTests > 4096 ||
      proof.failedBefore > proof.newTests ||
      ![proof.selectionDigest, proof.caseDigest, proof.failuresDigest, proof.commandDigest].every(
        (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value),
      )
    )
      throw new Error('Invalid regression proof')
    const { digest, ...content } = revision
    if (codingDigest(JSON.stringify(content)) !== digest)
      throw new Error('Regression proof is not bound to this revision')
  }
}
