export type ProviderSignal = {
  code: string
  deliveryState: string
  billingState: string
  retryable: boolean
}
export type TransportRecovery = {
  code: 'network_error' | 'timeout'
  action: 'manual_retry' | 'check_configuration' | 'reconcile_first'
}
// Advisory only. Callers may persist this exact pair and nothing else from the transport.
export function transportRecovery(signal: ProviderSignal): TransportRecovery | undefined {
  if (!signal) return
  const code = classifyCode(signal.code)
  if (code === undefined) return undefined
  return { code, action: selectAction(signal) }
}

function classifyCode(code: string): TransportRecovery['code'] | undefined {
  switch (code) {
    case 'provider_timeout':
      return 'timeout'
    case 'connection_failed':
    case 'connection_reset':
    case 'tls_failure':
    case 'dns_failure':
    case 'proxy_failure':
      return 'network_error'
    default:
      return undefined
  }
}

function selectAction(signal: ProviderSignal): TransportRecovery['action'] {
  const safeDelivery = signal.deliveryState === 'not_sent' && signal.billingState === 'not_incurred'
  if (!safeDelivery) return 'reconcile_first'
  return signal.retryable === true ? 'manual_retry' : 'check_configuration'
}
