import {
  compileNodeAcceptancePlan, digestExecutionJson, proposeNodeExamples, publicAcceptanceText, parseAcceptanceExpectation, sameCliOutcome, type ExampleProposer,
} from '@ai-devflow/shared'
import { observeAcceptanceBaseline } from './acceptance-verification'

export async function draftNodeAcceptance(value: unknown,
  options: { cwd: string; baseCommitSha: string; image: string; signal: AbortSignal }, suggest?: ExampleProposer) {
  const { cwd, baseCommitSha, image, signal } = options
  signal.throwIfAborted()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(baseCommitSha) || !/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/iu.test(image))
    throw new Error('Expected a full base commit and a pinned image')
  const { criteria, entry, files } = await proposeNodeExamples(value, suggest)
  const { outputs, baselineDigest } = await observeAcceptanceBaseline(cwd, baseCommitSha,
    { entry, files }, criteria.flatMap(row => row.examples), { kind: 'container', network: 'none', image }, signal)
  let cursor = 0
  const draft = { version: 1, entry, files, criteria: criteria.map(({ id, requirement, examples, kind }) => ({
    id, requirement, examples: examples.map(({ argv, after }, index) => {
      const before = parseAcceptanceExpectation(outputs[cursor++], publicAcceptanceText)
      if (sameCliOutcome(before, after) !== (kind === 'regression'))
        throw new Error(id + '.' + (index + 1) + ' does not demonstrate the requested ' + kind + ' against this baseline')
      return { argv, before, after }
    }),
  })) }
  if (Buffer.byteLength(JSON.stringify(draft, null, 2) + '\n') > 256 * 1024) throw new Error('Oversized acceptance draft')
  const plan = compileNodeAcceptancePlan(draft)
  return { draft, baseCommitSha, baselineDigest, image, planDigest: await digestExecutionJson(draft),
    cases: plan.cases.map(({ id, kind }) => ({ id, kind })) }
}
