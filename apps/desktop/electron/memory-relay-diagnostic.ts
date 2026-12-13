export const relayReasons = ['budget', 'timeout', 'transport', 'rate_limit', 'upstream', 'format', 'internal'] as const
export type RelayReason = (typeof relayReasons)[number]

const MAX_CHILDREN = 16
const MAX_ERROR_LENGTH = 4096
const MARKER_PATTERN = /\[dfm:([a-z_]+):([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\]/g

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRelayReason(value: string): value is RelayReason {
  return (relayReasons as readonly string[]).includes(value)
}

export function relayReason(code: string | undefined, refused: boolean): RelayReason {
  if (refused) return 'budget'
  switch (code) {
    case 'provider_timeout':
      return 'timeout'
    case 'http_429':
      return 'rate_limit'
    case 'invalid_usage':
    case 'invalid_response_json':
    case 'response_too_large':
      return 'format'
    case 'connection_failed':
    case 'tls_failure':
    case 'dns_failure':
    case 'connection_reset':
      return 'transport'
    case 'http_4xx':
    case 'http_5xx':
      return 'upstream'
    default:
      return 'internal'
  }
}

/** Return one strictly bounded diagnostic marker only. Never return error text. */
export function failedRelayMarker(operation: Record<string, unknown>): string | undefined {
  const messages: string[] = []
  const root = operation['error_message']
  if (operation.status === 'failed' && typeof root === 'string') messages.push(root)
  const children = operation['child_operations']
  if (Array.isArray(children)) {
    if (children.length > MAX_CHILDREN) return undefined
    for (const child of children) {
      if (!isRecord(child)) continue
      if (child['status'] !== 'failed') continue
      const message = child['error_message']
      if (typeof message === 'string') messages.push(message)
    }
  }
  const found = new Set<string>()
  for (const message of messages) {
    if (message.length > MAX_ERROR_LENGTH) return undefined
    for (const match of message.matchAll(MARKER_PATTERN)) {
      const category = match[1]
      if (category === undefined || !isRelayReason(category)) continue
      found.add(match[0])
      if (found.size > 1) return undefined
    }
  }
  if (found.size !== 1) return undefined
  return found.values().next().value
}
