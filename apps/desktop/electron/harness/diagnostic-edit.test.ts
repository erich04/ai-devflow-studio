// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { developmentState } from './development'
import { codingSourceDiagnostics } from '../coding-source-diagnostics'
import { applyDiagnosticEdit, diagnosticEdit } from './diagnostic-edit'
import type { Patch } from './exact-patch'
import { compareTestTypes } from './type-preview'

const path = 'units.test.mjs'
const api = 'catalog.ts'
const original = 'export function units() { return { detail: { amount: 1 } } }'
const updated = original.replace('amount: 1', 'amount: 2')
const read = "import { units } from './catalog.ts'"
const clean = [
  "\uFEFFimport assert from 'node:assert/strict'",
  "import test from 'node:test'",
  read,
  "test('two', () => {",
  '  const sample = units()',
  '  assert.equal(sample?.detail.amount, 2)',
  '  const unrelated = { amount: 9 }',
  '  assert.equal(unrelated.amount, 9)',
  '  /* 🌙 */ assert.equal(sample?.amount, 2)',
  '  assert.strictEqual(sample?.amount, 2)',
  '})',
  '',
].join('\r\n')
const broken = clean.replace('unrelated.amount, 9)', 'unrelated.amount, 9))')
const correct = clean.replaceAll('sample?.amount', 'sample?.detail.amount')
const close = { before: ')', after: '', diagnosticCount: 1 }
const fields = { before: 'amount', after: 'detail.amount', diagnosticCount: 2 }

it.runIf(process.platform === 'darwin')(
  'lets the developer choose a checked local edit, keeps the other assertions intact and requires a new run',
  async () => {
    const steps = [
      call('base', 'read_file', { path: api }),
      call('impl', 'write_file', { path: api, content: updated, expectedHash: codingDigest(original) }),
      call('author', 'write_file', { path, content: broken, expectedHash: '' }),
      call('syntax', 'apply_patch', { path, expectedHash: codingDigest(broken), ...close }),
      call('failed', 'run_test_plan', { waitMs: 9000 }),
      call('usage', 'apply_patch', { path, expectedHash: codingDigest(clean), ...fields }),
      call('rerun', 'run_test_plan', { waitMs: 9000 }),
    ]
    const turns: string[] = []
    const f = await codingHarnessFixture(
      async (req) => {
        turns.push(String(req.messages.at(-1)?.content))
        return steps.shift() ?? call('stop', 'report_blocked', { reason: 'end of test' })
      },
      'node --test original.test.mjs',
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction: 'Update the amount to two and add a regression. Run the saved tests.',
        baselineFiles: {
          [api]: original,
          'original.test.mjs': read + "\nimport assert from 'node:assert/strict'\nassert.ok(units().detail)\n",
        },
      },
    )
    try {
      await f.authorize({ profile: 'os_sandbox', network: 'none', includeNewTests: true })
      await f.executor.settled('coding')
      const session = (await f.store.getNativeCodingSession('native-coding'))!
      const result = (id: string) => session.toolReceipts.find((r) => r.id === id)?.result
      const state = (n: number) =>
        developmentState({ ...session, toolReceipts: session.toolReceipts.slice(0, n) }, 8)
      expect(result('author')).toMatchObject({
        nextPatch: { hash: codingDigest(broken), diagnosticEdit: close },
        sourceDiagnostics: [{ status: 'syntax_error' }],
      })
      expect(state(3).action).toContain('diagnosticCount')
      expect(turns[3]).toContain('diagnosticCount')
      expect(state(3).publicRun).toBeUndefined()
      expect(result('syntax')).toMatchObject({
        nextPatch: { hash: codingDigest(clean), diagnosticEdit: fields },
        sourceDiagnostics: [{ status: 'no_syntax_errors' }],
        typePreview: { scope: 'test_usage' },
      })
      expect(result('failed')).toMatchObject({ status: 'failed', exitCode: 1, candidateTests: [path] })
      for (const n of [4, 5]) {
        expect(state(n).action).toContain('diagnosticCount')
        expect(state(n).action).toContain('detail.amount')
        expect(state(n).publicRun).toBeUndefined()
      }
      expect(result('usage')).toMatchObject({ nextPatch: { hash: codingDigest(correct) } })
      expect(result('usage')).not.toHaveProperty('typePreview')
      expect(state(6).action).not.toContain('diagnosticCount')
      expect(state(6).publicRun).toBeUndefined()
      expect(result('rerun')).toMatchObject({ status: 'passed', exitCode: 0, candidateTests: [path] })
      // Exercise the real persisted receipt against stale or different requests.
      const active = { ...session, toolReceipts: session.toolReceipts.slice(0, 5) }
      const { revision } = result('syntax') as { revision: string }
      const current = { bytes: Buffer.from(clean), hash: codingDigest(clean) }
      const attempt = (patch: Patch, s = active, file = current, rev = revision) =>
        applyDiagnosticEdit(s, path, file, patch, { files: [] }, rev)
      expect(attempt(fields)).toBe(correct)
      for (const other of [
        close,
        { ...fields, before: 'other' },
        { ...fields, after: 'other.amount' },
        { ...fields, diagnosticCount: 1 },
        { ...fields, additional: [{ before: 'two', after: 'new' }] },
        { ...fields, beforeRange: { startLine: 1, limit: 10 } },
      ])
        expect(() => attempt(other)).toThrow(/diagnosticCount/)
      const binding = active.binding!
      const withoutTests = { ...binding }
      delete withoutTests.includeNewTests
      for (const changed of [
        { ...active, objectiveVersion: active.objectiveVersion + 1 },
        { ...active, id: 'other' },
        { ...active, binding: withoutTests },
        { ...active, binding: { ...binding, executionGranted: false } },
        { ...active, transcript: [] },
      ])
        expect(() => attempt(fields, changed)).toThrow(/diagnosticCount/)
      expect(() => attempt(fields, active, current, '0'.repeat(64))).toThrow(/diagnosticCount/)
      expect(() => attempt(fields, active, { ...current, bytes: Buffer.from(clean + ' ') })).toThrow(
        /diagnosticCount/,
      )
      expect(() =>
        applyDiagnosticEdit(
          active,
          path,
          current,
          fields,
          {
            files: [{ path, hash: current.hash, mode: 0o644, size: current.bytes.length }],
          },
          revision,
        ),
      ).toThrow(/diagnosticCount/)
      const tampered = structuredClone(active)
      const prior = tampered.toolReceipts[3]!.result as { typePreview: { issues: { line: number }[] } }
      prior.typePreview.issues[1]!.line = 8
      expect(() => attempt(fields, tampered)).toThrow(/diagnosticCount/)
    } finally {
      await f.executor.shutdown()
      await f.store.close()
      await rm(f.root, { recursive: true, force: true })
    }
  },
  30000,
)

