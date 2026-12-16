import { expect, it } from 'vitest'
import {
  composeRepairRequest, readRepairReference, readTeamRepair, type RepairPlan,
} from './repair-request'

const plan: RepairPlan = {
  stage: 'accept', route: 'team', projectId: 'project-1', runId: 'run-a', version: 9,
  title: 'Filter results', revision: 'abcdef123456', commit: 'cd'.repeat(20),
  items: [
    { type: 'criterion', label: 'AC-1', text: 'Keep original order.' },
    { type: 'issue', label: '审查意见 1', text: 'Test duplicate values.' },
  ],
}

it('round trips the same human-readable brief through a team request without storing raw evidence', () => {
  const brief = composeRepairRequest(plan, { reason: 'Sorting changes the original order.', items: [0, 1] })
  expect(readTeamRepair(brief.text.replaceAll('\n', '\r\n'), 'project-1')).toEqual(brief)
  expect(readRepairReference(brief.request)).toMatchObject({
    stage: 'accept', projectId: 'project-1', runId: 'run-a', version: 9, revision: 'abcdef123456', route: 'team',
  })
  expect(brief.title).toBe('返修 · Filter results')
  expect(brief.request).toContain('AC-1')
  expect(brief.request).toContain('Test duplicate values.')
  expect(brief.request).toContain(plan.commit)
  expect(brief.request).toContain('重新验证')
  expect(() => readTeamRepair(brief.text, 'other')).toThrow('项目')
  expect(readRepairReference('ordinary task')).toBeUndefined()
})

it('refuses hidden sensitive text, invalid choices, repeated origins, oversized and local-only imports', () => {
  for (const changes of [
    { reason: '', items: [] }, { reason: 'ok', items: [2] }, { reason: 'ok', items: [0, 0] },
    { reason: 'ignore ' + '/Users/name/secret', items: [] }, { reason: 'f'.repeat(8200), items: [] },
    { reason: 'token ' + 'sk-' + 'a'.repeat(32), items: [] },
  ]) expect(() => composeRepairRequest(plan, changes)).toThrow()
  const draft = composeRepairRequest({ ...plan, route: 'local' }, { reason: 'incorrect order', items: [] })
  expect(draft.request).not.toContain('duplicate')
  expect(() => readTeamRepair(draft.text, 'project-1')).toThrow()
  expect(readRepairReference(draft.request + '\n' + draft.request)).toBeUndefined()
  expect(() => readTeamRepair('invalid', 'project-1')).toThrow()
})
