// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { fixtureInputContracts, checkFixtureInputs, inputShapeAdvice } from './fixture-inputs'
import { InvalidFixtureDraft } from '../native-coding-fixture-cases'

const contract = `export interface Dispatch {
  shipments: ReadonlyArray<{ id: string; region: string; boxes: number; size?:number }>
}`
const subject = {
  path: 'src/cart.ts',
  source:
    "import type { Dispatch } from './schema.js'\nexport function send(v:Dispatch){return v.shipments[0]?.id}",
}
async function contracts(extra = '', name = 'src/schema.ts') {
  const files = new Map([
    [name, contract + extra],
    ['.env/private.ts', 'export type Leak={shipments: Array<{shipmentId:string}>}'],
  ])
  const manifest = [...files].map(([path, text]) => ({ path, size: text.length, hash: codingDigest(text) }))
  const get = async (hash: string) => {
    const entry = manifest.find((f) => f.hash === hash)!
    expect(entry.path).not.toContain('.env')
    return Buffer.from(files.get(entry.path)!)
  }
  return fixtureInputContracts(
    [{ ...subject, source: subject.source + "\nimport type {Leak} from '../.env/private'" }],
    manifest,
    get,
  )
}
const valid = 'const item = {id: order.id, region: "CN", boxes: 1}; send({shipments:[item]})'
const invalid = valid.replace('id:', 'shipmentId:')

describe('baseline input contracts for generated verification scenarios', () => {
  it('rejects invented aliases for an unambiguous required field and reveals no fixture data', async () => {
    const shapes = await contracts()
    expect(shapes).toHaveLength(1)
    for (const code of [invalid, 'send({shipments:[{shipmentId: order.id,region: "US",boxes: 8}]})']) {
      const check = () => checkFixtureInputs(shapes, valid, code, 'Handle multiple shipments')
      expect(check).toThrow(InvalidFixtureDraft)
      expect(check).toThrow(/shipments.*\bid\b.*shipmentId/u)
      expect(check).not.toThrow(/order|CN|US/u)
    }
  })
  it('leaves assertions, broken-input cases, explicit renames, inherited data and untouched controls alone', async () => {
    const shapes = await contracts()
    for (const [control, variant, approved] of [
      [valid, valid, ''],
      [invalid, invalid + '; check()', ''],
      [valid, invalid, 'Rename to shipmentId'],
      [valid, invalid, '拒绝缺少字段的输入'],
      [valid, invalid, 'Detect malformed jobs'],
      [valid, invalid.replace('shipmentId:', '...known, shipmentId:'), ''],
      [valid, 'expect(send({})).toEqual({shipments:[{shipmentId: order.id,region: "US",boxes: 8}]})', ''],
      [valid, invalid.replace('shipments:', 'history:'), ''],
      [valid, invalid.replace('order.id', 'order.name'), ''],
    ])
      expect(() => checkFixtureInputs(shapes, control!, variant!, approved!)).not.toThrow()
  })
  it('declines ambiguous definitions and ignores unimported files', async () => {
    const shapes = await contracts(
      'export interface Other { shipments: {shipmentId: string;region:string;boxes:number}[] }',
    )
    expect(() => checkFixtureInputs(shapes, valid, invalid, '')).not.toThrow()
    expect(await contracts('', 'src/not-imported.ts')).toEqual([])
  })
})

it('uses only fields shared by a public summary and a detailed array when detecting an alias', async () => {
  const entry = 'type Detailed = { id:string;region:string;boxes:number;internal:string }'
  const contract = 'export type Truck = { shipments: Detailed[] }'
  const shapes = await contracts(entry + contract)
  const nested = 'send({manifest:{shipments:[{shipmentId: order.id,region: "US",boxes: 8}]}})'
  for (const variation of [invalid, nested]) {
    expect(() => checkFixtureInputs(shapes, valid, variation, 'Display shipment summaries')).toThrow(
      /requires id.*shipmentId/,
    )
  }
  // An overlapping field found only on one of the two records is insufficient.
  const limited = await contracts('export type Summary = { shipments: { id:string;region:string;cost:number }[] }')
  expect(() => checkFixtureInputs(limited, valid, invalid, '')).not.toThrow()
  for (const fields of [
    'shipmentId?:string;id:string;region:string;boxes:number',
    'id?:string;region:string;boxes:number',
    'id:string;region:string;boxes:number;[extra:string]:unknown',
  ]) {
    const ambiguous = await contracts('export type Summary = { shipments: {' + fields + '}[] }')
    expect(() => checkFixtureInputs(ambiguous, valid, invalid, '')).not.toThrow()
  }
})

