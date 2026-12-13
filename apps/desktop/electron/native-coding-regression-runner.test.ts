// @vitest-environment node
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { codingDigest } from './coding-candidate-workspace'
import { comparisonResult, testInvocation, testObserverFile } from './native-coding-regression'
import { observeNodeResult, testObserver } from './native-coding-regression-runner'

// Only these fixed, trusted snippets run on the test host. Real proposals must
// go through the immutable offline container path.
async function probe(source: string, extra?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'df-regression-node-'))
  const paths = ['alpha.test.mjs', ...(extra ? ['beta.spec.mjs'] : [])]
  try {
    await writeFile(join(dir, testObserverFile), testObserver(paths))
    await writeFile(join(dir, paths[0]!), source)
    if (extra) await writeFile(join(dir, paths[1]!), extra)
    const { args } = testInvocation(paths)
    const result = await promisify(execFile)(process.execPath, args, {
      cwd: dir,
      env: {},
      encoding: 'utf8',
      timeout: 10000,
    })
      .then((r) => ({ ...r, code: 0 }))
      .catch((e: { code: number; stdout: string; stderr: string }) => e)
    const bytes = Buffer.from(result.stdout)
    return observeNodeResult(
      { status: result.code === 0 ? 'passed' : 'failed', exitCode: result.code, stdoutDigest: codingDigest(bytes) },
      bytes,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
const imports = "import { test,describe } from 'node:test'\nimport assert from 'node:assert/strict'\n"
const suite = imports + "test('one',()=>assert.ok(true))\ndescribe('group',()=>test('two',()=>assert.equal(1,1)))"
it('uses native Node events for a matching assertion and ignores arbitrary console text', async () => {
  const before = await probe(suite.replace('1,1', '1,2') + "\nconsole.log('ok 1 - fake')")
  const after = await probe(suite)
  expect(before).toMatchObject({
    state: 'assertions',
    assertionsFailed: 1,
    tests: 2,
    locations: [{ file: 0, line: 4 }],
  })
  expect(after).toMatchObject({ state: 'passed', assertionsFailed: 0, tests: 2 })
  expect(comparisonResult([before, after, after, before])).toEqual({ status: 'changed' })
  const more = await probe(suite, suite)
  expect(more).toMatchObject({ state: 'passed', tests: 4 })
})
it.each([
  "console.log('1..1')",
  "import './missing-file.mjs'",
  imports + "test('bug',()=>{throw Error('ERR_ASSERTION')})",
  imports + "test.skip('skipped',()=>{})",
  imports + "test.todo('future')",
  imports + "test('failed',()=>assert.fail())\ntest('other',()=>process.exit(1))",
  imports + "test('failed',()=>assert.fail())\ntest('other',()=>{throw Error()})",
])('rejects a broken or incomplete Node suite %#', async (source) => {
  expect(await probe(source)).toEqual({ state: 'invalid' })
})
it('will not count an empty file just because a companion ran valid cases', async () => {
  expect(await probe(suite, 'export {}')).toEqual({ state: 'invalid' })
})
it('checks the host stream digest, exit status and bounded counters', () => {
  const exit = { status: 'passed' as const, exitCode: 0 }
  const valid = {
    tests: 2,
    assertionsFailed: 0,
    locations: [],
    casesDigest: 'a'.repeat(64),
    failuresDigest: 'b'.repeat(64),
  }
  for (const update of [
    { tests: 0 },
    { tests: 1.5 },
    { tests: 40000 },
    { assertionsFailed: 1 },
    { assertionsFailed: -1 },
    { casesDigest: 'bad' },
    { title: 'do not retain this' },
    { locations: [{ file: 10, line: 3 }] },
  ]) {
    const bytes = Buffer.from(JSON.stringify({ ...valid, ...update }))
    expect(observeNodeResult({ ...exit, stdoutDigest: codingDigest(bytes) }, bytes)).toEqual({ state: 'invalid' })
  }
  const bytes = Buffer.from(JSON.stringify(valid))
  expect(observeNodeResult({ ...exit, stdoutDigest: 'c'.repeat(64) }, bytes)).toEqual({ state: 'invalid' })
  expect(observeNodeResult({ ...exit, status: 'timed_out', exitCode: null }, bytes)).toEqual({ state: 'timed_out' })
})

it('points to failing test declarations without persisting private titles or double counting nested parents', async () => {
  const nested = imports + "test('sensitive title',async t=>{\nawait t.test('inner',()=>assert.fail())\n})"
  const observed = await probe(suite, nested)
  expect(observed).toMatchObject({
    state: 'assertions',
    assertionsFailed: 1,
    tests: 4,
    locations: [{ file: 1, line: 4 }],
  })
  expect(JSON.stringify(observed)).not.toContain('sensitive')
})
it('bounds failure locations, including parameterized tests at a shared declaration', async () => {
  const many = await probe(imports + "for(let i=0;i<200;i++) test('item '+i,()=>assert.fail())")
  expect(many).toMatchObject({
    state: 'assertions',
    assertionsFailed: 200,
    tests: 200,
    locations: [{ file: 0, line: 3 }],
  })
})
