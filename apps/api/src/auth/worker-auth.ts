import { createHmac, timingSafeEqual } from 'node:crypto'
import { executionIdentifier, isTenantIdentifier } from '@ai-devflow/shared'
import { workerActions, type WorkerPrincipal } from '../routes/worker-job-routes'

type WorkerClaims = Omit<WorkerPrincipal, 'kind'> & { exp: number; iat?: number }
type SignedWorkerClaims = WorkerPrincipal & { exp: number; iat: number }
const maxTokenBytes = 8192
export type HeaderInput = Headers | Record<string, string | string[] | undefined>

export function singleHeader(headers: HeaderInput, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  const matches = Object.keys(headers).filter(key => key.toLowerCase() === name.toLowerCase())
  if (!matches.length) return undefined
  const value = headers[matches[0]!]
  if (matches.length !== 1 || typeof value !== 'string') throw new Error('Ambiguous header')
  return value
}

function validate(claims: SignedWorkerClaims, now: number) {
  if (!claims || claims.kind !== 'worker' || !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
      claims.iat < 0 || claims.iat > now || claims.exp <= now || claims.exp - claims.iat > 86400 ||
      !Array.isArray(claims.orgIds) || claims.orgIds.length === 0 || claims.orgIds.length > 128 ||
      !claims.orgIds.every(isTenantIdentifier) || !Array.isArray(claims.permissions) ||
      claims.permissions.length > workerActions.length || !claims.permissions.every(p => workerActions.includes(p))) {
    throw new Error('Invalid worker token')
  }
  executionIdentifier(claims.workerId, 'workerId')
  return claims
}

function mac(encoded: string, secret: string | Buffer) {
  if ((typeof secret === 'string' && !secret.trim()) || Buffer.byteLength(secret) < 32) throw new Error('At least 32 signing key bytes required')
  return createHmac('sha256', secret).update('devflow.worker.v1.').update(encoded).digest()
}

export function mintWorkerToken(claims: WorkerClaims, signingSecret: string | Buffer) {
  const now = Math.floor(Date.now() / 1000)
  const signed = validate({ ...claims, kind: 'worker', iat: claims.iat ?? now }, now)
  const encoded = Buffer.from(JSON.stringify(signed)).toString('base64url')
  if (encoded.length + 44 > maxTokenBytes) throw new Error('Worker claims too large')
  return encoded + '.' + mac(encoded, signingSecret).toString('base64url')
}

export function verifyWorkerToken(token: string, signingSecret: string | Buffer, nowMs = Date.now()): SignedWorkerClaims {
  const parts = typeof token === 'string' && token.length <= maxTokenBytes && /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token)
  if (!parts) throw new Error('Invalid worker token')
  const received = Buffer.from(parts[2]!, 'base64url')
  if (received.toString('base64url') !== parts[2] || !timingSafeEqual(mac(parts[1]!, signingSecret), received)) throw new Error('Invalid worker signature')
  const bytes = Buffer.from(parts[1]!, 'base64url')
  if (bytes.toString('base64url') !== parts[1]) throw new Error('Invalid worker token')
  return validate(JSON.parse(bytes.toString('utf8')), Math.floor(nowMs / 1000))
}

// Also accepts the already-extracted bearer supplied by resolveApiRouteRequest.
export function createWorkerPrincipalResolver({ signingSecret }: { signingSecret: string | Buffer }) {
  return (headers: HeaderInput | string): WorkerPrincipal | null => {
    try {
      let token: string | undefined
      if (typeof headers === 'string') token = headers
      else {
        const authorization = singleHeader(headers, 'authorization')
        const dedicated = singleHeader(headers, 'x-devflow-worker-token')
        if (authorization !== undefined && dedicated !== undefined) return null
        token = authorization === undefined ? dedicated : /^Bearer ([A-Za-z0-9_.-]+)$/i.exec(authorization)?.[1]
      }
      if (!token) return null
      const { kind, workerId, permissions, orgIds } = verifyWorkerToken(token, signingSecret)
      return { kind, workerId, permissions, orgIds }
    } catch { return null }
  }
}
