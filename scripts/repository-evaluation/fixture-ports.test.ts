// @vitest-environment node
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { fixtureScript, fixturePolicy, fixturePorts } from './fixture-ports.mjs'
test('no test ports except for suites whose own mock servers bind to ephemeral localhost', async () => {
  assert.deepEqual(await fixturePorts('corepack pnpm exec vitest run a.test.ts'), [])
  const ports = await fixturePorts(
    'corepack pnpm exec vitest run apps/desktop/electron/native-coding-provider-trace.test.ts',
  )
  assert.equal(ports.length, 3)
  assert.equal(new Set(ports).size, ports.length)
  assert.equal(fixturePolicy([]), '')
  for (const p of ports) assert.match(fixturePolicy(ports), new RegExp('localhost:' + p))
  assert.doesNotMatch(fixturePolicy(ports), /\*|\bip\b/u)
  assert.doesNotMatch(fixtureScript(ports), /fetch|http|request|response|\.test/u)
  for (const invalid of [[1], ['8080'], [8192, 8192], [65536], [4500, 4600, 4700, 4800]])
    assert.throws(() => fixturePolicy(invalid))
})
