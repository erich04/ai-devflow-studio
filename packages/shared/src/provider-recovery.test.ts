import { expect, it } from 'vitest'
import { AgentProviderRequestError, describeAgentProviderFailure } from './agent-review'
import {
  describeStageAgentFailure,
  providerFailureDetails,
  sanitizeStageAgentFailureDetails,
  stageAgentFailureDetails,
} from './stage-agent-failure'
import { transportRecovery } from './provider-recovery'

type FailureInput = ConstructorParameters<typeof AgentProviderRequestError>[0]
const make = (overrides: Partial<FailureInput> = {}) =>
  new AgentProviderRequestError({
    code: 'connection_failed',
    retryable: true,
    sanitizedCause: 'reset_before_tls_handshake',
    deliveryState: 'not_sent',
    billingState: 'not_incurred',
    ...overrides,
  })
it.each([
  ['connection_failed', 'not_sent', 'not_incurred', true, 'network_error', 'manual_retry', '请求没有发出'],
  ['dns_failure', 'not_sent', 'not_incurred', false, 'network_error', 'check_configuration', '检查连接配置'],
  ['provider_timeout', 'possibly_delivered', 'unknown', true, 'timeout', 'reconcile_first', '先核对'],
  ['connection_reset', 'response_received', 'confirmed', true, 'network_error', 'reconcile_first', '先核对'],
  ['tls_failure', 'not_sent', 'confirmed', false, 'network_error', 'reconcile_first', '先核对'],
  ['proxy_failure', 'not_sent', 'unknown', true, 'network_error', 'reconcile_first', '先核对'],
] as const)(
  'records a single safe response to %s (%s / %s)',
  (code, deliveryState, billingState, retryable, classification, action, hint) => {
    const prior = stageAgentFailureDetails('input_limit', 'provider', {
      relayRequestId: 'a'.repeat(32) + ':4',
      cleanupFailures: ['relay_close'],
    })
    const error = make({ code, deliveryState, billingState, retryable, failureDetails: prior })
    const details = providerFailureDetails(error)
    expect(details).toMatchObject({
      code: classification,
      recovery: action,
      relayRequestId: prior.relayRequestId,
      cleanupFailures: ['relay_close'],
    })
    expect(sanitizeStageAgentFailureDetails({ ...details, hint: 'PRIVATE' })).toEqual(details)
    const descriptions = [describeAgentProviderFailure(error), describeStageAgentFailure(details), details.hint]
    for (const text of descriptions) {
      expect(text).toContain(hint)
      expect(text).not.toMatch(/缩小输入|PRIVATE/)
      if (action === 'reconcile_first') expect(text).not.toMatch(/不产生费用|请求没有发出|手动重试/)
    }
  },
)
it('preserves explicit accounting, runtime and budget evidence and ignores unsafe legacy advice', () => {
  const relay = stageAgentFailureDetails('settlement_sync_failed', 'budget_relay')
  expect(providerFailureDetails(make({ failureDetails: relay }))).toEqual(relay)
  expect(sanitizeStageAgentFailureDetails({ ...relay, recovery: 'manual_retry' })).toEqual(relay)
  const old = stageAgentFailureDetails('network_error', 'provider')
  expect(sanitizeStageAgentFailureDetails({ ...old, recovery: '__proto__' })).toEqual(old)
  expect(transportRecovery(undefined as unknown as FailureInput)).toBeUndefined()
  expect(
    providerFailureDetails(make({ code: 'invalid_model_output', sanitizedCause: 'input_capacity_exceeded' })),
  ).toMatchObject({ code: 'input_limit' })
})
it('does not derive input limits from hint text on an identified transport error', () => {
  expect(providerFailureDetails(make({ sanitizedCause: 'input_capacity_exceeded' }))).toMatchObject({
    code: 'network_error',
  })
  expect(describeAgentProviderFailure(make({ billingState: 'unknown' }))).toContain('先核对')
})
