// Off the normal CI path. The provider is scripted, while SQLite, Git,
// sandboxed commands and the tool publication grant all use the real host.
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { codingDigest } from '../../apps/desktop/electron/coding-candidate-workspace'
import { CodingCommandRunner } from '../../apps/desktop/electron/coding-command-runner'
import {
  codingHarnessFixture,
  codingToolReply as call,
} from '../../apps/desktop/electron/native-coding-test-fixture'

assert.equal(process.platform, 'darwin')
const saved = 'node --test saved.test.mjs'
const source = 'export const total = values => values[0]\n'
const fixed = 'export const total = values => values.reduce((a,b)=>a+b,0)\n'
const imports =
  "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {total} from './cart.mjs'\n"
const control =
  imports +
  "test('slow control',async()=>{await new Promise(resolve=>setTimeout(resolve,31000));assert.equal(total([2]),2)})\n"
const regression = imports + "test('sum',()=>assert.equal(total([2,3]),5))\n"
const turns = [
  call('read', 'read_file', { path: 'cart.mjs' }),
  call('fix', 'write_file', { path: 'cart.mjs', expectedHash: codingDigest(source), content: fixed }),
  call('test', 'write_file', { path: 'sum.test.mjs', expectedHash: '', content: regression }),
  call('run', 'run_test_plan', { waitMs: 10000 }),
  call('wait', 'read_command', { id: 'native-coding:run', waitMs: 30000 }),
  call('propose', 'propose_changeset', { summary: 'Verify sum and slow original control' }),
]
const fixture = await codingHarnessFixture(
  async () => turns.shift() ?? call('stop', 'report_blocked', { reason: 'unexpected' }),
  saved,
  {},
  undefined,
  {
    mode: 'agent',
    userInstruction: 'Fix cart totals. Add a regression test in a new test file. Run the saved test command.',
    baselineFiles: { 'cart.mjs': source, 'saved.test.mjs': control },
  },
)
try {
  await fixture.authorize({
    profile: 'os_sandbox',
    network: 'none',
    includeNewTests: true,
    verifyRegression: true,
  })
  await fixture.executor.settled('coding')
  const s = (await fixture.store.getNativeCodingSession('native-coding'))!
  assert.equal(
    s.status,
    'review',
    JSON.stringify([s.status, s.pauseReason, s.toolReceipts.map((t) => [t.id, t.error])]),
  )
  const runner = new CodingCommandRunner(join(s.binding!.workspaceRoot, 'commands'))
  const rows = []
  for (const index of [0, 1, 2, 3]) {
    const receipt = await runner.get(s.id + ':independent:regression:' + codingDigest('propose') + ':' + index)
    assert(receipt?.sandbox && receipt.completedAt)
    rows.push({
      started: Date.parse(receipt.startedAt),
      finished: Date.parse(receipt.completedAt),
      exitCode: receipt.exitCode,
    })
  }
  const grant = s.toolAuthorities.find((t) => t.runtime.activeAction?.id === 'propose')!.grant!
  const elapsedMs = rows[3]!.finished - rows[0]!.started
  assert(elapsedMs > 120000 && Date.parse(grant.grantedAt) >= rows[3]!.finished)
  assert.deepEqual(
    rows.map((r) => r.exitCode),
    [1, 0, 0, 1],
  )
  assert.equal(s.revisions[0]?.regression?.failedBefore, 1)
  console.log(
    JSON.stringify({
      provider: 'scripted',
      status: s.status,
      elapsedMs,
      rounds: rows.map((r) => ({ durationMs: r.finished - r.started, exitCode: r.exitCode })),
      publishGrantAfterLastRun: true,
    }),
  )
} finally {
  await fixture.executor.shutdown()
  await fixture.store.close()
  await rm(fixture.root, { recursive: true, force: true })
}
