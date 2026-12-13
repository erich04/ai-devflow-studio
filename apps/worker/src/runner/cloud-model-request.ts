import { setTimeout as wait } from 'node:timers/promises'
import { randomInt } from 'node:crypto'
import {
  parseOpenAiCompatibleProviderUsage,
  executionRecord,
  DEVFLOW_TRACE_HEADER,
  parseGatewayRoute,
  requestInputTokenBound,
  REQUEST_TEMPLATE_TOKEN_MARGIN,
  type ModelCallSettlement,
  type GatewayOutcome,
  type GatewayRoute,
  type ModelCallQuote,
} from '@ai-devflow/shared'
import type { TaskExecutionContext } from './job-runner'
import { CloudBudgetError, settleCloudModelCall, type CloudBudgetClient } from './cloud-budget'
import { DeliveryError } from './verified-delivery'
import { EGRESS_DELIVERY_HEADER } from '../proxy/egress-credential-proxy'
import type { RunTrace } from './run-trace'
import type { CloudModelProvider } from './cloud-native-executor'

async function responseJson(response: Response) {
  const parts: Uint8Array[] = []
  let size = 0
  if (!response.body) {
    throw new Error('Model request failed (' + response.status + ')')
  }
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 512 * 1024) {
        await reader.cancel()
        throw new Error('Model response exceeds size limit')
      }
      parts.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return executionRecord(JSON.parse(Buffer.concat(parts).toString('utf8')))
}

function modelUsage(value: unknown, provider: CloudModelProvider) {
  if (value == null) return undefined
  const stats = executionRecord(value)
  // Some compatible endpoints report just the hit count. It is a subset of prompt_tokens.
  if (
    typeof stats.prompt_cache_hit_tokens === 'number' &&
    typeof stats.prompt_tokens === 'number' &&
    stats.prompt_cache_miss_tokens === undefined
  )
    return parseOpenAiCompatibleProviderUsage(
      { ...stats, prompt_cache_miss_tokens: stats.prompt_tokens - stats.prompt_cache_hit_tokens },
      { providerId: provider },
    )
  return parseOpenAiCompatibleProviderUsage(stats, { providerId: provider })
}

export type ModelUsage = ReturnType<typeof modelUsage>

export class ContextRejected extends Error {
  constructor(readonly usage: ModelUsage) {
    super('Model context rejected')
  }
}

export const maxOutputTokens = 8192
export const maxWireBytes = 2 * 1024 * 1024
// Preserve the full byte-based reservation, including the template margin, within parseModelCallQuote's cap.
export const maxBudgetedOpenAiBytes = 2_000_000 - REQUEST_TEMPLATE_TOKEN_MARGIN

class RetryPermitted extends Error {
  constructor(
    readonly problem: DeliveryError,
    readonly retries: number,
  ) {
    super(problem.message)
  }
}

/** An admitted attempt is always settled before another reservation, even on abort.
 * Only the local credential proxy can attest that no request reached a provider. */
export async function callModel(
  ctx: TaskExecutionContext,
  provider: CloudModelProvider,
  model: string,
  body: string,
  trace: RunTrace,
  budget: CloudBudgetClient | undefined,
) {
  let limit = 2
  for (let retry = 0; ; retry++) {
    if (retry > 0) ctx.signal.throwIfAborted()
    try {
      return await attempt(ctx, provider, model, body, trace, budget)
    } catch (error) {
      if (!(error instanceof RetryPermitted)) throw error
      limit = Math.min(limit, error.retries)
      if (retry >= limit) throw error.problem
      const base = 100 * 2 ** retry
      await trace.step('model_backoff', () => wait(base + randomInt(base), undefined, { signal: ctx.signal }))
    }
  }
}

async function admit(
  budget: CloudBudgetClient,
  quote: ModelCallQuote,
  trace: RunTrace,
  settlement: ModelCallSettlement,
) {
  let admission
  try {
    admission = await trace.step(
      'model_route',
      () => budget.reserve(quote),
      (a) => a?.accepted === true && !a.decision?.blocksRun,
    )
    if (admission?.accepted && admission.route !== undefined) {
      if (
        admission.decision?.blocksRun ||
        admission.gatewayBlock ||
        (admission.orgQuota && admission.orgQuota.reason !== 'allowed')
      )
        throw new Error('Contradictory route admission')
      return parseGatewayRoute(admission.route, quote)
    }
  } catch (error) {
    // Admission may have committed before its response was lost. Nothing reached the model.
    try {
      await settleCloudModelCall(budget, settlement)
    } catch (cleanupError) {
      throw new CloudBudgetError('BUDGET_BLOCKED', cleanupError, settlement)
    }
    throw new CloudBudgetError('BUDGET_BLOCKED', error)
  }
  if (admission?.gatewayBlock)
    throw new DeliveryError('MODEL_CIRCUIT_OPEN', 'All approved model routes are unavailable')
  if (admission?.orgQuota && admission.orgQuota.reason !== 'allowed') throw new CloudBudgetError('ORG_QUOTA_BLOCKED')
  if (admission?.accepted !== true || admission.decision?.blocksRun) throw new CloudBudgetError('BUDGET_BLOCKED')
  return undefined
}

