// @vitest-environment node
import { expect, it } from 'vitest'
import { checkFixtureInputs } from './fixture-inputs'
import { fieldRepair, checkFieldRepair } from './field-repair'
import { resolveVariation, type Variations } from './case-amendment'

const keys = ['id', 'kind', 'amount']
const contracts = [{ property: 'orders', keys, required: keys, shared: keys }]
const insert = "const x = build({orders:[{orderId: target.id,kind:'test',amount:2}]});expect(x).toBeTruthy()"
const authored = (text = insert) => ({
  scenario: 's1',
  baseline: 'fail',
  edits: [{ insert: text, line: 4, deleteCount: 0 }],
})
const history: Variations = new Map([['s1', authored()]])
let reason = ''
try {
  checkFixtureInputs(contracts, '', insert, 'save changes')
} catch (e) {
  reason = 's1: ' + (e as Error).message
}
const repair = (text: string, feedback = reason) =>
  fieldRepair(contracts, ['s1'], new Map([['s1', authored(text)]]), feedback)
const response = { scenario: 's1', baseline: 'fail', amend: { before: 'orderId:', after: 'id:' } }

it('isolates a private fixture key correction from the rest of the test and the full prompt', () => {
  expect(reason).toContain('requires id')
  const mode = repair(insert)!
  expect(mode).toBeDefined()
  const brief = JSON.stringify(mode.request)
  expect(brief).toContain('orderId')
  expect(brief).not.toContain('target.id')
  expect(brief).not.toContain('expect(x)')
  expect(brief.length).toBeLessThan(2400)
  expect(mode.request.messages).toHaveLength(1)
  checkFieldRepair(mode.inputs, response)
  expect(resolveVariation(response, history)).toMatchObject({
    edits: [{ insert: insert.replace('orderId:', 'id:') }],
  })
  expect(history.get('s1')).toEqual(authored())
  const bare = { ...response, amend: { before: 'orderId', after: 'id' } }
  checkFieldRepair(mode.inputs, bare)
  expect(resolveVariation(bare, history)).toEqual(resolveVariation(response, history))
})

it('leaves mixed, unbound or ambiguous edits on the regular repair path', () => {
  expect(repair(insert, 'Wrong reason')).toBeUndefined()
  expect(repair(insert, reason.replace('s1:', 's10:'))).toBeUndefined()
  expect(repair('const z={orderId:1};' + insert)).toBeUndefined()
  expect(repair(insert.replace('orderId:', 'id:'))).toBeUndefined()
  expect(fieldRepair(contracts, ['s1', 's2'], history, reason)).toBeUndefined()
  expect(fieldRepair([], ['s1'], history, reason)).toBeUndefined()
  expect(repair(insert.replace('orderId:', 'myorderId:'))).toBeUndefined()
  expect(repair(insert.replace('orderId:', 'orderId:alias.id, ...rest, value:'))).toBeUndefined()
})

it('allows only the specified token fixes when working with reduced evidence', () => {
  const fields = repair(insert)!.inputs
  for (const invalid of [
    { ...response, scenario: 's2' },
    { ...response, baseline: 'pass' },
    { ...response, amend: { before: 'orderId:', after: 'id: target.id,orderId:' } },
    { ...response, amend: { before: '2', after: '0' } },
    { ...response, amend: undefined },
    { ...response, edits: [] },
  ])
    expect(() => checkFieldRepair(fields, invalid)).toThrow()
  expect(() => checkFieldRepair(undefined, authored())).not.toThrow()
})