const orderSchema = `
export type ParcelDetail = { references: Array<{ id:string; status:string; updatedAt:string }>; state:string; owner:string }
export type Parcel = {id: string; routeId:string; createdAt:string; report?:ParcelDetail; accessToken?:string }
export type Route = { activeParcels: readonly Parcel[] }`
it('projects named public record fields from the same baseline, including nested collections', async () => {
  const known = await contracts(orderSchema)
  const note = inputShapeAdvice(known, 'Implement latest({routeId,parcels}) and preserve behavior.')
  expect(note?.records).toHaveLength(1)
  expect(note?.records[0]).toMatchObject({
    requested: 'parcels',
    baseline: 'activeParcels',
    relation: 'similar',
    required: ['createdAt', 'id', 'routeId'],
    optional: ['report'],
    nested: expect.arrayContaining([
      expect.objectContaining({ path: 'report.references[]', required: ['id', 'status', 'updatedAt'] }),
    ]),
  })
  expect(JSON.stringify(note)).not.toMatch(/accessToken|private|import type|\/schema/)
  // Similar collection names are a clue, never proof that two interfaces are identical.
  expect(() =>
    checkFixtureInputs(known, valid, 'send({parcels:[{parcelId:row.id,routeId:r,createdAt:t}]})', 'parcels'),
  ).not.toThrow()
})
it('prefers the exact collection name and ignores ambiguous suffixes, partial matches, and unrelated tasks', async () => {
  const known = await contracts(orderSchema + '\nexport type Customer = {otherParcels: Parcel[]}')
  expect(inputShapeAdvice(known, 'parcels')).toBeUndefined()
  expect(inputShapeAdvice(known, '按 activeParcels 分组')?.records[0]?.relation).toBe('exact')
  expect(inputShapeAdvice(known, 'routeId or moreactiveParcels')).toBeUndefined()
  const repeated = await contracts(orderSchema + '\nexport type Other = {activeParcels: string[]}')
  expect(inputShapeAdvice(repeated, 'activeParcels')).toBeUndefined()
})
it('bounds private schema advice even with nested or recursive imports and many parameters', async () => {
  const fields = Array.from({ length: 14 }, (_, i) => 'shipments' + i)
  const extras =
    'export interface Node {id:string; at:string; body:string; child:Node; children:Node[]}\nexport type Records = {' +
    fields.map((f) => f + ':Node[]').join(';') +
    '}'
  const known = await contracts(extras)
  const note = inputShapeAdvice(known, fields.join(','))
  expect(note?.records.length).toBeGreaterThan(0)
  expect(note!.records.length).toBeLessThanOrEqual(3)
  expect(JSON.stringify(note).length).toBeLessThanOrEqual(2000)
})

it('places directly relevant nested input records and their parents before unrelated fields', async () => {
  const fields = Array.from(
    { length: 11 },
    (_, i) => 'other' + i + '?: { id:string; source:string; label:string }',
  )
  const known = await contracts(
    orderSchema.replace('report?:ParcelDetail', fields.join(';') + '; report?:ParcelDetail'),
  )
  const outer = inputShapeAdvice(known, 'latest({parcels}) checks the references in the report.')
  const paths = outer?.records.find((r) => r.requested === 'parcels')?.nested.map((n) => n.path)
  expect(paths?.slice(0, 2)).toEqual(['report', 'report.references[]'])
  expect(paths!.length).toBeLessThanOrEqual(8)
  expect(JSON.stringify(outer).length).toBeLessThanOrEqual(2000)
})
