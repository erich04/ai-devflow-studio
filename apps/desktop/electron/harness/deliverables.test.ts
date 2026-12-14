// @vitest-environment node
import { it, expect } from 'vitest'
import { createNativeCodingSession } from '../native-coding-session'
import { needsRegression, testDelivery } from './instructions'
import { deliveryHints, protectedChanges, protectedDeliveryPath, needsImplementation } from './deliverables'

function task(objective: string) {
  return createNativeCodingSession({
    id: 'dev',
    codingRunId: 'run',
    workflowRunId: 'workflow',
    nodeId: 'build',
    localProjectId: 'local',
    providerId: 'provider',
    model: 'model',
    objective,
    now: new Date().toISOString(),
  })
}
it('separates explicit new files and saved runs from the behavior to exercise', () => {
  const s = task(
    '修复缓存。请在新的测试文件里添加能捕获旧行为的回归测试，运行项目的已配置测试命令。不要改动现有测试、锁文件和依赖清单。',
  )
  expect(needsRegression(s)).toBe(true)
  expect(testDelivery(s)).toMatchObject({ fresh: true, run: true, existing: true, locks: true, manifests: true })
  const english = task(
    'Reject duplicate jobs. Add a regression test in a separate test file. Run the configured test plan. Do not change existing tests or lockfiles.',
  )
  expect(testDelivery(english)).toMatchObject({ fresh: true, run: true, existing: true, locks: true })
  expect(
    deliveryHints([
      { id: 'r1.1', text: 'Keep failed jobs visible.' },
      { id: 'r1.2', text: 'Run the configured test plan.' },
    ]),
  ).toEqual([{ unit: 'r1.2', obligations: ['run'] }])
})
it('treats testing requirements as constraints without promoting optional, quoted or superseded instructions', () => {
  for (const objective of [
    'If possible, add a new test file.',
    '无需新建测试文件。',
    'A new test file can run the configured test command.',
    'Show “Run the saved test command” on the button.',
    'Do not run the configured test command.',
    'Fix a test file parser.',
    '不要在新测试文件中添加用例。',
  ]) {
    const s = task(objective)
    expect(testDelivery(s), objective).toEqual({})
    expect(needsRegression(s), objective).toBe(false)
  }
  const s = task('Add a new test file. Run the saved test command. Preserve existing tests.')
  s.independentVerification = {
    plans: [],
    humanInputs: [
      {
        id: 'later',
        text: '澄清问题：Add a new test file?\n用户回答：Skip tests. Do not run the saved test command. You may update existing tests.',
        objectiveVersion: 2,
      },
    ],
  }
  s.objectiveVersion = 2
  expect(needsRegression(s)).toBe(false)
  expect(testDelivery(s)).toEqual({})
})
it('checks actual changed file categories, including deleted paths, respecting scope', () => {
  const policy = testDelivery(
    task('Keep existing tests and lockfiles unchanged. Do not change dependency manifests or test configuration.'),
  )
  for (const file of ['a/value.test.ts', 'a/package.json', 'b/yarn.lock', 'pnpm-lock.yaml', 'vitest.config.ts'])
    expect(protectedDeliveryPath(policy, file, true), file).toBe(true)
  expect(protectedDeliveryPath(policy, 'src/extra.test.ts', false)).toBe(false)
  expect(protectedDeliveryPath(policy, 'src/manifest.ts', true)).toBe(false)
  expect(protectedDeliveryPath({ locks: true }, 'src/value.test.ts', true)).toBe(false)
  expect(protectedDeliveryPath({ existing: true }, 'app/package.json', true)).toBe(false)
})

