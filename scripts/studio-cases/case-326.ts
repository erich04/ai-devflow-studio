import type { StudioCase } from './definition'
export const issue326: StudioCase = {
  issue: 326,
  path: 'packages/shared/src/provider-recovery.ts',
  objective:
    'Classify direct transport failures and safe human recovery for stage diagnostics. Match exact string codes only: provider_timeout maps to timeout; connection_failed, connection_reset, tls_failure, dns_failure and proxy_failure map to network_error. Return undefined for all other codes. Use manual_retry ONLY if deliveryState is not_sent, billingState is not_incurred and retryable is strict true. For that same delivery and billing pair use check_configuration if retryable is not true. Otherwise use reconcile_first even when one field is unknown, missing or inconsistent. Ignore sanitizedCause, prior hints, free text and unrelated fields. Return only code and action. Do not mutate inputs.',
  baseline:
    "export type ProviderSignal = {\n  code: string\n  deliveryState: string\n  billingState: string\n  retryable: boolean\n}\nexport type TransportRecovery = {\n  code: 'network_error' | 'timeout'\n  action: 'manual_retry' | 'check_configuration' | 'reconcile_first'\n}\n// Advisory only. Callers may persist this exact pair and nothing else from the transport.\nexport function transportRecovery(signal: ProviderSignal): TransportRecovery | undefined {\n  return undefined\n}\n",
  setup: `const s={deliveryState:'not_sent',billingState:'not_incurred',retryable:true,code:'connection_failed'}
const ask=v=>m.transportRecovery(Object.freeze({...s,...v}))`,
  checks: [
    [
      'direct',
      `ask({sanitizedCause:'reset_before_tls_handshake',failureDetails:{code:'input_limit'},secret:'not returned'})`,
      { code: 'network_error', action: 'manual_retry' },
    ],
    [
      'exact',
      `['connection_failed','connection_reset','dns_failure','tls_failure','proxy_failure'].map(code=>ask({code}).code)`,
      Array(5).fill('network_error'),
    ],
    [
      'timeout',
      `ask({code:'provider_timeout',deliveryState:'possibly_delivered'})`,
      { code: 'timeout', action: 'reconcile_first' },
    ],
    [
      'conflict',
      `['unknown','confirmed',null,undefined].map(billingState=>ask({billingState}).action)`,
      Array(4).fill('reconcile_first'),
    ],
    [
      'state',
      `['possibly_delivered','response_received','unknown',undefined].map(deliveryState=>ask({deliveryState,retryable:false}).action)`,
      Array(4).fill('reconcile_first'),
    ],
    ['strict', `[false,null,'true',1].map(retryable=>ask({retryable}).action)`, Array(4).fill('check_configuration')],
    [
      'fallback',
      `['http_429','unknown_provider_failure','cancelled_by_user','connection_failed ','__proto__','toString', ['tls_failure'], null].every(code=>ask({code})===undefined)`,
      true,
    ],
  ],
}
