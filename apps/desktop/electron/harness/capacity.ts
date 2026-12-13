import { isDeepStrictEqual } from 'node:util'
import {
  MODEL_INPUT_BYTES,
  measurePromptSections,
  type AgentProvider,
  type NativeConversationRequest,
  type ResolvedRequestPolicy,
} from '@ai-devflow/shared'
import { estimateV4Chat } from '../deepseek-v4-chat'

type Provider = Pick<AgentProvider, 'id' | 'model' | 'resolveRequestPolicy' | 'serializeNativeRequest'>
const safetyTokens = 8000
type GenericReason = 'meter-unavailable' | 'unverified-model'
type Measurement = { tokens: number } & (
  | { measurement: 'generic-estimate-v1'; fallbackReason: GenericReason }
  | {
      measurement: 'deepseek-v4-bpe-estimate' | 'deepseek-v4.1-bpe-estimate'
      contentTokens: number
      protocolTokens: number
      schemaTokens: number
    }
)
type CapacityBase = Measurement & {
  windowSource: ResolvedRequestPolicy['capability'] | 'fallback'
  windowTokens: number
  outputTokens: number
  bytes: number
  payloadLimit: number | null
  remainingCalls: number | null
  remainingBytes: number | null
}

function estimate(wire: string, model: string, policy?: ResolvedRequestPolicy): Measurement {
  const encoding =
    policy?.capability !== 'deepseek-2026-10-10'
      ? undefined
      : model === 'deepseek-flash'
        ? 'v4.1'
        : ['deepseek-v4-flash', 'deepseek-v4-pro'].includes(model)
          ? 'v4'
          : undefined
  if (encoding) {
    try {
      return {
        measurement: encoding === 'v4.1' ? 'deepseek-v4.1-bpe-estimate' : 'deepseek-v4-bpe-estimate',
        ...estimateV4Chat(wire, encoding),
      }
    } catch {
      // Missing data, unknown request shape and unsupported content fail over explicitly.
    }
  }
  // Do not infer a model family from a compatible server's self-reported name.
  const measured = measurePromptSections([{ id: 'wire', content: wire, required: true, kind: 'current' }], {
    provider: 'generic',
  })
  return {
    tokens: measured.tokens,
    measurement: 'generic-estimate-v1',
    fallbackReason: encoding ? 'meter-unavailable' : 'unverified-model',
  }
}

function derive(base: CapacityBase) {
  const { tokens, windowTokens, outputTokens, bytes, payloadLimit, remainingCalls, remainingBytes } = base
  const inputBudget = Math.max(0, windowTokens - outputTokens - safetyTokens)
  const softThreshold = Math.ceil(inputBudget * 0.8)
  const tokenPressure = !inputBudget || tokens > inputBudget ? 'hard' : tokens >= softThreshold ? 'soft' : 'normal'
  const payloadSource =
    payloadLimit === null ? 'unspecified' : payloadLimit === MODEL_INPUT_BYTES ? 'client-guard' : 'configured'
  const blockedBy =
    remainingCalls === 0
      ? 'task_calls'
      : payloadLimit !== null && bytes > payloadLimit
        ? 'payload_bytes'
        : remainingBytes !== null && bytes > remainingBytes
          ? 'task_bytes'
          : tokenPressure === 'hard'
            ? 'token_window'
            : null
  return { ...base, safetyTokens, inputBudget, softThreshold, tokenPressure, payloadSource, blockedBy } as const
}
export type CodingCapacityEvidence = ReturnType<typeof derive>

/** Native coding only. Admission uses the policy applied by the serializer, including rollout caps. */
export function codingRequestBudget(
  provider: Provider,
  request: NativeConversationRequest,
  serialized?: string,
): CodingCapacityEvidence {
  const policy = provider.resolveRequestPolicy?.(request)
  const wire =
    serialized ??
    provider.serializeNativeRequest?.(request) ??
    JSON.stringify({
      messages: [{ role: 'system', content: request.systemPrompt }, ...request.messages],
      tools: request.tools,
    })
  const snapshot = policy?.dispatchRemaining
  const remaining = snapshot && natural(snapshot.bytes) && natural(snapshot.calls) ? snapshot : undefined
  const evidence = derive({
    ...estimate(wire, provider.model, policy),
    windowSource: policy?.capability ?? 'fallback',
    windowTokens: policy?.contextTokens ?? 128000,
    outputTokens: policy?.maxOutputTokens ?? request.maxOutputTokens ?? 8192,
    bytes: Buffer.byteLength(wire),
    payloadLimit: policy?.maxInputBytes ?? null,
    remainingBytes: remaining?.bytes ?? null,
    remainingCalls: remaining?.calls ?? null,
  })
  validateCapacityEvidence(evidence)
  return evidence
}

const natural = (v: number) => Number.isSafeInteger(v) && v >= 0
function invalid(): never {
  throw new Error('Invalid coding capacity evidence')
}

/** Rebuild diagnostics from bounded counters. Reject injected fields and inconsistent saved decisions. */
export function validateCapacityEvidence(value: CodingCapacityEvidence) {
  if (!value || typeof value !== 'object') return invalid()
  const {
    tokens,
    measurement,
    windowSource,
    windowTokens,
    outputTokens,
    bytes,
    payloadLimit,
    remainingBytes,
    remainingCalls,
  } = value
  if (
    ![tokens, windowTokens, outputTokens, bytes].every(natural) ||
    !windowTokens ||
    !outputTokens ||
    !['deepseek-2026-10-10', 'compatible-unverified', 'fallback'].includes(windowSource) ||
    (payloadLimit !== null && !natural(payloadLimit)) ||
    (remainingBytes === null) !== (remainingCalls === null) ||
    (remainingBytes !== null && !natural(remainingBytes)) ||
    (remainingCalls !== null && !natural(remainingCalls))
  )
    return invalid()
  let measured: Measurement
  if (measurement === 'generic-estimate-v1') {
    const { fallbackReason } = value
    if (!['unverified-model', 'meter-unavailable'].includes(fallbackReason)) return invalid()
    measured = { tokens, measurement, fallbackReason }
  } else {
    const { contentTokens, schemaTokens, protocolTokens } = value
    if (
      windowSource !== 'deepseek-2026-10-10' ||
      !['deepseek-v4.1-bpe-estimate', 'deepseek-v4-bpe-estimate'].includes(measurement) ||
      ![contentTokens, schemaTokens, protocolTokens].every(natural) ||
      tokens !== contentTokens + schemaTokens + protocolTokens
    )
      return invalid()
    measured = { tokens, measurement, contentTokens, schemaTokens, protocolTokens }
  }
  const expected = derive({
    ...measured,
    windowSource,
    windowTokens,
    outputTokens,
    bytes,
    payloadLimit,
    remainingBytes,
    remainingCalls,
  })
  if (!isDeepStrictEqual(expected, value)) return invalid()
}

export class CodingCapacityError extends Error {
  constructor(readonly evidence: CodingCapacityEvidence) {
    super(
      'Complete required coding context exceeds provider capacity (' +
        evidence.blockedBy +
        ', tokens ' +
        evidence.tokens +
        '/' +
        evidence.inputBudget +
        ', bytes ' +
        evidence.bytes +
        '/' +
        (evidence.payloadLimit ?? 'unspecified') +
        ', task bytes ' +
        (evidence.remainingBytes ?? 'unspecified') +
        '); no model call was sent',
    )
  }
}

export function assertCodingCapacity(budget: CodingCapacityEvidence) {
  if (budget.blockedBy) throw new CodingCapacityError(budget)
}