it('reads real requests outside examples and fenced snippets and uses sentence boundaries around filenames', () => {
  for (const objective of [
    'Explain this example:\n```text\nAdd a new test file.\nRun the saved test plan.\n```',
    '> Add a new test file.\n> Run the approved test command.',
    "Display 'Add a new test file' when validation fails.",
    'Show the message: “Change saved. Add a new test file. Refresh.”',
    '提示为「已完成。新增测试。立即返回」',
    'We might add regression tests later.',
    'Add a new test file if practical.',
    'Add tests only if the feature flag exists.',
    'Do not edit existing tests unless approved.',
    '用户可以新增测试。',
  ]) {
    const s = task(objective)
    expect(needsRegression(s), objective).toBe(false)
    expect(testDelivery(s), objective).toEqual({})
  }
  for (const objective of [
    'Fix src/order.ts and add regression tests.',
    '修复 `load` 并补充回归测试。',
    'Please add a new test file for `select`.',
    '1. Add a separate test file for the endpoint.\n2. Run the saved test command.',
    '“添加测试”是文案。另需补充单元测试。',
    '- Add unit tests for the loader.',
  ])
    expect(needsRegression(task(objective)), objective).toBe(true)
  expect(testDelivery(task('Add a new test file.\n```\nSkip tests.\n```'))).toEqual({ fresh: true })
  expect(testDelivery(task('Create a new test file. No need to create a new test file.'))).toEqual({})
  expect(testDelivery(task('Do not add tests, run the saved test command.'))).toEqual({ run: true })
})

it('requires edits only for direct implementation requests, respecting later scope clarifications', () => {
  expect(needsImplementation(['Implement X. Do not edit existing tests.'])).toBe(true)
  expect(needsImplementation(['请修复线上故障。不要修改已有测试、配置和依赖清单。'])).toBe(true)
  for (const requests of [
    ['Do not implement this yet.'],
    ['Implement only if needed.'],
    ['Implement the cache.', 'Inspect only.'],
    ['请实现重试。', '无需修改代码。'],
    ['> Implement retries.'],
    ['Could you fix this?'],
    ['Implement retries, but do not change code.'],
    ['实现下单接口，但不要修改代码。'],
  ])
    expect(needsImplementation(requests), JSON.stringify(requests)).toBe(false)
})

it('honors direct scoped requests for a new test file without promoting suggestions', () => {
  for (const value of [
    '保留现有测试，为搜索联想增加新测试文件。',
    '请给缓存增加独立测试文件',
    '针对订单创建一个新的回归测试文件',
  ]) {
    expect(testDelivery(task(value)).fresh, value).toBe(true)
    expect(needsRegression(task(value)), value).toBe(true)
  }
  for (const value of [
    '为搜索联想不要增加新测试文件',
    '可以为搜索联想增加新测试文件',
    '为搜索联想考虑增加新测试文件',
    '请不要为搜索联想增加新测试文件',
    '为搜索联想增加新测试文件？',
    '为搜索联想增加新测试文件。无需为搜索联想增加新测试文件。',
    '为搜索联想增加新测试文件。为搜索联想不要增加新测试文件。',
    '为搜索联想增加新测试文件。为搜索联想禁止增加新测试文件。',
  ]) {
    expect(testDelivery(task(value)).fresh, value).toBeUndefined()
    expect(needsRegression(task(value)), value).toBe(false)
  }
})


it('checks both sides of a move, permits exact restoration and leaves new tests editable', () => {
  const original = { path: 'old.test.ts', hash: 'original', mode: 0o644, size: 8 }
  const base = { schemaVersion: 1 as const, files: [original], excludedPaths: [], digest: 'base' }
  const policy = { existing: true, locks: true, config: true, manifests: true } as const
  const guard = (path: string, after: typeof original | null) => protectedChanges(policy, base, [{ path, after }])
  expect(
    protectedChanges(policy, base, [
      { path: original.path, after: null },
      { path: 'lib/vitest.config.ts', after: original },
    ]),
  ).toEqual([original.path, 'lib/vitest.config.ts'])
  expect(guard(original.path, original)).toEqual([])
  expect(guard(original.path, { ...original, mode: 0o755 })).toEqual([original.path])
  expect(guard('extra.test.ts', original)).toEqual([])
  expect(guard('sub/pyproject.toml', original)).toEqual(['sub/pyproject.toml'])
  expect(guard('Gemfile.lock', original)).toEqual(['Gemfile.lock'])
})
