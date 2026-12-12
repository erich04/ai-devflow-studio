import {
  acceptanceArguments, acceptanceText, compileNodeAcceptancePlan, digestExecutionJson, executionIdentifier,
  executionRecord, inspectHighConfidenceOutboundSecrets, nodeAcceptanceTarget, redactSensitiveText,
} from '@ai-devflow/shared'
import { observeAcceptanceBaseline } from './acceptance-verification'

type Intent = { id: string; requirement: string; kind: 'change' | 'regression' }
type Example = { argv: string[]; after: string }
export type ExampleProposer = (prompt: { contract: string; criteria: Intent[] }) => Promise<unknown>

function exact(input: unknown, fields: string[]) {
  const item = executionRecord(input)
  if (Object.keys(item).some(key => !fields.includes(key))) throw new Error('Unexpected test brief field')
  return item
}

function publicText(value: unknown, max: number) {
  const text = acceptanceText(value, max)
  if (redactSensitiveText(text).redacted || inspectHighConfidenceOutboundSecrets(text).matchCount) {
    throw new Error('Remove sensitive values and local paths from test data')
  }
  return text
}

/** The proposer never receives source bytes, baseline stdout or the locally
 * supplied regression examples. Its only authority is to suggest missing cases.
 */
export async function proposeNodeExamples(value: unknown, suggest?: ExampleProposer) {
  const input = exact(value, ['version', 'entry', 'files', 'contract', 'criteria'])
  if (input.version !== 1 || !Array.isArray(input.criteria) || !input.criteria.length || input.criteria.length > 12)
    throw new Error('Invalid test brief')
  const target = nodeAcceptanceTarget(input)
  const contract = publicText(input.contract, 4096).trim()
  if (!contract) throw new Error('Describe the CLI input and output contract')
  const inputs = new Set<string>()
  function parseExamples(value: unknown) {
    if (!Array.isArray(value) || !value.length || value.length > 24) throw new Error('Expected example inputs')
    return value.map(row => {
      const item = exact(row, ['argv', 'after'])
      const argv = acceptanceArguments(item.argv).map(arg => publicText(arg, 2048))
      const key = JSON.stringify(argv)
      if (inputs.size >= 24 || inputs.has(key)) throw new Error('Duplicate or excessive examples')
      inputs.add(key)
      return { argv, after: publicText(item.after, 8192) }
    })
  }
  const ids = new Set<string>()
  const examples = new Map<string, Example[]>()
  const intents: Intent[] = input.criteria.map(raw => {
    const row = exact(raw, ['id', 'requirement', 'kind', 'examples'])
    const id = publicText(executionIdentifier(row.id, 'criterion'), 60)
    const requirement = publicText(row.requirement, 2048).trim()
    if (!requirement || ids.has(id) || (row.kind !== 'change' && row.kind !== 'regression'))
      throw new Error('Invalid test brief criterion')
    ids.add(id)
    if (row.examples !== undefined) examples.set(id, parseExamples(row.examples))
    return { id, requirement, kind: row.kind }
  })
  if (!intents.some(row => row.kind === 'change')) throw new Error('At least one change is required')
  const missing = intents.filter(row => !examples.has(row.id))
  if (missing.length) {
    if (!suggest) throw new Error('Supply examples or explicitly enable a proposer')
    if (inputs.size + missing.length > 24) throw new Error('Too many examples')
    const proposal = exact(await suggest({ contract, criteria: structuredClone(missing) }), ['criteria'])
    if (!Array.isArray(proposal.criteria) || proposal.criteria.length !== missing.length)
      throw new Error('Proposal must cover each missing criterion once')
    for (const raw of proposal.criteria) {
      const item = exact(raw, ['id', 'examples'])
      const id = executionIdentifier(item.id, 'criterion')
      if (!ids.has(id) || examples.has(id)) throw new Error('Unexpected or duplicate proposal')
      examples.set(id, parseExamples(item.examples))
    }
  }
  return { ...target, criteria: intents.map(row => ({ ...row, examples: examples.get(row.id)! })) }
}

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
      const before = publicText(outputs[cursor++], 8192)
      if ((before === after) !== (kind === 'regression'))
        throw new Error(id + '.' + (index + 1) + ' does not demonstrate the requested ' + kind + ' against this baseline')
      return { argv, before, after }
    }),
  })) }
  if (Buffer.byteLength(JSON.stringify(draft, null, 2) + '\n') > 256 * 1024) throw new Error('Oversized acceptance draft')
  const plan = compileNodeAcceptancePlan(draft)
  return { draft, baseCommitSha, baselineDigest, image, planDigest: await digestExecutionJson(draft),
    cases: plan.cases.map(({ id, kind }) => ({ id, kind })) }
}
