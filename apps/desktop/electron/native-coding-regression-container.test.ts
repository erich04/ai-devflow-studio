// @vitest-environment node
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { it, expect } from 'vitest'
import { CodingCandidateWorkspace, codingDigest } from './coding-candidate-workspace'
import { CodingCommandRunner } from './coding-command-runner'
import { comparisonPlan, comparisonResult } from './native-coding-regression'
import { runComparison } from './native-coding-regression-runner'
import type { NativeCodingSession } from './native-coding-session'

const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE
const testInContainer = it.skipIf(!image)
const file = 'test/value.test.mjs'
async function fixture(test: string) {
  const dir = await mkdtemp(join(tmpdir(), 'df-regression-'))
  const delivery = join(dir, 'delivery')
  await mkdir(delivery)
  const base = 'export const value = 1'
  await writeFile(join(delivery, 'value.mjs'), base)
  const workspace = await CodingCandidateWorkspace.create({
    delivery,
    root: join(dir, 'coding'),
    baseCommitSha: 'a'.repeat(40),
    excludedPaths: [],
  })
  await workspace.write('value.mjs', Buffer.from('export const value = 2'), codingDigest(base))
  await workspace.write(file, Buffer.from(test), null)
  const revision = await workspace.freeze({
    sessionId: 'native-root',
    codingRunId: 'root',
    objectiveVersion: 1,
    policyVersion: 1,
    testPlanDigest: 'b'.repeat(64),
    summary: 'new test',
    now: new Date().toISOString(),
  })
  const runner = new CodingCommandRunner(join(dir, 'commands'))
  const session = {
    id: 'native-root',
    codingRunId: 'root',
    objectiveVersion: 1,
    status: 'review',
    children: [],
    pendingInput: [],
    binding: { profile: { kind: 'container', image, network: 'none' }, executionGranted: true },
    revisions: [revision],
  } as unknown as NativeCodingSession
  const offer = comparisonPlan(session)!
  const controller = new AbortController()
  const invoke = (assertCurrent: () => Promise<void> = async () => {}) =>
    runComparison({
      offer,
      workspace,
      runner,
      revision,
      operationId: 'experiment',
      signal: controller.signal,
      assertCurrent,
    })
  return {
    invoke,
    runner,
    offer,
    controller,
    workspace,
    revision,
    delivery,
    close: async () => {
      await runner.cancelAll()
      await rm(dir, { recursive: true, force: true })
    },
  }
}
const imports =
  "import {test} from 'node:test'\nimport assert from 'node:assert/strict'\nimport {value} from '../value.mjs'\n"

testInContainer(
  'uses the frozen tests on both exact trees, refuses writes and never tests or changes the delivery checkout',
  async () => {
    const fixtureTest =
      imports +
      `import {writeFileSync} from 'node:fs'
 test('read only',()=>assert.throws(()=>writeFileSync('./overwrite','bad'), {code:'EROFS'}))
 test('regression',()=>assert.equal(value,2))`
    const f = await fixture(fixtureTest)
    try {
      await writeFile(join(f.workspace.candidatePath, file), 'throw Error("scratch has changed")')
      await writeFile(join(f.workspace.candidatePath, 'value.mjs'), 'throw Error("scratch differs")')
      const attempts = await f.invoke()
      expect(comparisonResult(attempts.map((a) => a.suite))).toEqual({ status: 'changed' })
      expect(attempts.map((a) => a.tree)).toEqual(['base', 'target', 'target', 'base'])
      expect(attempts.map((a) => a.suite.state)).toEqual(['assertions', 'passed', 'passed', 'assertions'])
      for (const a of attempts) {
        const receipt = await f.runner.get(a.commandId!)
        expect(receipt?.planDigest).toBe(a.planDigest)
        expect(receipt?.plan).toMatchObject({
          executable: 'node',
          profile: { kind: 'container', image, network: 'none' },
          readOnlyCheck: true,
        })
        expect(receipt?.stdoutDigest).toBe(a.stdoutDigest)
      }
      expect(await readdir(f.delivery)).toEqual(['value.mjs'])
      expect(await readFile(join(f.delivery, 'value.mjs'), 'utf8')).toBe('export const value = 1')
      expect((await readdir(f.workspace.root)).filter((s) => s.startsWith('compare-'))).toEqual([])
    } finally {
      await f.close()
    }
  },
  60000,
)

testInContainer.each([
  ['unchanged', "test('weak',()=>assert.ok(value>0))"],
  ['candidate_failed', "test('wrong',()=>assert.equal(value,1))"],
  ['inconclusive', "import './missing.mjs'"],
  ['inconclusive', "test('case '+value,()=>assert.equal(value,2))"],
])(
  'reports %s and never relies on green exit alone for %s',
  async (expected, body) => {
    const f = await fixture(imports + body)
    try {
      const results = await f.invoke()
      expect(comparisonResult(results.map((r) => r.suite)).status).toBe(expected)
    } finally {
      await f.close()
    }
  },
  60000,
)

testInContainer(
  'checks authority at every launch and cleans up interruption without a success claim',
  async () => {
    const f = await fixture(imports + "test('slow',()=>assert.equal(value,2))")
    try {
      let launches = 0
      const runs = await f.invoke(async () => {
        if (++launches === 2) f.controller.abort()
      })
      expect(comparisonResult(runs.map((r) => r.suite))).toEqual({ status: 'inconclusive', reason: 'interrupted' })
      expect(runs.filter((r) => r.commandId)).toHaveLength(1)
      expect((await readdir(f.workspace.root)).filter((s) => s.startsWith('compare-'))).toEqual([])
    } finally {
      await f.close()
    }
  },
  60000,
)

testInContainer(
  'observes the target once when the old code throws but never credits an exception as an assertion',
  async () => {
    const f = await fixture(
      imports + "test('bug',()=>{if(value===1)throw new Error('old behavior');assert.equal(value,2)})",
    )
    try {
      const runs = await f.invoke()
      expect(runs.map((r) => r.suite.state)).toEqual(['invalid', 'passed'])
      expect(comparisonResult(runs.map((r) => r.suite))).toEqual({ status: 'inconclusive', reason: 'invalid' })
    } finally {
      await f.close()
    }
  },
  60000,
)
