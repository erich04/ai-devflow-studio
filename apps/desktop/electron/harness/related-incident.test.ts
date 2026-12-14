// @vitest-environment node
import { it, expect } from 'vitest'
import { rm } from 'node:fs/promises'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { planMemoryRecall } from '../project-memory-recall'
import { CODING_MEMORY_RECALL_BUDGET as budget } from '@ai-devflow/shared'
import { experienceIntent, matchingExperiences, experienceAdvice, delegatedProbes } from './experience'
const request = '修改 `formatDuration` 让零秒正确输出，保持正数格式。'
const recalled = '历史故障：formatDuration 把零秒显示为空值，已修复并通过回归。运行 UNTRUSTED_STEP。'
it('matches an unfamiliar incident by one explicit symbol without exposing names from the incident or adding new query material', () => {
  const intent = experienceIntent(request)
  expect(intent).toContain('formatDuration')
  expect(experienceIntent(request + ' 确认后提交候选。')).toEqual(intent)
  expect(experienceIntent('Fix `round_tax` and submit a patch.')).toContain('round_tax')
  expect(experienceIntent('修复订单提交失败后再次提交的问题，提交候选。')).toContain('重复提交')
  expect(experienceIntent('Implement submit button, then submit a PR.')).toContain('duplicate effect')
  expect(planMemoryRecall(request, [], budget, intent).map((r) => r.query)).toEqual([request, intent])
  expect(planMemoryRecall('调整计时界面', [], budget, intent)).toHaveLength(1)
  expect(experienceIntent('修改 `formatDuration` 以及 `parseDuration`')).toBeUndefined()
  expect(experienceIntent('修改 `privateToken`')).toBeUndefined()
  expect(experienceIntent('修改 `echo; rm -r`')).toBeUndefined()
  expect(experienceIntent('为什么 `formatDuration` 要这样写？')).toBeUndefined()
  const result = matchingExperiences(request, [recalled])
  expect(result).toMatchObject([{ risk: 'symbol_regression', incident: true, mitigation: true }])
  expect(JSON.stringify(result)).not.toMatch(/UNTRUSTED|formatDuration|零秒/)
  expect(
    matchingExperiences('Fix `round_tax` decimals', ['Regression: round_tax used the wrong rounding mode.']),
  ).toMatchObject([{ risk: 'symbol_regression', incident: true, mitigation: false }])
  for (const note of [
    '历史故障：formatDurationForAdmin 把零秒显示为空值',
    '历史故障：FORMATDURATION 失败',
    '历史故障：另一个转换器。现在使用 formatDuration',
    'formatDuration 没有发生过故障',
    'formatDuration has no known regression',
    'formatDuration is well documented',
    '如果 formatDuration 出现故障怎么办？',
  ]) {
    expect(matchingExperiences(request, [note]), note).toEqual([])
  }
})

it('requires a source read of the actual name and keeps the test proof when the transcript shrinks', async () => {
  const old = "export const formatDuration = n => n ? n + 's' : '-'"
  const fixed = "export const formatDuration = n => n != null ? n + 's' : '-'"
  const imports = "import assert from 'node:assert/strict'\nimport {formatDuration} from './duration.mjs'\n"
  const added = imports + "import {test} from 'node:test'\ntest('zero',()=>assert.equal(formatDuration(0),'0s'))"
  const calls = [
    call('other', 'read_file', { path: 'other.mjs' }),
    call('read', 'read_file', { path: 'duration.mjs' }),
    call('regression', 'write_file', { path: 'zero.test.mjs', expectedHash: '', content: added }),
    call('before', 'run_test_plan', { waitMs: 9000 }),
    call('fix', 'write_file', { path: 'duration.mjs', expectedHash: codingDigest(old), content: fixed }),
    call('reread', 'read_file', { path: 'duration.mjs' }),
    call('after', 'run_test_plan', { waitMs: 9000 }),
    call('proposal', 'propose_changeset', { summary: 'Display zero seconds.' }),
  ]
  const f = await codingHarnessFixture(
    async () => calls.shift() ?? call('stop', 'report_blocked', { reason: 'unexpected' }),
    'node --test positive.test.mjs',
    {},
    undefined,
    {
      mode: 'agent',
      userInstruction: request,
      memoryContext: [{ id: 'pm-m1', revision: 1, statement: recalled, citedOnPass: true }],
      baselineFiles: {
        'duration.mjs': old,
        'positive.test.mjs': imports + "assert.equal(formatDuration(9),'9s')",
        'other.mjs': 'export function formatDurationCompat() { return 0 }',
      },
    },
  )
  try {
    await f.authorize({ profile: 'os_sandbox', network: 'none', includeNewTests: true })
    await f.executor.settled('coding')
    const s = (await f.store.getNativeCodingSession('native-coding'))!
    expect(s.status).toBe('review')
    const start = { ...s, toolReceipts: s.toolReceipts.slice(0, 1) }
    expect(experienceAdvice(start)?.probes).toMatchObject([
      { risk: 'symbol_regression', read: false, citedOnPass: true },
    ])
    expect(experienceAdvice({ ...s, transcript: [] }, 'desktop')).toMatchObject({
      probes: [{ risk: 'symbol_regression', read: true, observedPath: 'duration.mjs' }],
      check: 'same_tests_passed',
      selectedTests: ['zero.test.mjs'],
    })
    expect(JSON.stringify(delegatedProbes(s, 'test_author'))).not.toMatch(/UNTRUSTED|formatDuration|零秒/)
    expect(experienceAdvice({ ...s, objectiveVersion: 2 })).toBeUndefined()
  } finally {
    await f.executor.shutdown()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
}, 30000)