it('withholds bulk edits on ambiguous, shadowed or unverified members, and on expected values', async () => {
  const compare = async (text: string, base = original) => {
    const issues = await compareTestTypes(updated, base, { source: text, specifier: './catalog.ts' })
    expect(issues?.length).toBeGreaterThan(0)
    expect(JSON.stringify(issues)).not.toContain('memberSpan')
  }
  const different = original.replace('detail', 'previous')
  await compare(clean, different)
  await compare(clean.replace('sample?.detail.amount', 'sample?.detail.price'))
  await compare(
    clean.replace(
      '  const sample',
      '  const assert = { equal: Object.is, strictEqual: Object.is }\n  const sample',
    ),
  )
  await compare(clean.replaceAll('sample?.amount, 2', '2, sample?.amount'))
  const other =
    '  const other = { detail: { amount: 2 }, total: { amount: 2 } }\n  assert.equal(other.detail.amount,2)\n  assert.equal(other.total.amount,2)'
  await compare(clean.replace('  const sample', other + '\n  const sample'))
}, 30000)

it('preserves old-only argument diagnostics when the test intentionally exercises a new option', async () => {
  const changed = updated.replace('units()', 'units(_verbose = false)')
  const input = clean.replace('sample = units()', 'sample = units(true)')
  const comparison = (source: string, baseline: string) =>
    compareTestTypes(source, baseline, { source: input, specifier: './catalog.ts' })
  const issues = await comparison(changed, original)
  expect(issues).toMatchObject([{ code: 2339 }, { code: 2339 }])
  expect(issues?.[0]).toHaveProperty('memberSpan')
  expect(JSON.stringify(await comparison(updated, original))).not.toContain('memberSpan')
  expect(JSON.stringify(await comparison(changed, original.replace('detail:', 'meta:')))).not.toContain(
    'memberSpan',
  )
}, 20000)

it.each(['other value', 'ambiguous return', 'same value on both sides', 'ambiguous on the baseline'])(
  'withholds an unsafe assertion change (%s)',
  async (condition) => {
    const another = (module: string) => module.replace('detail:', 'total: { amount: 0 }, detail:')
    let source = updated,
      baseline = original,
      text = clean
    if (condition === 'other value') {
      text = clean
        .replace('sample?.detail.amount', 'other.detail.amount')
        .replace('  const sample', '  const other = { detail: { amount: 2 } }\n  const sample')
    } else if (condition === 'same value on both sides') {
      text = clean.replaceAll('sample?.amount, 2', 'sample?.amount, sample?.detail.amount')
    } else {
      baseline = another(original)
      if (condition === 'ambiguous return') source = another(updated)
    }
    const issues = await compareTestTypes(source, baseline, { source: text, specifier: './catalog.ts' })
    expect(issues).toMatchObject([{ code: 2339 }, { code: 2339 }])
    expect(issues?.[0]).not.toHaveProperty('memberSpan')
  },
  10000,
)

it.each([
  'assert.equal(actual), expected)',
  'assert.equal(actual), transform(expected))',
  'assert.equal(actual),\n  transform(expected))',
])('withholds a repair that could detach an expected value from its assertion in %s', (text) => {
  const hash = codingDigest(text)
  const syntax = codingSourceDiagnostics(path, Buffer.from(text), hash)
  expect(syntax).toMatchObject({ status: 'syntax_error' })
  expect(diagnosticEdit(path, hash, text, syntax, undefined)).toBeUndefined()
})
