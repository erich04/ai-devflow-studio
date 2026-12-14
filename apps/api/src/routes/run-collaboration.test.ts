// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { createSessionCookie } from '../auth/session-cookie'
import { resolveApiRouteRequest } from '../server-request'
import { createSeedTeamRepository } from '../repositories/team-repository'
import { TenantEventBus, type TenantEvent } from './event-stream-routes'
const scope = '/api/team/projects/p-payments/runs/run-health-001/collaboration'
const secret = 'collaboration-synthetic-cookie-secret'
async function fixture() {
  const repository = createSeedTeamRepository()
  const bus = new TenantEventBus()
  const events: TenantEvent[] = []
  bus.subscribe('org-demo', (event) => events.push(event), { projectId: 'p-payments' })
  const call = async (who: string, body?: unknown, path = scope, origin = 'http://web.test') => {
    const cookie = who
      ? createSessionCookie({ authAccountId: 'acct-demo-' + who, organizationId: 'org-demo' }, secret).split(
          ';',
        )[0]!
      : ''
    return resolveApiRouteRequest(
      {
        pathname: path,
        method: body ? 'POST' : 'GET',
        headers: { cookie, 'content-type': 'application/json', origin },
        body,
      },
      { sessionSecret: secret, repository, eventBus: bus, postAuthRedirectUrl: 'http://web.test' },
    )
  }
  return { call, events, repository }
}
const claim = { operation: 'claim', expectedVersion: 0, runVersion: 1, commandId: 'claim-1' }
const hand = {
  operation: 'handoff',
  expectedVersion: 1,
  runVersion: 1,
  commandId: 'handoff-1',
  targetId: 'u-ling',
  text: 'Check the new test first.',
}
it('serializes claims, replays exact requests and orders scoped notices after commits only', async () => {
  const { call, events } = await fixture()
  expect(await call('u-yu')).toMatchObject({
    status: 200,
    body: { version: 0, ownerId: null, entries: [], actorId: 'u-yu' },
  })
  expect(await call('u-yu', claim)).toMatchObject({
    status: 201,
    body: {
      ownerId: 'u-yu',
      version: 1,
      recipients: expect.arrayContaining([{ id: 'u-ling', name: expect.any(String) }]),
    },
  })
  expect(await call('u-ling')).toMatchObject({ status: 200, body: { recipients: [] } })
  expect(await call('u-yu', claim)).toMatchObject({ status: 200 })
  expect(await call('u-yu', { ...claim, operation: 'release' })).toMatchObject({ status: 409 })
  expect(await call('u-ling', claim)).toMatchObject({ status: 409 })
  expect(await call('u-ling', { ...hand, targetId: 'u-yu' })).toMatchObject({ status: 403 })
  expect(await call('u-yu', { ...hand, targetId: 'u-missing' })).toMatchObject({ status: 403 })
  expect(await call('u-yu', hand)).toMatchObject({ status: 201, body: { ownerId: 'u-ling', version: 2 } })
  expect(await call('u-yu', claim)).toMatchObject({ status: 200, body: { ownerId: 'u-ling', version: 2 } })
  const note = {
    operation: 'note',
    text: 'Tested locally.',
    commandId: 'comment',
    runVersion: 1,
    expectedVersion: 2,
  }
  const both = await Promise.all([call('u-yu', note), call('u-ling', note)])
  expect(both.map((r) => r?.status).sort()).toEqual([201, 409])
  expect(
    await call('u-ling', { ...claim, operation: 'release', expectedVersion: 3, commandId: 'release' }),
  ).toMatchObject({ status: 201, body: { ownerId: null, version: 4 } })
  expect(events.map((e) => e.type)).toEqual(Array(4).fill('collaboration.updated'))
  expect(events[1]!.payload).toEqual({ runId: 'run-health-001', version: 2 })
  expect(JSON.stringify(events)).not.toContain(hand.text)
})
it('checks current access, run version, route scope, browser origin and plain text', async () => {
  const { call, events, repository } = await fixture()
  expect(await call('')).toMatchObject({ status: 401 })
  expect(await call('u-yu', claim, scope, 'http://other.test')).toMatchObject({ status: 403 })
  expect(await call('u-yu', claim, scope.replace('run-health-001', 'missing-run'))).toMatchObject({ status: 404 })
  expect(await call('u-yu', { ...claim, runVersion: 2 })).toMatchObject({ status: 409 })
  for (const patch of [
    { actorId: 'u-erich' },
    { targetId: 'u-ling' },
    { text: 'x'.repeat(1201), operation: 'note' },
    { operation: 'note', text: '\u001b[32ma' },
    { operation: 'handoff', text: 'missing target' },
    { operation: 'note', text: 'Unauthorized /Users/person/private/file.ts' },
  ]) {
    expect(await call('u-yu', { ...claim, ...patch })).toMatchObject({ status: 400 })
  }
  vi.spyOn(repository.security, 'activeMember').mockResolvedValue(null)
  expect(await call('u-yu')).toMatchObject({ status: 403 })
  expect(await call('u-yu', claim)).toMatchObject({ status: 403 })
  expect(events).toHaveLength(0)
})
