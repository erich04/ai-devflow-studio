import { expect, it, vi } from 'vitest'
import { compileNodeAcceptanceBrief, proposeNodeExamples } from './acceptance-brief'

const error = { id:'E', requirement:'Report errors', kind:'change', requiredArgv:[['--unknown'], ['']] }
const control = { id:'D', requirement:'Keep default', kind:'regression', examples:[{ argv:[], after:'Blue\n' }] }
const brief = { version:1, entry:'cli.cjs', files:['cli.cjs'], contract:'Only web or the default is valid.', criteria:[error, control] }
const example = (arg: string) => ({ argv:[arg], after:{ exitCode:2, stdout:'', stderr:'Unknown\n' } })
const reply = (args: string[]) => ({ criteria:[{ id:'E', examples: args.map(example) }] })

it('permits the model to set outcomes only and assigns case numbers in the operator’s order', async () => {
  expect(compileNodeAcceptanceBrief(brief)).toEqual(brief)
  await expect(proposeNodeExamples(brief)).rejects.toThrow(/enable/)
  const result = await proposeNodeExamples(brief, async prompt => {
    expect(prompt).toEqual({ contract:brief.contract, criteria:[error] })
    prompt.criteria[0]!.requiredArgv![1]![0] = 'altered'
    return reply(['', '--unknown'])
  })
  expect(result.criteria).toEqual([
    { id:'E', requirement:'Report errors', kind:'change', examples:[example('--unknown'), example('')] }, control,
  ])
  expect(brief.criteria[0]).toMatchObject({ requiredArgv:[['--unknown'], ['']] })
})

it('refuses dropped, substituted, duplicated or extra cases even with the correct criterion id', async () => {
  for (const args of [['--unknown'], ['--unknown','x'], ['',''], ['','--unknown','web']]) {
    await expect(proposeNodeExamples(brief, async () => reply(args))).rejects.toThrow(/requiredArgv/)
  }
})

it('rejects conflicts and ambiguous, oversized or sensitive arguments before contacting a provider', async () => {
  const suggest = vi.fn()
  for (const requiredArgv of [[], [[]], [['a'],['a']], [[42]], '--invalid', [['token=sk-' + 'a'.repeat(48)]],
    [['a'.repeat(2049)]], Array.from({ length:24 }, (_, index) => [String(index)])]) {
    await expect(proposeNodeExamples({ ...brief, criteria:[{ ...error, requiredArgv }, control] }, suggest)).rejects.toThrow()
  }
  await expect(proposeNodeExamples({ ...brief, criteria:[{ ...error, examples:control.examples }] }, suggest)).rejects.toThrow()
  expect(suggest).not.toHaveBeenCalled()
})

it('reserves requested positions when some model examples are unconstrained', async () => {
  const both = { ...brief, criteria:[{ id:'any', requirement:'Example', kind:'change' }, error] }
  const choices = (arg: string) => async () => ({ criteria:[{ id:'any', examples:[example(arg)] }, ...reply(['', '--unknown']).criteria] })
  await expect(proposeNodeExamples(both, choices(''))).rejects.toThrow()
  const response = await proposeNodeExamples(both, choices('other'))
  expect(response.criteria.map(row => row.examples.length)).toEqual([1, 2])
})
