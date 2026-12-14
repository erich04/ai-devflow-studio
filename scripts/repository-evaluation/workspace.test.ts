// @vitest-environment node
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, mkdir, symlink, writeFile, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { compareTrees, materialize, contained, deliveryPath } from './workspace.mjs'

test('the grader rejects links, escapes and protects its configuration even when the candidate removes a test', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'grade-')))
  t.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const base = join(root, 'B'),
    work = join(root, 'D'),
    ready = join(root, 'verification')
  for (const dir of [base, work]) {
    await mkdir(dir)
    await writeFile(join(dir, 'file.ts'), dir)
  }
  await writeFile(join(base, 'original.test.ts'), 'original')
  await writeFile(join(work, 'added.test.ts'), 'new')
  await writeFile(join(work, 'package.json'), 'altered')
  await symlink(base, join(work, 'leak'))
  await assert.rejects(compareTrees(base, work), /link/)
  await assert.rejects(contained(work, join(work, 'leak')), /outside/)
  await rm(join(work, 'leak'))
  const patch = await compareTrees(base, work)
  await materialize({ base, work, patch, destination: ready, sources: true, tests: false })
  assert.equal(await readFile(join(ready, 'original.test.ts'), 'utf8'), 'original')
  assert.equal(await readFile(join(ready, 'file.ts'), 'utf8'), work)
  await assert.rejects(readFile(join(ready, 'added.test.ts')))
  await assert.rejects(readFile(join(ready, 'package.json')))
})

test('a failed run may clean its worktree but a completed delivery must remain verifiable', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dropped-')))
  t.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'dropped')
  assert.equal(await deliveryPath(root, { workspace, claimedCompleted: false }), null)
  await assert.rejects(deliveryPath(root, { workspace, claimedCompleted: true }))
  await assert.rejects(deliveryPath(root, { workspace: join(root, '..', 'absent'), claimedCompleted: false }))
  await mkdir(workspace)
  assert.equal(await deliveryPath(root, { workspace, claimedCompleted: true }), workspace)
})

test('gives the same new test helpers to both comparison sides, without replacing existing sources', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'baseline-helpers-')))
  t.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const base = join(root, 'base'),
    work = join(root, 'work')
  for (const root of [base, work]) {
    await mkdir(join(root, 'tests'), { recursive: true })
    await writeFile(join(root, 'tests', 'existing.ts'), root === base ? 'original' : 'changed')
  }
  await writeFile(join(work, 'tests/helper.ts'), 'test support')
  await writeFile(join(work, 'tests/check.test.ts'), 'checks')
  await writeFile(join(work, 'source.ts'), 'production')
  const patch = await compareTrees(base, work)
  for (const sources of [false, true]) {
    const destination = join(root, sources ? 'after' : 'before')
    await materialize({ base, work, patch, destination, sources, tests: true })
    assert.equal(await readFile(join(destination, 'tests/helper.ts'), 'utf8'), 'test support')
    assert.equal(await readFile(join(destination, 'tests/existing.ts'), 'utf8'), 'original')
    if (!sources) await assert.rejects(readFile(join(destination, 'source.ts')))
  }
})