function matchesRoute(route: GatewayRoute, reported: unknown) {
  if (reported === route.model) return true
  if (typeof reported !== 'string') return false
  if (route.providerId === 'deepseek')
    return [reported, route.model].every((name) => ['deepseek-flash', 'deepseek-v4-flash'].includes(name))
  return reported.startsWith(route.model + '-') && /^\d{4}-\d{2}-\d{2}$/.test(reported.slice(route.model.length + 1))
}

function statusOutcome(status: number): GatewayOutcome {
  if (status === 429) return 'throttled'
  if (status === 408 || status === 504) return 'timeout'
  return status >= 500 ? 'unavailable' : 'ignored'
}

async function attempt(
  ctx: TaskExecutionContext,
  provider: CloudModelProvider,
  model: string,
  body: string,
  trace: RunTrace,
  budget: CloudBudgetClient | undefined,
) {
  const id = crypto.randomUUID(),
    projectId = ctx.job.projectId
  const settlement: ModelCallSettlement = { id, projectId, state: 'not_sent' }
  const deepseek = provider === 'deepseek'
  const route: GatewayRoute | undefined =
    budget &&
    (await admit(
      budget,
      {
        id,
        projectId,
        model,
        providerId: provider,
        createdAt: new Date().toISOString(),
        billingProvider: deepseek ? 'deepseek' : 'openai_compatible',
        maxOutputTokens,
        inputTokens: deepseek ? requestInputTokenBound(body) : Buffer.byteLength(body) + REQUEST_TEMPLATE_TOKEN_MARGIN,
        ...(deepseek && { boundBasis: 'deepseek-request-bytes-v1' }),
      },
      trace,
      settlement,
    ))
  let outcome: GatewayOutcome = 'ignored'
  const timeout = route && AbortSignal.timeout(route.timeoutMs)
  const signal = timeout ? AbortSignal.any([ctx.signal, timeout]) : ctx.signal
  trace.enter('model_io')
  try {
    if (route?.choice === 'fallback') {
      body = JSON.stringify({ ...executionRecord(JSON.parse(body)), model: route.model })
      if (Buffer.byteLength(body) > maxWireBytes)
        throw new DeliveryError('MODEL_NOT_SENT', 'Fallback request exceeds transport limit')
    }
    const url = new URL('/v1/llm/' + provider + '/chat/completions', ctx.proxyUrl)
    const request = new Request(url, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-devflow-run-token': ctx.runToken,
        [DEVFLOW_TRACE_HEADER]: trace.traceId,
      },
      body,
    })
    signal.throwIfAborted()
    settlement.state = 'failed'
    outcome = 'unavailable'
    const response = await fetch(request)
    const undelivered = !response.ok && response.headers.get(EGRESS_DELIVERY_HEADER) === 'not_sent'
    if (undelivered) settlement.state = 'not_sent'
    outcome = undelivered ? 'ignored' : response.ok ? 'invalid_response' : statusOutcome(response.status)
    const result = await responseJson(response)
    if (route && response.ok && result.model !== undefined && !matchesRoute(route, result.model)) {
      // Never apply units returned by a substituted tier to the admitted tariff.
      // Leave the cost unknown for reconciliation, even on a valid-looking answer.
      throw new DeliveryError('MODEL_ID_MISMATCH', 'Response did not match the approved model')
    }
    const usage = modelUsage(result.usage, provider)
    if (usage) {
      settlement.state = 'failed'
      settlement.usage = {
        ...usage,
        usageCompleteness: usage.inputTokens !== undefined && usage.outputTokens !== undefined ? 'final' : 'partial',
      }
    }
    if (!response.ok) {
      const detail = result.error
      if (
        (response.status === 400 || response.status === 413) &&
        detail &&
        typeof detail === 'object' &&
        (('code' in detail && detail.code === 'context_length_exceeded') ||
          ('type' in detail && detail.type === 'context_length_exceeded'))
      )
        throw new ContextRejected(usage)
      const blocked = settlement.state === 'not_sent'
      const allowed = [
        'ssrf_dns_blocked',
        'ssrf_host_blocked',
        'credential_unavailable',
        'invalid_run_token',
        'scope_denied',
        'host_denied',
        'route_denied',
        'body_too_large',
        'request_aborted',
      ]
      const reason = blocked && typeof detail === 'string' && allowed.includes(detail) ? detail : 'request_failed'
      const problem = new DeliveryError(
        blocked ? 'MODEL_NOT_SENT' : 'MODEL_REQUEST_FAILED',
        'Model request failed (' + response.status + ')',
        { httpStatus: response.status, reason },
      )
      if (
        route &&
        blocked &&
        response.status >= 500 &&
        ['credential_unavailable', 'request_aborted'].includes(reason) &&
        result.usage === undefined
      )
        throw new RetryPermitted(problem, route.notSentRetries)
      throw problem
    }
    settlement.state = 'completed'
    if (Array.isArray(result.choices) && result.choices[0]?.message?.role === 'assistant') outcome = 'ok'
    return { result, usage, model: route?.model ?? model }
  } catch (error) {
    if (ctx.signal.aborted) outcome = 'ignored'
    else if (timeout?.aborted && settlement.state !== 'not_sent') {
      outcome = 'timeout'
      throw new DeliveryError('MODEL_RESPONSE_TIMEOUT', 'Model response timed out')
    }
    throw error
  } finally {
    if (route) trace.routed(route, outcome)
    trace.enter('active_execution', outcome === 'ok' ? 'ok' : 'error')
    if (budget) await settleCloudModelCall(budget, settlement, route ? outcome : undefined)
  }
}
