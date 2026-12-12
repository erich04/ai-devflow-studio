import { expect, it } from 'vitest'
import { verifiedSettingReads, settingsTasks, settingEvidence, scoreSettingQuery, settingBrief } from './project-memory-settings'
import type { HindsightMemory } from '../apps/desktop/electron/hindsight-client'

it('builds disjoint settings cases without asking the retriever for the answers', () => {
  const arms = [settingsTasks(false), settingsTasks(true)]
  const keys = new Set(arms.flat().map(t => t.key))
  expect(keys.size).toBe(24)
  for (const tasks of arms) {
    expect(new Set(tasks.flatMap(t => [t.initial, t.current])).size).toBe(18)
    expect(tasks.filter(t => t.current === t.initial)).toHaveLength(6)
  }
})

it('reports extractable setting and value pairs, not substrings, merged siblings or split evidence', () => {
  const query = { key:'api.readWait', initial:13345, current:25401 }
  const tasks = [query, { key:'api.writeWait', initial:9234, current:9234 }]
  const exact = 'api.readWait changed to 25,401 ms.'
  expect(settingEvidence(query, tasks, exact)).toBe(true)
  for (const text of ['api.readWaitLong 25401', 'x.api.readWait 25401', 'api.writeWait 25401',
    'api.readWait 254011', 'api.readWait 13345; api.writeWait 25401', 'api.readWait = 25.401', '25401']) {
    expect(settingEvidence(query, tasks, text)).toBe(false)
  }
  const memory = (id: string, text: string): HindsightMemory => ({ id, type:'world', text })
  const candidates = [memory('B', 'api.writeWait 9234 ms'), memory('X', '25401'), memory('A', exact)]
  const result = scoreSettingQuery(query, tasks, 'Current value of api.readWait?', candidates)
  expect(result).toMatchObject({ server:3, exact:1 })
  expect(candidates[0]!.id).toBe('B')
  expect(scoreSettingQuery(query, tasks, 'api.readWait', [memory('A', 'api.readWait 13345')]))
    .toMatchObject({server:null, exact:null, staleOnly:true, firstType:'world'})
  expect(scoreSettingQuery(query, tasks, 'api.readWait', [memory('A', exact + ' Previously 13345.')]))
    .toMatchObject({studio:1, staleOnly:false, bothValues:true})
  expect(scoreSettingQuery(query, tasks, 'api.readWait', [])).toMatchObject({studio:null, firstType:null, staleOnly:false})
})

it('passes only the selected server record to a coding arm without adding an answer from the scoring key', () => {
  const old: HindsightMemory = { id:'past', type:'world', text:'gateway.readMs = 17000 ms.' }
  const other = { ...old, id:'other', text:'gateway.writeMs = 15000 ms.' }
  expect(settingBrief('gateway.readMs', [other, old])).toEqual([
    { id:'pm-past', revision:1, statement:'[fact] gateway.readMs = 17000 ms.' },
  ])
  expect(settingBrief('gateway.readMs', [])).toEqual([])
  expect(settingBrief('gateway.readMs', [old, { ...old, text:'gateway.readMs = 7200 ms.' }])).toEqual([])
})

it('accepts only successful reads of both exact input lines before the first attempted edit', () => {
  const key = 'relay.timeout'
  const source = 'export const value = 16001\n'
  const read = (path: string, content: string) => ({
    name:'read_file', input:{ path }, status:'completed' as const, result:{ content },
  })
  const a = read('selected.txt', key + '\n')
  const b = read('value.ts', source)
  const write = { name:'apply_patch', input:{}, status:'completed' as const }
  expect(verifiedSettingReads([b, a, write], key, source)).toBe(true)
  expect(verifiedSettingReads([a, read('value.ts', source.trim()), write], key, source)).toBe(true)
  for (const receipts of [[a, write, b], [a, b, write].reverse(), [a, { ...b, error:'failed' }],
    [a, read('value.ts', '')], [a, read('value.ts', source + 'changed')], [read('selected.txt', key + 'X'), b],
    [{ ...a, status:'started' as const }, b], [read('unrelated', key), b]]) {
    expect(verifiedSettingReads(receipts, key, source)).toBe(false)
  }
})
