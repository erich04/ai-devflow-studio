// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { draftServiceAcceptance } from './service-drafting'
import { compileDeliveryPlan } from './verified-delivery'
import type { ServiceProbe } from './service-checks'

const paths = ['private.py']
const unit = { layer: 'unit', paths, file: 'private.py', symbol: 'upper' }
const api = { layer: 'api', paths, method: 'GET', path: '/items', field: 'q' }
const browser = {
  layer: 'browser',
  paths,
  path: '/',
  result: 'message',
  field: 'value',
  submit: 'go',
  action: '/preview',
}
const brief = {
  version: 2,
  orgId: 'private-org',
  projectId: 'private-project',
  files: { 'private.py': '# private source' },
  entry: 'private.py',
  contract: 'The page, JSON endpoint and function uppercase their inputs.',
  criteria: [
    { id: 'TITLE', kind: 'change', requirement: 'Use upper case.', targets: [unit, api, browser] },
    { id: 'KEEP', kind: 'regression', requirement: 'Punctuation stays unchanged.', targets: [unit] },
  ],
}
const cases = [
  { id: 'TITLE.1', input: 'hi', after: 'HI' },
  { id: 'TITLE.2', input: 'hi&x=1', after: { status: 200, body: { title: 'HI&X=1' } } },
  { id: 'TITLE.3', input: 'hi', after: 'HI' },
  { id: 'KEEP.1', input: '!', after: '!' },
]
const observe = async (_files: Record<string, string>, _entry: string, _args: string[], probe?: ServiceProbe) => ({
  stdout: JSON.stringify(
    probe?.layer === 'api'
      ? { status: 200, body: { title: 'hi&x=1' } }
      : probe?.layer === 'unit'
        ? probe.args[0]
        : probe?.form?.value,
  ),
  stderr: '',
  exitCode: 0,
  truncated: false,
  timedOut: false,
})

it('compiles scoped service drafts from a public contract, observes the baseline locally and preserves reviewed order', async () => {
  const suggest = vi.fn(async (_intent: unknown) => ({ cases: [...cases].reverse() }))
  const observed = vi.fn(observe)
  const { draft, cases: result } = await draftServiceAcceptance(brief, observed, suggest)
  expect(suggest).toHaveBeenCalledOnce()
  expect(JSON.stringify(suggest.mock.calls)).not.toMatch(/private|\/items|\/preview|message|hi&x/)
  expect(JSON.stringify(observed.mock.calls)).not.toContain('HI')
  expect(compileDeliveryPlan(draft).cases.map((row) => row.kind)).toEqual(['change', 'change', 'change', 'regression'])
  expect(result.map((row) => row.id)).toEqual(cases.map((item) => item.id))
  expect(draft.criteria[0]?.examples[1]).toMatchObject({
    before: { status: 200, body: { title: 'hi&x=1' } },
    probe: { path: '/items?q=hi%26x%3D1' },
  })
})

it('supports deterministic operator inputs with no provider and does not accept fabricated baseline evidence', async () => {
  const manual = {
    ...brief,
    criteria: brief.criteria.map((row) => ({
      ...row,
      targets: row.targets.map((binding, i) => {
        const { input, after } = cases.find((item) => item.id === row.id + '.' + (i + 1))!
        return { ...binding, example: { input, after } }
      }),
    })),
  }
  const suggest = vi.fn()
  const result = await draftServiceAcceptance(manual, observe, suggest)
  expect(suggest).not.toHaveBeenCalled()
  expect(result.cases).toHaveLength(4)
  await expect(draftServiceAcceptance(brief, observe)).rejects.toThrow()
  await expect(
    draftServiceAcceptance(brief, observe, async () => ({ cases: cases.map((c) => ({ ...c, before: 'forged' })) })),
  ).rejects.toThrow()
  await expect(
    draftServiceAcceptance(brief, observe, async () => ({
      cases: cases.map((c) => (c.id === 'KEEP.1' ? { ...c, after: 'changed' } : c)),
    })),
  ).rejects.toThrow(/KEEP.1/)
  await expect(
    draftServiceAcceptance(
      brief,
      async (...args) => ({ ...(await observe(...args)), timedOut: true }),
      async () => ({ cases }),
    ),
  ).rejects.toThrow()
})

it('rejects changed targets, missing tests, private inputs and malformed expectations before any execution', async () => {
  const run = vi.fn(observe)
  for (const proposal of [
    cases.slice(1),
    [...cases, cases[1]],
    [...cases.slice(1), cases[1]],
    cases.map((row) => ({ ...row, probe: { layer: 'api', path: '/new' } })),
    cases.map((row) => ({ ...row, after: 'bad endpoint response' })),
  ]) {
    await expect(draftServiceAcceptance(brief, run, async () => ({ cases: proposal }))).rejects.toThrow()
  }
  const model = vi.fn(async () => ({ cases }))
  for (const bad of [
    { ...brief, contract: 'Read /Users/private/secret.txt' },
    { ...brief, files: { '../private.py': 'bad' } },
    { ...brief, criteria: [{ ...brief.criteria[0], targets: [{ ...api, path: 'https://untrusted.invalid' }] }] },
  ]) {
    await expect(draftServiceAcceptance(bad, run, model)).rejects.toThrow()
  }
  expect(run).not.toHaveBeenCalled()
  expect(model).not.toHaveBeenCalled()
})

it('identifies a malformed API expectation without quoting untrusted output', async () => {
  const run = vi.fn(observe)
  const rejected = draftServiceAcceptance(brief, run, async (context) => {
    expect(context.cases[1]?.afterFormat).toContain('status')
    return { cases: cases.map((c) => (c.id === 'TITLE.2' ? { ...c, after: 'private response' } : c)) }
  })
  await expect(rejected).rejects.toThrow(/TITLE\.2.*status.*body.*string/)
  await expect(rejected).rejects.not.toThrow(/private response/)
  expect(run).not.toHaveBeenCalled()
})
