// @vitest-environment node
import { it, expect } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { regressionObserver } from './regression-observer'
import { compareFour } from './regression-comparison'
function compareReports({
  before,
  after,
  ...input
}: Parameters<typeof compareFour>[0] & {
  before: { data: unknown; exitCode: number | null }
  after: { data: unknown; exitCode: number | null }
}) {
  return compareFour(input, [before, after, after, before])
}
const marker = randomUUID().replaceAll('-', '')
const nodeHeader = "import test,{it,describe} from 'node:test'\nimport assert from 'node:assert/strict'\n"
const vitestHeader = "import {test,describe,it,expect} from 'vitest'\nimport assert from 'node:assert/strict'\n"
it.each(['node', 'vitest'] as const)(
  'reads actual %s report events and rejects broken setups and skipped cases',
  async (runner) => {
    const prefix = runner === 'node' ? 'node --test' : 'vitest run',
      controls = ['saved.test.mjs'],
      added = ['new.test.mjs']
    const spec = regressionObserver(runner, prefix + ' ' + [...controls, ...added].join(' '), marker)
    const dir = await mkdtemp(join(process.cwd(), '.test-regression-'))
    const head = runner === 'node' ? nodeHeader : vitestHeader
    try {
      await writeFile(join(dir, spec.module), spec.source)
      if (runner === 'vitest')
        await writeFile(
          join(dir, 'vitest.config.mjs'),
          "export default {test:{environment:'node',include:['*.test.mjs']}}",
        )
      await writeFile(join(dir, 'saved.test.mjs'), head + "test('control',()=>assert.equal(1,1))")
      const run = async (body: string) => {
        await rm(join(dir, spec.report), { force: true })
        await writeFile(join(dir, 'new.test.mjs'), head + body)
        const argv = spec.command.split(' ').slice(1)
        if (runner === 'vitest') argv.unshift(resolve('node_modules/vitest/vitest.mjs'))
        const result = spawnSync(process.execPath, argv, {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, VITEST: undefined, VITEST_POOL_ID: undefined, VITEST_WORKER_ID: undefined },
          timeout: 15000,
        })
        const raw = await readFile(join(dir, spec.report), 'utf8').catch(() => null)
        expect(raw, [result.status, result.stdout.slice(-500), result.stderr.slice(-500)].join(' ')).not.toBeNull()
        expect(raw).not.toContain('secret-name')
        return { exitCode: result.status, data: JSON.parse(raw!) }
      }
      const test = (expression: string) => "describe('group',()=>it('secret-name',()=>{" + expression + '}))'
      const after = await run(test('assert.equal(1,1)'))
      const before = await run(test(runner === 'node' ? 'assert.equal(0,1)' : 'expect(0).toBe(1)'))
      expect(before.data.cases, JSON.stringify({ before, after })).toHaveLength(2)
      expect(compareReports({ controls, added, marker, before, after })).toMatchObject({
        controls: 1,
        newTests: 1,
        failedBefore: 1,
      })
      const broken = await run(test('throw Error("assertion failed")'))
      expect(broken.exitCode).toEqual(1)
      expect(() => compareReports({ controls, added, marker, before: broken, after })).toThrow()
      const absent = await run(test('const before={}; before.missing_private_method()'))
      expect(absent.exitCode).toBe(1)
      expect(JSON.stringify(absent.data)).not.toContain('missing_private_method')
      expect(() => compareReports({ controls, added, marker, before: absent, after })).toThrow(
        /ineffective_regression: .*original.*missing function.*existing public/i,
      )
      expect(() => compareReports({ controls, added, marker, before, after: absent })).toThrow(/candidate/i)
      if (runner === 'vitest') {
        const badImport = await run("import { missing } from './missing_private_module'\n" + test('missing()'))
        expect(JSON.stringify(badImport.data)).not.toContain('missing_private_module')
        expect(() => compareReports({ controls, added, marker, before: badImport, after })).toThrow(
          /ineffective_regression: .*original.*import.*existing public/i,
        )
      }
      const skipped = await run("test.skip('secret-name',()=>assert.fail())")
      expect(() => compareReports({ controls, added, marker, before, after: skipped })).toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  45000,
)

it('does not accept shell fragments, another interpreter, an unsafe marker or missing tests', () => {
  for (const text of [
    'node --test a.test.ts; echo bad',
    'node --test ../a.test.ts',
    'node --test',
    'vitest run a.test.ts',
  ])
    expect(() => regressionObserver('node', text, marker)).toThrow()
  expect(() => regressionObserver('node', 'node --test a.test.ts', '../probe')).toThrow()
})
