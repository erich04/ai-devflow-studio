// @vitest-environment node
import { it, expect } from 'vitest'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { stateDigest, assertClosed, verifyRunner } from './closure.mjs'
import { adapters } from './freeze.mjs'
import { localAdapters } from './local-study.mjs'
import { fileSha } from './study.mjs'
it('rejects mixed scoring scripts and partial scoring locks', () => {
  for (const runner of [localAdapters(), adapters()]) {
    const plan = { closure: 1, runner }
    expect(() => verifyRunner(plan)).not.toThrow()
    for (const key of ['grade', 'closure', 'report', 'recovery', 'evidence']) {
      const name = Object.keys(runner).find((n) => n === key || n === key + '.mjs')!
      const wrong = { ...runner, [name]: 'b'.repeat(64) }
      expect(() => verifyRunner({ ...plan, runner: wrong })).toThrow()
      delete wrong[name]
      expect(() => verifyRunner({ ...plan, runner: wrong })).toThrow()
    }
  }
})
it('detects a workspace, private candidate, operator or command change after a trial closes', async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'locked-trial-')))
  t.onTestFinished(() => rm(folder, { force: true, recursive: true }))
  const root = join(folder, 'worker/run')
  const workspace = join(root, 'work'),
    candidateWorkspace = join(root, 'candidate'),
    workspaceRoot = join(root, 'owned')
  const commands = join(workspaceRoot, 'commands')
  for (const d of [workspace, candidateWorkspace, commands]) await mkdir(d, { recursive: true })
  const trial = { workspace, candidateWorkspace, claimedCompleted: true }
  await writeFile(join(root, 'trial.json'), JSON.stringify(trial))
  const changes = [
    'work/src.ts',
    'candidate/src.ts',
    'owned/commands/op.json',
    'events.json',
    'operator-actions.json',
    'model-1.json',
    'private-acceptance/author.json',
  ]
  await mkdir(join(root, 'private-acceptance'))
  for (const file of changes) await writeFile(join(root, file), '[]')
  await writeFile(join(root, 'session.json'), JSON.stringify({ binding: { workspaceRoot } }))
  const receipt = { result: fileSha(join(root, 'trial.json')), stateDigest: await stateDigest(root, trial) }
  await assertClosed(folder, receipt)
  await mkdir(join(workspace, 'node_modules'))
  await writeFile(join(workspace, 'node_modules/cache'), 'ephemeral')
  await assertClosed(folder, receipt)
  for (const file of changes) {
    await writeFile(join(root, file), '[1]')
    await expect(assertClosed(folder, receipt)).rejects.toThrow(/changed/)
    await writeFile(join(root, file), '[]')
  }
  await expect(assertClosed(folder, { result: receipt.result })).rejects.toThrow()
})

it('audits legacy observations against the actual graded patch and archived test identity', async (t) => {
  const { auditTrial } = await import('./audit.mjs')
  const { sha } = await import('./study.mjs')
  const { summarizeSuite } = await import('./judge.mjs')
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'legacy-trial-')))
  t.onTestFinished(() => rm(folder, { force: true, recursive: true }))
  const root = join(folder, 'worker/run'),
    dir = join(folder, 'grade-first')
  const workspace = join(root, 'work')
  for (const d of [workspace, join(folder, 'worker/baseline'), dir]) await mkdir(d, { recursive: true })
  const trial = { workspace, claimedCompleted: true }
  await writeFile(join(root, 'trial.json'), JSON.stringify(trial))
  const report = {
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    testResults: [
      { name: 'apps/a.test.ts', status: 'passed', assertionResults: [{ fullName: 'one', status: 'passed' }] },
    ],
  }
  await writeFile(join(dir, 'after.json'), JSON.stringify(report))
  const { caseDigest, ...suite } = summarizeSuite({ code: 0 }, report)
  const record = {
    delivery: 'managed',
    patchDigest: sha('[]'),
    diagnostic: {},
    after: { ...suite, reportDigest: fileSha(join(dir, 'after.json')) },
  }
  await writeFile(join(dir, 'grade.json'), JSON.stringify(record))
  const audit = () => auditTrial(folder, 'grade-first', trial, record, {}, false)
  expect((await audit()).when).toBe('post_grade')
  expect(record.after.caseDigest).toEqual(caseDigest)
  await writeFile(join(workspace, 'after.ts'), 'export const value=1')
  await expect(audit()).rejects.toThrow(/patch/)
  await rm(join(workspace, 'after.ts'))
  await writeFile(join(dir, 'after.json'), '{}')
  await expect(audit()).rejects.toThrow(/report/)
})
