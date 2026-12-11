// @vitest-environment node
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createSessionCookie } from './session-cookie'
import { createWorkerPrincipalResolver, mintWorkerToken, verifyWorkerToken, type HeaderInput } from './worker-auth'

const key = 'worker-test-signing-material-32-bytes'
const now = Math.floor(Date.now() / 1000)
const claims = { workerId: 'w', orgIds: ['org-a'], permissions: ['claim', 'read'] as const, exp: now + 300, iat: now }
const principal = { kind: 'worker', workerId: 'w', orgIds: ['org-a'], permissions: ['claim', 'read'] }
const resolve = createWorkerPrincipalResolver({ signingSecret: key })
function signed(overrides: object) {
  const encoded = Buffer.from(JSON.stringify({ ...claims, kind: 'worker', ...overrides })).toString('base64url')
  return encoded + '.' + createHmac('sha256', key).update('devflow.worker.v1.' + encoded).digest('base64url')
}

describe('worker credentials', () => {
  it('bounds signing and verification using the complete wire token size', () => {
    const large = {orgIds: Array.from({length:100}, (_,i) => 'tenant-' + i + 'x'.repeat(65))}
    const validMac = signed(large)
    expect(Buffer.byteLength(validMac)).toBeGreaterThan(8192)
    expect(() => mintWorkerToken({...claims,...large},key)).toThrow('too large')
    expect(() => verifyWorkerToken(validMac,key)).toThrow('Invalid worker token')
    expect(resolve({authorization:'Bearer ' + validMac})).toBeNull()
  })
  it('verifies canonical MACs and exposes only the signed principal in both supported headers', () => {
    const token = mintWorkerToken(claims, key)
    expect(verifyWorkerToken(token, key)).toEqual({ ...claims, kind: 'worker' })
    for (const headers of [{ AUTHORIZATION: 'Bearer ' + token }, { 'X-DevFlow-Worker-Token': token },
      new Headers({ Authorization: 'bearer ' + token })]) expect(resolve(headers)).toEqual(principal)
    expect(resolve(token)).toEqual(principal)
    expect(() => verifyWorkerToken(token, key, claims.exp * 1000)).toThrow()
    expect(() => verifyWorkerToken(token, key, (now - 1) * 1000)).toThrow()
    expect(() => mintWorkerToken({ ...claims, exp: now + 86401 }, key)).toThrow()
    expect(() => mintWorkerToken(claims, 'short')).toThrow()
    expect(() => verifyWorkerToken(token, '')).toThrow()
  })
  it('rejects tampering, expired, overlong, wrong-purpose and malformed signed claims', () => {
    const token = mintWorkerToken(claims, key)
    const userCookie = createSessionCookie({ authAccountId: 'acct' }, key).split(';')[0]!.split('=')[1]!
    for (const bad of [userCookie, token + '=', token.slice(0,-2) + '**', 'not-a-token', token.replace(/^./, 'A'),
      mintWorkerToken(claims, key + 'different'), ...[{ workerId: '' }, { workerId: '../w' }, { orgIds: [] }, { orgIds: ['route:org'] },
        { permissions: ['admin'] }, { permissions: 'read' }, { kind: 'user' }, { iat: undefined },
        { exp: now }, { iat: now + 100 }, { iat: now - 86400 }].map(signed)]) {
      expect(() => verifyWorkerToken(bad, key)).toThrow()
      expect(resolve({ authorization: 'Bearer ' + bad })).toBeNull()
    }
  })
  it('rejects duplicate, ambiguous, missing and non-string headers without throwing', () => {
    const token = mintWorkerToken(claims, key)
    for (const value of [null, {}, { authorization: undefined }, { authorization: ['Bearer ' + token] },
      { authorization: 'Bearer  ' + token }, { authorization: 'Basic ' + token }, { authorization: 'Bearer ' + token, Authorization: 'x' },
      { authorization: 'invalid', 'x-devflow-worker-token': token }, new Headers({ 'x-devflow-worker-token': token + ',' + token })])
      expect(resolve(value as HeaderInput)).toBeNull()
  })
})
