// @vitest-environment node
import { expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodingCandidateWorkspace, codingDigest } from '../coding-candidate-workspace'
import { codingShellPlan } from '../coding-dependency-preparation'
import type { NativeCodingSession } from '../native-coding-session'
import { extendedTestPlan } from './extra-tests'
import { newTestGaps } from './node-test-reach'

const source = 'lib/compute.ts',
  caller = 'lib/present.ts',
  test = 'lib/compute.test.mjs'
const main = "import {calc} from './compute.ts'\nvoid calc()"
async function observe(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'plan-imports-'))
  try {
    await run(await setup(root))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
async function setup(root: string) {
  const delivery = join(root, 'delivery')
  await mkdir(join(delivery, 'lib'), { recursive: true })
  await writeFile(join(delivery, 'check.test.mjs'), '')
  const workspace = await CodingCandidateWorkspace.create({
    root: join(root, 'work'),
    delivery,
    baseCommitSha: 'a'.repeat(40),
    excludedPaths: [],
  })
  const command = 'node --test check.test.mjs'
  const saved = codingShellPlan(command, { kind: 'os_sandbox', network: 'none' })
  const edited = [source, caller, test]
  const session = {
    objectiveVersion: 1,
    binding: { executionGranted: true, includeNewTests: true, testPlan: saved },
    toolReceipts: edited.map((path) => ({
      name: 'write_file',
      effect: 'write',
      objectiveVersion: 1,
      status: 'completed',
      result: { changedPaths: [path] },
    })),
  } as unknown as NativeCodingSession
  await workspace.write(source, 'export const calc=()=>1', null)
  await workspace.write(caller, "export {calc} from './compute.ts'", null)
  await workspace.write(test, main, null)
  const capture = async () => {
    const tree = await workspace.inspect()
    const plan = {
      ...extendedTestPlan(saved, workspace.identity.base.files, tree.files),
      startRevision: tree.digest,
    }
    const receipt = { status: 'passed' as const, exitCode: 0, phase: 'command' as const, plan }
    return { receipt, tree }
  }
  return { workspace, session, capture }
}

it('only names accepted edits already visible to this developer for the selected Node files', () =>
  observe(async ({ session, capture, workspace }) => {
    await workspace.write('side-effect.ts', '', null)
    const { tree, receipt } = await capture()
    const check = (r: Parameters<typeof newTestGaps>[1] = receipt) =>
      newTestGaps(session, r, tree, workspace, () => {})
    expect(await check()).toEqual([caller])
    for (const r of [
      { ...receipt, exitCode: 1 },
      { ...receipt, status: 'failed' as const },
      { ...receipt, phase: 'preparation' as const },
      ...[
        { implementationChanged: false },
        { candidateTests: ['foreign.test.mjs'] },
        { selectionDigest: '' },
        { selectionDigest: '0'.repeat(64) },
        { startRevision: 'stale' },
        { args: ['-c', 'vitest run ' + test] },
      ].map((fields) => ({ ...receipt, plan: { ...receipt.plan, ...fields } })),
    ])
      expect(await check(r)).toBeUndefined()
    expect(
      await newTestGaps(session, receipt, tree, workspace, (path) => {
        if (path === caller) throw Error('denied')
      }),
    ).toBeUndefined()
    session.toolReceipts[1]!.objectiveVersion = 0
    expect(await check()).toBeUndefined()
  }))

it('omits uncertain graphs, denied imports and changed bytes without invalidating the test receipt', () =>
  observe(async ({ session, capture, workspace }) => {
    const { tree, receipt } = await capture()
    const reach = () => newTestGaps(session, receipt, tree, workspace, () => {})
    await workspace.write(source, 'export const calc=()=>2', codingDigest('export const calc=()=>1'))
    expect(await reach()).toBeUndefined()
    await workspace.write(test, 'x'.repeat(50000), codingDigest(main))
    expect(await reach()).toBeUndefined()
    expect(receipt.status).toBe('passed')
    let before = 'x'.repeat(50000)
    for (const next of [
      "import('./compute.ts')",
      "import {calc} from '@company/internal'",
      "import fs from 'node:fs'",
      "import './missing.ts'",
      "import '../.ssh/secrets.ts'",
      'x'.repeat(34 * 1024),
    ]) {
      await workspace.write(test, next, codingDigest(before))
      before = next
      const row = await capture()
      expect(await newTestGaps(session, row.receipt, row.tree, workspace, () => {})).toBeUndefined()
    }
  }))
