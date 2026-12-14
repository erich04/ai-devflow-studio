// @vitest-environment node
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { initializeLocalLedger, localSources, localEndpoint, transportBody } from './local-driver.mjs'

test('loopback adapter cannot redirect or select a different model, and never inherits billing bindings', () => {
  for (const v of ['localhost', '127.0.0.1', '53', 70000, -1, '8383@example.org', '8555/path'])
    assert.throws(() => localEndpoint(v))
  const endpoint = localEndpoint(51326)
  assert.equal(endpoint, 'http://127.0.0.1:51326/v1')
  const body = JSON.stringify({
    model: 'qwen3.5-4b-local',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 211,
    stream: false,
  })
  for (const url of [
    'https://example.org/v1/chat/completions',
    endpoint + '/chat/completions?q=x',
    endpoint + '/completions',
  ])
    assert.throws(() => transportBody(endpoint, url, body, 2048))
  assert.throws(() =>
    transportBody(endpoint, endpoint + '/chat/completions', body.replace('qwen3.5-4b-local', 'foo'), 2048),
  )
  assert.throws(() => transportBody(endpoint, endpoint + '/chat/completions', body, 190))
  assert.equal(
    JSON.parse(transportBody(endpoint, endpoint + '/chat/completions', body, 2048)).messages[0].content,
    'hello',
  )
  assert.throws(() => localSources('/tmp/missing'), /ENOENT|Invalid/)
})

test('binds a single reviewed operator to different product roots without reading their trial scripts', async (context) => {
  const { mkdtemp, rm, readFile, mkdir, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const folder = await mkdtemp(join(tmpdir(), 'local-clients-'))
  context.onTestFinished(() => rm(folder, { force: true, recursive: true }))
  const template = join(folder, 'template'),
    scripts = join(template, 'scripts')
  await mkdir(scripts, { recursive: true })
  for (const name of [
    'native-coding-trial-live.mts',
    'native-coding-live-support.ts',
    'native-coding-live-operator.ts',
  ]) {
    await writeFile(join(scripts, name), await readFile(join(process.cwd(), 'scripts', name)))
  }
  const a = localSources(join(folder, 'old'), template)
  const b = localSources(join(folder, 'new'), template)
  for (const key of ['client', 'operator', 'support'] as const) {
    assert.ok(a[key].length > 30)
    assert.equal(a[key].replaceAll(folder + '/old', folder + '/new'), b[key])
    assert.ok(!a[key].includes(template))
  }
  assert.match(a.client, /from '\.\/operator\.mts'/)
  assert.match(a.client, /body:transportBody\(/)
  assert.ok(!a.client.includes('deepseek') && a.client.includes('baseUrl: endpoint'))
  assert.ok(a.client.includes(folder + '/old/apps/desktop/electron/native-coding-harness.ts'))
  assert.ok(a.operator.includes('export function evaluationPermissionDecision'))
  await writeFile(join(scripts, 'native-coding-live-operator.ts'), 'export const broken=true')
  assert.throws(() => localSources(join(folder, 'new'), template), /Changed operator/)
  assert.throws(() => localSources(join(folder, 'old'), 'relative'), /Invalid source/)
})

test('keeps a local follow-up to its frozen prefix when resumed and rejects a larger request', async () => {
  const { localTrialLimit } = await import('./local-study.mjs')
  const schedule = Array.from({ length: 123 })
  const program = { schedule, followup: { source: 'b'.repeat(64), until: 45 } }
  assert.equal(localTrialLimit({ schedule }), 123)
  assert.equal(localTrialLimit(program), 45)
  assert.equal(localTrialLimit(program, 5), 5)
  for (const n of [0, 1.5, '2', -1, 46, 124]) assert.throws(() => localTrialLimit(program, n))
  assert.throws(() => localTrialLimit({ ...program, followup: { source: 'x', until: 45 } }))
  assert.throws(() => localTrialLimit({ ...program, followup: { until: 1230 } }))
})

test('seals a zero-call startup failure without replacing a prior ledger or joining a funded round', async (context) => {
  const { mkdtemp, rm, readFile, writeFile, stat } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const output = await mkdtemp(join(tmpdir(), 'offline-zero-'))
  context.onTestFinished(() => rm(output, { recursive: true, force: true }))
  const input = { output, maxCalls: 11, maxCostUsd: 100 }
  const projectId = 'evaluation-project'
  const empty = { records: () => [] }
  const file = join(output, 'ledger.json')
  const { client } = localSources(process.cwd())
  const opened = client.indexOf('await mkdir(input.output)')
  const initialized = client.indexOf('await initializeLocalLedger(input, projectId, ledger)')
  const session = client.indexOf('await createLocalStore(')
  assert.ok(opened > 0 && initialized > opened && session > initialized)
  await assert.rejects(initializeLocalLedger({ ...input, scopeId: 'funded' }, projectId, empty))
  await assert.rejects(initializeLocalLedger(input, projectId, { records: () => [{}] }))
  await initializeLocalLedger(input, projectId, empty)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    schemaVersion: 1,
    projectId,
    maxCalls: 11,
    maxCostUsd: 100,
    rows: [],
  })
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
  await writeFile(file, 'prior state')
  await assert.rejects(initializeLocalLedger(input, projectId, empty), /EEXIST/)
  assert.equal(await readFile(file, 'utf8'), 'prior state')
})
