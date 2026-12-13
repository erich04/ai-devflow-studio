import type { StudioCase } from './definition'
export const issue318: StudioCase = {
  issue: 318,
  path: 'apps/desktop/electron/memory-relay-diagnostic.ts',
  objective:
    'Classify a memory relay error safely. refused (budget) overrides all. provider_timeout => timeout, http_429 => rate_limit, http_4xx or http_5xx => upstream, invalid_usage, invalid_response_json or response_too_large => format, connection_failed, tls_failure, dns_failure or connection_reset => transport. Everything else => internal. Implement failedRelayMarker on untrusted Hindsight operation responses. Read only error_message strings on failed root and immediate failed child_operations, bounded to 16 children and 4096 characters per string. Match markers [dfm:CATEGORY:UUID] inside other text, where CATEGORY is a listed reason and UUID is canonical lowercase v4 (variant 8/9/a/b). If exactly one unique valid marker matches (including parent and child duplicates) return that full bracketed marker only. Ambiguous markers or over-limit input return undefined. Never return raw error text, never traverse payload or deeper objects.',
  baseline:
    "export const relayReasons = ['budget','timeout','transport','rate_limit','upstream','format','internal'] as const\nexport type RelayReason = typeof relayReasons[number]\n\nexport function relayReason(code: string | undefined, refused: boolean): RelayReason {\n  return 'internal'\n}\n\n/** Return one strictly bounded diagnostic marker only. Never return error text. */\nexport function failedRelayMarker(operation: Record<string,unknown>): string | undefined {\n  return undefined\n}\n",
  setup: `const mark='[dfm:upstream:8002d481-f8fe-494f-9366-59c3ecad159c]'
const alt=mark.replace('upstream','timeout')
const row=x=>({status:'failed',error_message:x}), scan=m.failedRelayMarker`,
  checks: [
    [
      'classification',
      `['provider_timeout','tls_failure','connection_reset','http_4xx','http_5xx','invalid_response_json','invalid_usage','http_429','x'].map(x=>m.relayReason(x,false))`,
      ['timeout', 'transport', 'transport', 'upstream', 'upstream', 'format', 'format', 'rate_limit', 'internal'],
    ],
    ['precedence', `m.relayReason('http_429',true)`, 'budget'],
    [
      'parent-child',
      `scan({...row('Error '+mark+' private'),child_operations:[row(mark),{status:'completed',error_message:alt}]})===mark`,
      true,
    ],
    ['child', `scan({...row('hidden'),child_operations:[row(mark)]})===mark`, true],
    [
      'unsafe',
      `[row(mark+' '+alt),row('x'.repeat(4097)+mark),row(mark.replace('upstream','unknown')),row(mark.replace('494f','194f')),row(mark.toUpperCase()),{status:'completed',error_message:mark},{...row(''),payload:row(mark)},{...row(mark),child_operations:Array(17).fill(row(mark))}].every(x=>scan(x)===undefined)`,
      true,
    ],
  ],
}
