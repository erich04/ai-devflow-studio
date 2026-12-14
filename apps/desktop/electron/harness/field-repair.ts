import type { NativeConversationRequest } from '@ai-devflow/shared'
import { InvalidFixtureDraft } from '../native-coding-fixture-cases'
import { amendmentSchema, type Variation, type Variations } from './case-amendment'
import { uniqueFieldIssue, type FixtureInputContract } from './fixture-inputs'

export type FieldRepairInput = {
  scenario: string
  baseline: string
  property: string
  real: string
  alias: string
}

// Use this round only when every scenario is the same private author's
// eligible variation and has exactly one repairable input mismatch.
export function fieldRepair(
  contracts: FixtureInputContract[],
  pending: string[],
  previous: Variations,
  feedback: string,
) {
  if (!pending.length || pending.length > 8 || previous.size !== pending.length) return
  const inputs: FieldRepairInput[] = []
  for (const scenario of pending) {
    const old = previous.get(scenario)
    if (!old || !/^s[1-9]\d*$/u.test(scenario)) return
    const inserts = typeof old.append === 'string' ? [old.append] : old.edits.map((e) => e.insert)
    const issue = uniqueFieldIssue(contracts, inserts, scenario, feedback)
    if (!issue) return
    inputs.push({ scenario, baseline: old.baseline, ...issue })
  }
  const request: Pick<NativeConversationRequest, 'systemPrompt' | 'messages' | 'tools'> = {
    systemPrompt:
      'Correct one mistaken field in each of your previous private test inputs. The host rechecked the public type. For each record, amend.before must be the unrecognized field name and amend.after must be the missing required field name. Copy only those identifier values, without punctuation. Do not change the baseline or resubmit the rest of the test. Call submit_fixture_cases once for all listed scenarios.',
    messages: [
      {
        role: 'user',
        content: JSON.stringify({
          fieldRepairs: inputs.map(({ scenario, baseline, property, real, alias }) => ({
            scenario,
            baseline,
            property,
            unrecognizedField: alias,
            missingRequiredField: real,
          })),
        }),
      },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'submit_fixture_cases',
          description: 'Correct the specified key only. The host keeps the previous test and reruns all checks.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['cases'],
            properties: {
              cases: {
                type: 'array',
                minItems: pending.length,
                maxItems: pending.length,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['scenario', 'baseline', 'amend'],
                  properties: {
                    scenario: { type: 'string', enum: pending },
                    baseline: { type: 'string', enum: ['pass', 'fail'] },
                    amend: amendmentSchema,
                  },
                },
              },
            },
          },
        },
      },
    ],
  }
  return { inputs, request }
}

// A short request never grants the ability to rewrite the test wholesale.
export function checkFieldRepair(fields: FieldRepairInput[] | undefined, item: Variation) {
  if (!fields) return
  const allowed = fields.find((f) => f.scenario === item.scenario)
  const change = item.amend as { before?: unknown; after?: unknown } | undefined
  if (
    !allowed ||
    item.baseline !== allowed.baseline ||
    Object.keys(item).some((k) => !['scenario', 'baseline', 'amend'].includes(k)) ||
    !(
      (change?.before === allowed.alias && change.after === allowed.real) ||
      (change?.before === allowed.alias + ':' && change.after === allowed.real + ':')
    )
  )
    throw new InvalidFixtureDraft(
      'Only the indicated input key can change in this correction. Return to the full variation for other edits.',
    )
}
