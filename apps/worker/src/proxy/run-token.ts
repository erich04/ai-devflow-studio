import { createHmac, timingSafeEqual } from 'node:crypto'

export const egressScopes = ['llm:openai', 'llm:anthropic', 'llm:deepseek', 'git:github'] as const
export type EgressScope = typeof egressScopes[number]
export interface RunTokenClaims {
  orgId: string
  projectId: string
  runId: string
  allowedHosts: string[]
  allowedScopes: EgressScope[]
  exp: number
  iat?: number
  jti?: string
}
export const maxTokenLifetimeSeconds = 900
function identifier(value: unknown) { return typeof value === 'string' && /^[a-z0-9][a-z0-9._:-]{0,199}$/i.test(value) }
function validClaims(c: RunTokenClaims, now: number) {
  return c && [c.orgId, c.projectId, c.runId].every(identifier) && (c.jti === undefined || identifier(c.jti)) &&
    Array.isArray(c.allowedHosts) && c.allowedHosts.length <= 64 &&
    c.allowedHosts.every(host => typeof host === 'string' && /^[a-z0-9.:[\]-]{1,253}$/i.test(host)) &&
    Array.isArray(c.allowedScopes) && c.allowedScopes.every(scope => egressScopes.includes(scope)) &&
    Number.isSafeInteger(c.exp) && c.exp > now && c.exp <= now + maxTokenLifetimeSeconds &&
    (c.iat === undefined || (Number.isSafeInteger(c.iat) && c.iat <= now && c.exp > c.iat && c.exp - c.iat <= maxTokenLifetimeSeconds))
}
function signature(payload: string, secret: string | Buffer) {
  if (Buffer.byteLength(secret) < 32) throw new Error('At least 32 signing key bytes required')
  return createHmac('sha256', secret).update(payload).digest()
}
export function mintRunToken(claims: RunTokenClaims, signingSecret: string | Buffer) {
  const now = Math.floor(Date.now() / 1000)
  const data = { ...claims, iat: claims.iat ?? now }
  if (!validClaims(data, now)) throw new Error('Invalid run token claims')
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url')
  return payload + '.' + signature(payload, signingSecret).toString('base64url')
}
export function verifyRunToken(token: string, signingSecret: string | Buffer, nowMs = Date.now()): RunTokenClaims {
  const match = token.length <= 32_768 && /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token)
  if (!match) throw new Error('Invalid run token')
  const [, encoded, mac] = match
  const received = Buffer.from(mac!, 'base64url')
  if (received.toString('base64url') !== mac || !timingSafeEqual(signature(encoded!, signingSecret), received)) throw new Error('Invalid run token')
  const bytes = Buffer.from(encoded!, 'base64url')
  if (bytes.toString('base64url') !== encoded) throw new Error('Invalid run token')
  const claims = JSON.parse(bytes.toString()) as RunTokenClaims
  if (!validClaims(claims, Math.floor(nowMs / 1000))) throw new Error('Invalid run token')
  return claims
}
