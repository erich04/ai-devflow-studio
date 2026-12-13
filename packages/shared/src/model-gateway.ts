import { isTenantIdentifier } from './tenant-security'
import { isValidTraceId } from './distributed-trace'
import { executionChoice, executionRecord, executionInteger } from './execution-job'

export type ModelCapability = { providerId: 'deepseek' | 'openai'; model: string }
export type GatewayRoute = ModelCapability & {
  choice: 'primary' | 'fallback'
  probe: boolean
  timeoutMs: number
  notSentRetries: number
}
export type GatewayPolicy = {
  orgId: string
  providerId: ModelCapability['providerId']
  primaryModel: string
  fallbackModel: string | null
  failureThreshold: number
  cooldownMs: number
  timeoutMs: number
  notSentRetries: number
}
export const gatewayOutcomes = ['ok', 'unavailable', 'timeout', 'throttled', 'invalid_response', 'ignored'] as const
export type GatewayOutcome = (typeof gatewayOutcomes)[number]

function check(value: unknown): asserts value {
  if (!value) throw Error('Invalid gateway policy or route')
}
function fields(value: unknown, keys: string[]) {
  const data = executionRecord(value)
  check(Object.keys(data).length === keys.length && keys.every((k) => Object.hasOwn(data, k)))
  return data
}
function limits({ timeoutMs, notSentRetries }: Record<string, unknown>) {
  check(typeof timeoutMs === 'number' && Number.isInteger(timeoutMs) && timeoutMs >= 250 && timeoutMs <= 30000)
  check(typeof notSentRetries === 'number' && [0, 1, 2].includes(notSentRetries))
  return { timeoutMs, notSentRetries }
}
function modelName(model: unknown) {
  check(
    typeof model === 'string' &&
      model.length <= 100 &&
      /^[a-zA-Z0-9_:/.-]+$/.test(model) &&
      model.split('/').every((part) => isValidTraceId(part.replaceAll(':', '_'))),
  )
  return model
}
export function parseModelCapability(value: unknown): ModelCapability {
  const { model, providerId } = fields(value, ['model', 'providerId'])
  return {
    model: modelName(model),
    providerId: executionChoice(providerId, ['deepseek', 'openai'] as const, 'providerId'),
  }
}

// Route alternatives must be priced and support the same tool and history protocol.
function supportsFallback(provider: string, model: string) {
  return provider === 'deepseek' && ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash'].includes(model)
}
export function parseGatewayPolicy(value: unknown): GatewayPolicy {
  const p = fields(value, [
    'orgId',
    'providerId',
    'primaryModel',
    'fallbackModel',
    'failureThreshold',
    'cooldownMs',
    'timeoutMs',
    'notSentRetries',
  ])
  const { orgId, cooldownMs } = p
  check(isTenantIdentifier(orgId))
  const { model: primaryModel, providerId } = parseModelCapability({ model: p.primaryModel, providerId: p.providerId })
  const fallbackModel = p.fallbackModel === null ? null : modelName(p.fallbackModel)
  check(providerId !== 'deepseek' || supportsFallback(providerId, primaryModel))
  if (fallbackModel) check(fallbackModel !== primaryModel && supportsFallback(providerId, fallbackModel))
  const failureThreshold = executionInteger(p.failureThreshold, 'failureThreshold', 20)
  check(typeof cooldownMs === 'number' && Number.isInteger(cooldownMs) && cooldownMs >= 500 && cooldownMs <= 600000)
  return { orgId, providerId, primaryModel, fallbackModel, failureThreshold, cooldownMs, ...limits(p) }
}
export function parseGatewayRoute(value: unknown, request: { providerId: string; model: string }): GatewayRoute {
  const r = fields(value, ['providerId', 'model', 'choice', 'probe', 'timeoutMs', 'notSentRetries'])
  const { providerId, model } = parseModelCapability({ providerId: r.providerId, model: r.model })
  const choice = executionChoice(r.choice, ['primary', 'fallback'] as const, 'route')
  const probe = r.probe
  check(typeof probe === 'boolean' && providerId === request.providerId)
  if (choice === 'primary') check(model === request.model)
  else
    check(model !== request.model && supportsFallback(providerId, request.model) && supportsFallback(providerId, model))
  return { providerId, model, choice, probe, ...limits(r) }
}
