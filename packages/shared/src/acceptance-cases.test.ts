import { describe, expect, it } from 'vitest'
import { compileAcceptanceCases, compileNodeAcceptancePlan } from './acceptance-cases'

const command = { id: 'AC1', requirement: 'Add an empty name fallback', examples: [
  { argv: [''], before: '\n', after: 'guest\n' },
  { argv: ['Alice'], before: 'Alice\n', after: 'Alice\n' },
] }
const plan = { version: 1, entry: 'src/names.cjs', files: ['src/names.cjs'], criteria: [command] }

describe('reviewed acceptance examples', () => {
  it('creates a distinct change test and regression control with stable criterion IDs', () => {
    const compiled = compileNodeAcceptancePlan(plan)
    expect(compiled.cases).toEqual([
      { ...command.examples[0], id: 'AC1.1', criterionId: 'AC1', kind: 'change' },
      { ...command.examples[1], id: 'AC1.2', criterionId: 'AC1', kind: 'regression' },
    ])
    expect(compileAcceptanceCases(plan.criteria).cases).toEqual(compiled.cases)
    expect(compiled.requirements).toEqual(['AC1: Add an empty name fallback'])
  })
  it('rejects unmeasurable, ambiguous, malformed and oversized cases', () => {
    for (const criteria of [
      [], [command, command], [{ ...command, id: 'sk-' + 'a'.repeat(32) }], [{ ...command, examples: [command.examples[1]] }],
      [{ ...command, examples: [command.examples[0], command.examples[0]] }],
      [{ ...command, examples: [{ ...command.examples[0], after: '\uD800' }] }],
      [{ ...command, examples: [{ ...command.examples[0], after: '测'.repeat(3000) }] }],
      [{ ...command, examples: [{ ...command.examples[0], before: '\0' }] }],
      [{ ...command, examples: Array.from({ length: 25 }, (_, i) => ({ argv:[String(i)], before:'x', after:'y' })) }],
    ]) expect(() => compileAcceptanceCases(criteria)).toThrow()
  })
  it('allows only a bounded manifest and literal CLI arguments', () => {
    for (const name of ['../secret.js', '.env', 'cli.sh', '--eval.js', 'node_modules/tool.js', '/tmp/cli.js', 'src\\app.cjs']) {
      expect(() => compileNodeAcceptancePlan({ ...plan, files: [name], entry: name })).toThrow()
    }
    for (const patch of [{ files: ['missing.js'] }, { files: [plan.entry, plan.entry.toUpperCase()] },
      { files: [plan.entry, plan.entry + '/nested.js'] },
      { shell: 'other' }, { files: [plan.entry, '../config.json'] }, { version: 2 }]) {
      expect(() => compileNodeAcceptancePlan({ ...plan, ...patch })).toThrow()
    }
  })
})

it('uses all three channels for outcomes, retaining shorthand compatibility and canonical change labels', () => {
  const ok = { stdout: 'valid\n', stderr: '', exitCode: 0 }
  const bad = { stdout: '', stderr: 'Missing label\n', exitCode: 2 }
  const checks = compileAcceptanceCases([{ ...command, examples: [
    { argv: [], before: 'valid\n', after: structuredClone(ok) },
    { argv: ['--missing'], before: '', after: bad },
    { argv: ['--invalid'], before: bad, after: { ...bad, exitCode: 1 } },
    { argv: ['--same'], before: bad, after: structuredClone(bad) },
    { argv: ['--log'], before: bad, after: { ...bad, stderr: 'Invalid\n' } },
  ] }])
  expect(checks.cases.map(c => c.kind)).toEqual(['regression', 'change', 'change', 'regression', 'change'])
  for (const patch of [{ exitCode: 125 }, { exitCode: 126 }, { exitCode: 127 }, { exitCode: 137 }, { exitCode: 255 },
    { exitCode: null }, { exitCode: -1 }, { exitCode: 1.25 }, { exitCode: '2' }, { stderr: undefined },
    { stderr: '测'.repeat(2800) }, { stdout: '\uD800' }, { command: 'no' }]) {
    expect(() => compileAcceptanceCases([{ ...command, examples: [{ argv:[], before:'old', after: { ...bad, ...patch } }] }])).toThrow()
  }
})
