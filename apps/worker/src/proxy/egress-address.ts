import { lookup } from 'node:dns/promises'
import { isIP, type LookupFunction } from 'node:net'

export interface DnsAddress { address: string; family: number }
export type ResolveDns = (host: string) => Promise<readonly DnsAddress[]>
export const resolveEgressDns: ResolveDns = host => lookup(host, { all: true, verbatim: true })
export class EgressDenied extends Error {
  constructor(readonly status: number, readonly reason: string) { super(reason) }
}
function ipv4Blocked(ip: string, allowTunFakeIp: boolean) {
  const [a, b, c] = ip.split('.').map(Number) as [number,number,number,number]
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (((b === 18 || b === 19) && allowTunFakeIp !== true) || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113)
}
export function isBlockedEgressIp(ip: string, allowTunFakeIp = false): boolean {
  const family = isIP(ip)
  if (family === 4) return ipv4Blocked(ip, allowTunFakeIp)
  if (family !== 6 || ip.includes('%')) return true
  const canonical = new URL(`http://[${ip}]`).hostname.slice(1,-1)
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical)
  if (mapped) {
    const hi = parseInt(mapped[1]!, 16), lo = parseInt(mapped[2]!, 16)
    return ipv4Blocked([hi >>> 8, hi & 255, lo >>> 8, lo & 255].join('.'), false)
  }
  // Public global unicast only. Also exclude transition and documentation prefixes.
  const [prefix, subnet] = canonical.split(':')
  const second = parseInt(subnet || '0', 16)
  // Globally reachable exceptions to 2001::/23 that were already accepted.
  // https://www.iana.org/assignments/iana-ipv6-special-registry/
  const globalProtocolAssignment = /^2001:(?:1::[123]$|3:|4:112:|3[0-9a-f]:)/.test(canonical)
  return !/^[23][0-9a-f]{3}:/.test(canonical) || prefix === '2002' ||
    (prefix === '2001' && ((second < 0x200 && !globalProtocolAssignment) || second === 0xdb8)) ||
    (prefix === '3fff' && second < 0x1000)
}
export function isBlockedEgressHostname(host: string, allowTunFakeIp = false): boolean {
  const h = host.toLowerCase()
  if (isIP(h)) return isBlockedEgressIp(h, allowTunFakeIp)
  if (!h.includes('.') || h === 'metadata.google.internal' || h === 'metadata.goog' || h.endsWith('.localhost') ||
      !h.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return true
  try {
    // WHATWG canonicalization recognizes decimal, hex, octal and shortened IPv4 spellings.
    return new URL('http://' + h).hostname !== h
  } catch { return true }
}
export function validateProviderOrigin(origin: string, loopbackOverride: boolean, allowTunFakeIp = false) {
  let url: URL
  try { url = new URL(origin) } catch { throw new EgressDenied(403, 'ssrf_host_blocked') }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const literal = /^https?:\/\/(\[[^\]]+\]|[^/:?#]+)(?::[0-9]+)?\/?$/i.exec(origin)
  if (!literal || literal[1]!.toLowerCase() !== url.hostname || url.username || url.password) throw new EgressDenied(403, 'ssrf_host_blocked')
  if (loopbackOverride) {
    if (url.port && (host === '127.0.0.1' || host === '::1')) return { url, host, loopback: true }
    throw new EgressDenied(403, 'ssrf_host_blocked')
  }
  if (url.protocol !== 'https:' || isBlockedEgressHostname(host, allowTunFakeIp)) throw new EgressDenied(403, 'ssrf_host_blocked')
  return { url, host, loopback: false }
}
export async function pinEgressAddress(host: string, resolve: ResolveDns, loopback = false, allowTunFakeIp = false) {
  const family = isIP(host)
  const answers = family ? [{ address: host, family }] : await resolve(host)
  // A local dual-stack TUN can answer with a synthetic pair. Even with the
  // operator opt-in, only pin the already permitted IPv4 address. Never dial
  // the benchmark IPv6 record or discard a private / unrelated mixed answer.
  const tunV4 = (r:DnsAddress) => r.family===4 && isIP(r.address)===4 && /^198\.(18|19)\./.test(r.address)
  const paired = allowTunFakeIp === true && !family && answers.some(tunV4) && answers.every(r =>
    tunV4(r) || (r.family===6 && isIP(r.address)===6 && !r.address.includes('%') && /^2001:2:(?:0:|:)/i.test(r.address)))
  const records = paired ? answers.filter(tunV4) : answers
  if (!records.length || records.some(r => !isIP(r.address) || isIP(r.address) !== r.family ||
      (isBlockedEgressIp(r.address, allowTunFakeIp) && !(loopback && r.address === host && ['127.0.0.1','::1'].includes(host))))) {
    throw new EgressDenied(403, 'ssrf_dns_blocked')
  }
  const { address, family: pinnedFamily } = records[0]!
  // Node's connector may request either one address or the all-addresses form.
  const pinned: LookupFunction = (requested, options, cb) => {
    if (requested !== host) return cb(new Error('Unexpected DNS name'), '', 0)
    if (options?.all) return cb(null, [{ address, family: pinnedFamily }])
    cb(null, address, pinnedFamily)
  }
  return pinned
}
