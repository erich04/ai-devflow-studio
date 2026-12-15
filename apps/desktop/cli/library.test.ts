// @vitest-environment node
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, test, expect } from 'vitest'
import { openLibrary, readSkill } from './library'
import { assertAssignment, assignmentForChild, agentGuidance } from '../electron/harness/profiles'

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})
async function fixture() {
  const d = await mkdtemp(join(os.tmpdir(), 'profiles-'))
  dirs.push(d)
  const src = join(d, 'SKILL.md')
  await writeFile(
    src,
    '---\nname: race\ndescription: Reorder responses\n---\nHold the first response until the second resolves.',
  )
  return { d, src }
}
const lead = { name: 'lead', role: 'lead', instructions: 'Check public callers.', skills: [] }
const member = {
  name: 'race-tester',
  role: 'test_author',
  instructions: 'Use a controlled clock.',
  skills: ['race'],
}
const squad = {
  name: 'shop',
  lead: 'lead',
  members: [{ agent: 'race-tester', paths: ['test/race.test.ts'], required: true }],
}

test('explicit import and immutable per-run skill snapshots survive edits and removals', async () => {
  const { d, src } = await fixture()
  const db = openLibrary(d)
  try {
    db.put('skill', await readSkill(src))
    db.put('agent', lead)
    db.put('agent', member)
    db.put('squad', squad)
    const current = db.resolve({ squad: 'shop' })
    assertAssignment(current, 'lead')
    const reviewer = assignmentForChild(current, 'reviewer', [])
    expect(reviewer).toBeUndefined()
    const tester = assignmentForChild(current, 'test_author', ['test/race.test.ts'])!
    assertAssignment(tester, 'test_author')
    expect(agentGuidance(current)).not.toContain('controlled clock')
    expect(agentGuidance(tester)).toContain('second resolves')
    expect(agentGuidance(tester)).not.toContain('Check public callers')
    expect(() => assignmentForChild(current, 'test_author', ['src/other.test.ts'])).toThrow()
    expect(() => assignmentForChild(current, 'developer', ['test/race.test.ts'])).toThrow()
    expect(() => assignmentForChild(current, 'test_author', ['test/race.test.ts/../secret'])).toThrow()
    const tampered = structuredClone(current)
    tampered.profile.instructions = 'rewrite'
    expect(() => assertAssignment(tampered, 'lead')).toThrow()
    expect(() => db.put('agent', member)).toThrow()
    expect(() => db.put('agent', { ...member, instructions: 'new' }, '0'.repeat(64))).toThrow()
    const before = db.list('skill')[0]!
    db.put('skill', { ...(await readSkill(src)), body: 'Probe failure first.' }, before.digest)
    expect(db.resolve({ squad: 'shop' }).digest).not.toBe(current.digest)
    expect(agentGuidance(tester)).toContain('second resolves')
    expect(() => db.remove('skill', 'race', before.digest)).toThrow()
    expect(() => db.remove('skill', 'race', db.list('skill')[0]!.digest)).toThrow(/use|引用/u)
    db.remove('squad', 'shop', db.list('squad')[0]!.digest)
    db.remove('agent', 'race-tester', db.get('agent', 'race-tester').digest)
    db.remove('skill', 'race', db.list('skill')[0]!.digest)
    expect(db.list('skill')).toEqual([])
    expect(db.resolve({ agent: 'lead' }).profile.name).toBe('lead')
    expect(() => db.resolve({ squad: 'shop' })).toThrow()
    expect(agentGuidance(tester)).toContain('second resolves')
  } finally {
    db.close()
  }
  const reopened = openLibrary(d)
  try {
    expect(reopened.list('agent').map((a) => a.name)).toEqual(['lead'])
  } finally {
    reopened.close()
  }
})

test('rejects authority changes, hidden inputs, unresolved dependencies and ambiguous roles', async () => {
  const { d, src } = await fixture()
  const db = openLibrary(d)
  try {
    await symlink(src, join(d, 'alias.md'))
    await expect(readSkill(join(d, 'alias.md'))).rejects.toThrow()
    for (const patch of [
      { name: '../agent' },
      { role: 'admin' },
      { allowTools: ['write'] },
      { skills: ['missing'] },
      { instructions: '' },
      { instructions: 'x'.repeat(10000) },
    ]) {
      expect(() => db.put('agent', { ...lead, ...patch })).toThrow()
    }
    db.put('skill', await readSkill(src))
    db.put('agent', lead)
    db.put('agent', member)
    expect(() => db.resolve({ agent: member.name })).toThrow()
    expect(() => db.put('squad', { ...squad, members: [...squad.members, ...squad.members] })).toThrow()
    expect(() =>
      db.put('squad', { ...squad, members: [{ ...squad.members[0], paths: ['../outside'] }] }),
    ).toThrow()
    expect(() => db.put('skill', { ...db.get('skill', 'race').value, scripts: 'execute me' })).toThrow()
    await writeFile(src, '---\nname: no\nname: again\ndescription: duplicates\n---\nBody')
    await expect(readSkill(src)).rejects.toThrow()
    await writeFile(src, '---\nname: no\ndescription: unexpected\nallowed-tools: bash\n---\nBody')
    await expect(readSkill(src)).rejects.toThrow()
  } finally {
    db.close()
  }
})
