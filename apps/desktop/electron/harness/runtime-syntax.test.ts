// @vitest-environment node
import { rm } from 'node:fs/promises'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { expect, it } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { reviewCodingChange } from '../coding-source-diagnostics'

const check = (text: string, before = 'export const token = /[ab]/u') =>
  reviewCodingChange(
    'parse.ts',
    Buffer.from(text),
    codingDigest(text),
    { hash: codingDigest(before), size: Buffer.byteLength(before) },
    async () => Buffer.from(before),
    true,
  )

it('reports a newly unloadable Unicode regexp at the literal, without copying the pattern or V8 message', async () => {
  const input = String.raw`// A non-secret fixture.
export const token = /[a\"private-fixture]/u`
  const report = await check(input)
  expect(report).toMatchObject({
    newSyntaxError: true,
    syntax: {
      parser: 'v8-regexp',
      status: 'syntax_error',
      diagnostics: [{ code: 'invalid_regexp', line: 2, column: 22 }],
    },
  })
  expect(JSON.stringify(report)).not.toContain('private-fixture')
})

it.runIf(process.platform === 'darwin')(
  'guides a real Node repair, refuses the broken proposal and clears the location after the next write',
  async () => {
    const path = 'parse.mjs'
    const good = 'export const filter = /[ab]/u'
    const invalid = String.raw`export const filter = /[a\"]+/u`
    const turns = [
      call('read', 'read_file', { path }),
      call('bad', 'write_file', { path, expectedHash: codingDigest(good), content: invalid }),
      call('early', 'propose_changeset', { summary: 'Check filter' }),
      call('fix', 'write_file', {
        path,
        expectedHash: codingDigest(invalid),
        content: 'export const filter = /[a"]+/u',
      }),
      call('check', 'run_test_plan', { waitMs: 10000 }),
    ]
    const seen: string[] = []
    const f = await codingHarnessFixture(
      async (req) => {
        seen.push(String(req.messages.at(-1)?.content))
        return turns.shift() ?? call('done', 'report_blocked', { reason: 'end' })
      },
      'node --test ./test/basic.mjs',
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction: 'Edit the exported filter.',
        baselineFiles: {
          [path]: good,
          'test/basic.mjs': "import {filter} from '../parse.mjs'\nif (!filter.test('a')) throw Error()",
        },
      },
    )
    try {
      await f.authorize({ profile: 'os_sandbox', network: 'none' })
      await f.executor.settled('coding')
      const session = (await f.store.getNativeCodingSession('native-coding'))!
      expect(seen[2]).toContain('regular expression literal')
      expect(seen[2]).toContain('parse.mjs:1:23')
      expect(seen[4]).not.toContain('regular expression literal')
      expect(session.toolReceipts[2]?.result).toMatchObject({ error: expect.stringContaining('repair_syntax:') })
      expect(session.revisions).toHaveLength(0)
      expect(session.toolReceipts[4]?.result).toMatchObject({ status: 'passed', exitCode: 0 })
    } finally {
      await f.store.close()
      await rm(f.root, { recursive: true, force: true })
    }
  },
  15000,
)

it('does not attribute an existing, oversized or unobserved baseline error to the new edit', async () => {
  const problem = String.raw`export const rule = /[\"]/u`
  expect((await check(problem, problem + ' // still invalid')).newSyntaxError).toBe(false)
  expect((await check(problem, ' '.repeat(33000) + problem)).newSyntaxError).toBe(false)
  const prior = { hash: codingDigest('unavailable'), size: 11 }
  const missing = await reviewCodingChange(
    'file.ts',
    Buffer.from(problem),
    codingDigest(problem),
    prior,
    async () => undefined,
    true,
  )
  expect(missing.newSyntaxError).toBe(false)
  expect(missing.syntax).toMatchObject({ status: 'not_checked', reason: 'regexp_not_attributed' })
  expect((await check('return }', problem)).newSyntaxError).toBe(true)
})

it('ignores strings, comments, division, a constructor and valid escaped regular expressions without executing code', async () => {
  const code = String.raw`// /[a\"]/u
const text = '/[a\"]/u'
const make = () => new RegExp(text)
const quotient = 2 / 3 / 1
export const pattern = /a\/b[/"\n]/u
throw Error('must not run')`
  expect((await check(code)).syntax?.status).toBe('no_syntax_errors')
})

it('leaves unsupported flags and oversized or excessive patterns to the actual runner', async () => {
  for (const code of [
    'export const next = /x/w',
    'export const long = /' + 'a'.repeat(2050) + '[z-a]/',
    'export const list = [' + '/a/,'.repeat(64) + '/[z-a]/]',
  ])
    expect((await check(code)).newSyntaxError).toBe(false)
})

it('keeps duplicate-method evidence even if both files contain an existing bad pattern', async () => {
  const prior = String.raw`const invalid = /[\"]/u` + '\nexport class Cart { total() {} }'
  const result = await check(prior.replace('total()', 'total() {} total()'), prior)
  expect(result.newSyntaxError).toBe(false)
  expect(result.duplicate).toHaveProperty('path', 'parse.ts')
})

it('distinguishes moving a bad literal from replacing it or adding a second occurrence', async () => {
  const bad = String.raw`/[\"]/u`
  const prior = 'const before = ' + bad
  expect((await check('\n' + prior, prior)).newSyntaxError).toBe(false)
  const replaced = await check('const next = /[z-a]/', prior)
  expect(replaced.newSyntaxError).toBe(true)
  const repeated = await check(prior + '\nconst again = ' + bad, prior)
  expect(repeated.newSyntaxError).toBe(true)
  expect(repeated.syntax).toMatchObject({ diagnostics: [{ line: 2, column: 15 }] })
})

it('keeps the existing TypeScript veto when the prior parser could not inspect the file', async () => {
  const result = await check('export const rules = )', '\u0000')
  expect(result.newSyntaxError).toBe(true)
})
