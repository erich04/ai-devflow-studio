import { inspectHighConfidenceOutboundSecrets, redactSensitiveText } from './redaction'
import { executionIdentifier, executionRecord } from './execution-job'
import { acceptanceArguments, acceptanceText, nodeAcceptanceTarget, parseAcceptanceExpectation, type AcceptanceExpectation } from './acceptance-cases'

type Intent = { id: string; requirement: string; kind: 'change' | 'regression'; requiredArgv?: string[][] }
type Example = { argv: string[]; after: AcceptanceExpectation }
export type ExampleProposer = (prompt: { contract: string; criteria: Intent[] }) => Promise<unknown>

function exact(input: unknown, fields: string[]) {
  const item = executionRecord(input)
  if (Object.keys(item).some(key => !fields.includes(key))) throw new Error('Unexpected test brief field')
  return item
}

export function publicAcceptanceText(value: unknown, max: number) {
  const text = acceptanceText(value, max)
  if (redactSensitiveText(text).redacted || inspectHighConfidenceOutboundSecrets(text).matchCount) {
    throw new Error('Remove sensitive values and local paths from test data')
  }
  return text
}

function parseBrief(value: unknown) {
  const input = exact(value, ['version', 'entry', 'files', 'contract', 'criteria'])
  if (input.version !== 1 || !Array.isArray(input.criteria) || !input.criteria.length || input.criteria.length > 12)
    throw new Error('Invalid test brief')
  const target = nodeAcceptanceTarget(input)
  const contract = publicAcceptanceText(input.contract, 4096).trim()
  if (!contract) throw new Error('Describe the CLI input and output contract')
  const inputs = new Set<string>()
  function parseArgv(value: unknown, reserve: boolean) {
    const argv = acceptanceArguments(value).map(arg => publicAcceptanceText(arg, 2048))
    if (reserve) {
      const key = JSON.stringify(argv)
      if (inputs.size >= 24 || inputs.has(key)) throw new Error('Duplicate or excessive examples')
      inputs.add(key)
    }
    return argv
  }
  function parseExamples(value: unknown, required?: string[][]) {
    if (!Array.isArray(value) || !value.length || value.length > 24) throw new Error('Expected example inputs')
    const parsed = value.map(row => {
      const item = exact(row, ['argv', 'after'])
      const argv = parseArgv(item.argv, !required)
      return { argv, after: parseAcceptanceExpectation(item.after, publicAcceptanceText) }
    })
    if (!required) return parsed
    // Inputs were reserved before calling the model. A permutation is fine,
    // but preserve the operator's order so case numbers do not drift.
    const byInput = new Map(parsed.map(item => [JSON.stringify(item.argv), item]))
    if (parsed.length !== required.length) throw new Error('Proposal must cover requiredArgv exactly')
    return required.map(argv => {
      const item = byInput.get(JSON.stringify(argv))
      if (!item) throw new Error('Proposal must cover requiredArgv exactly')
      return item
    })
  }
  const ids = new Set<string>()
  const examples = new Map<string, Example[]>()
  const intents: Intent[] = input.criteria.map(raw => {
    const row = exact(raw, ['id', 'requirement', 'kind', 'examples', 'requiredArgv'])
    const id = publicAcceptanceText(executionIdentifier(row.id, 'criterion'), 60)
    const requirement = publicAcceptanceText(row.requirement, 2048).trim()
    if (!requirement || ids.has(id) || (row.kind !== 'change' && row.kind !== 'regression'))
      throw new Error('Invalid test brief criterion')
    ids.add(id)
    if (row.requiredArgv !== undefined) {
      if (row.examples !== undefined || !Array.isArray(row.requiredArgv) || !row.requiredArgv.length || row.requiredArgv.length > 24)
        throw new Error('Specify either examples or requiredArgv')
      return { id, requirement, kind: row.kind, requiredArgv: row.requiredArgv.map(args => parseArgv(args, true)) }
    }
    if (row.examples !== undefined) examples.set(id, parseExamples(row.examples))
    return { id, requirement, kind: row.kind }
  })
  if (!intents.some(row => row.kind === 'change')) throw new Error('At least one change is required')
  const missing = intents.filter(row => !examples.has(row.id))
  if (inputs.size + missing.filter(row => !row.requiredArgv).length > 24) throw new Error('Too many examples')
  return { contract, target, intents, ids, examples, missing, parseExamples }
}

/** Pure validation for the desktop form. Unspecified examples remain absent
 * until the operator chooses a provider when running the draft command. */
export function compileNodeAcceptanceBrief(value: unknown) {
  const { contract, target, intents, examples } = parseBrief(value)
  return { version: 1, ...target, contract, criteria: intents.map(row => {
    const supplied = examples.get(row.id)
    return supplied ? { ...row, examples: supplied } : row
  }) }
}

/** The proposer never receives source bytes, baseline stdout or the locally
 * supplied examples. Its only authority is to suggest missing cases.
 */
export async function proposeNodeExamples(value: unknown, suggest?: ExampleProposer) {
  const { contract, target, intents, ids, examples, missing, parseExamples } = parseBrief(value)
  if (missing.length) {
    if (!suggest) throw new Error('Supply examples or explicitly enable a proposer')
    const proposal = exact(await suggest({ contract, criteria: structuredClone(missing) }), ['criteria'])
    if (!Array.isArray(proposal.criteria) || proposal.criteria.length !== missing.length)
      throw new Error('Proposal must cover each missing criterion once')
    for (const raw of proposal.criteria) {
      const item = exact(raw, ['id', 'examples'])
      const id = executionIdentifier(item.id, 'criterion')
      if (!ids.has(id) || examples.has(id)) throw new Error('Unexpected or duplicate proposal')
      examples.set(id, parseExamples(item.examples, missing.find(row => row.id === id)?.requiredArgv))
    }
  }
  return { ...target, criteria: intents.map(({ id, requirement, kind }) => ({ id, requirement, kind, examples: examples.get(id)! })) }
}
