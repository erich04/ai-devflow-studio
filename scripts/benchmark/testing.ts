import { edit, type Case } from './definition'

function regression(
  id: string,
  fn: string,
  scope: string,
  source: string,
  smoke: string,
  tests: string,
  bugs: [string, string, string][],
  held = false,
): Case {
  const path = 'src/' + id + '.js',
    file = 'test/' + id + '.test.js'
  return {
    id,
    category: 'testing',
    split: held ? 'holdout' : 'development',
    origin: 'studio-test/' + id,
    objective:
      'Strengthen the existing node:test regression suite for ' +
      fn +
      ' by adding deterministic behavioral assertions using node:assert/strict. ' +
      scope +
      ' Keep the existing smoke behavior. Tests must pass on correct code and catch faulty implementations independently. Do not inspect source, subprocesses, test output or the environment.',
    files: {
      [path]: source + '\n',
      [file]:
        `import test from 'node:test'
import assert from 'node:assert/strict'
import { ` +
        fn +
        ` } from '../` +
        path +
        `'

` +
        smoke +
        '\n',
    },
    edits: [edit(file, smoke, smoke + '\n' + tests)],
    checks: [],
    mutants: bugs.map(([label, before, after]) => ({ label, path, before, after })),
  }
}

export const testing: Case[] = [
  regression(
    'quota-tests',
    'admit',
    'Exercise equality at the quota boundary and distinguish unknown usage from a real zero.',
    `export function admit(cap,spent,next) {
  if (spent==null || next==null) return 'unknown'
  return spent+next<=cap?'allow':'deny'
}`,
    `test('over',()=>assert.equal(admit(7,6,2),'deny'))`,
    `test('inclusive and unknown',()=>{
  assert.equal(admit(1,0,1),'allow')
  assert.equal(admit(1,null,0),'unknown')
  assert.equal(admit(3,1,undefined),'unknown')
})`,
    [
      ['threshold', '<=cap', '<cap'],
      ['missing', 'spent==null || next==null', '!spent || !next'],
      ['unknown', "return 'unknown'", "return 'allow'"],
    ],
  ),
  regression(
    'path-tests',
    'belongs',
    'Cover path-segment boundaries and legal names containing two dots. A literal parent segment is forbidden even when nested.',
    `export function belongs(base,name) {
  const parts=name.split('/')
  if (parts.includes('..')) return false
  return name===base || name.startsWith(base+'/')
}`,
    `test('nested',()=>assert.equal(belongs('docs','docs/a.md'),true))`,
    `test('segments',()=>{
  assert.equal(belongs('src','src2/x'),false)
  assert.equal(belongs('src','src/a/../b'),false)
  assert.equal(belongs('src','src/foo..js'),true)
})`,
    [
      ['boundary', "base+'/'", 'base'],
      ['parent', "parts.includes('..')", "parts[0]==='..'"],
      ['dots', "parts.includes('..')", "name.includes('..')"],
    ],
  ),
  regression(
    'stream-tests',
    'lines',
    'Cover split Unicode text records in string chunks, CRLF split across chunks, and an unterminated final record.',
    `export function lines(chunks) {
  const text=chunks.join('')
  const rows=text.split(/\\r?\\n/)
  if (rows.at(-1)==='') rows.pop()
  return rows
}`,
    `test('one',()=>assert.deepEqual(lines(['ok\\n']),['ok']))`,
    `test('chunks',()=>assert.deepEqual(lines(['数','据\\r','\\n末','尾']),['数据','末尾']))`,
    [
      ['carriage-return', '/\\r?\\n/', "'\\n'"],
      ['tail', "if (rows.at(-1)==='') rows.pop()", 'rows.pop()'],
      ['fragments', "chunks.join('')", "chunks.join('\\n')"],
    ],
  ),
  regression(
    'undo-tests',
    'undo',
    'Cover LIFO history including falsy values. Nothing in the input object or its history array can be mutated.',
    `export function undo(draft) {
  const history=draft.history.slice()
  if(!history.length) return draft
  return {value:history.pop(),history}
}`,
    `test('empty',()=>{
  const draft={value:'ok',history:[]}
  assert.equal(undo(draft),draft)
})`,
    `test('immutable',()=>{
  const d={value:5,history:[9,0]}
  assert.deepEqual(undo(d),{value:0,history:[9]})
  assert.deepEqual(d,{value:5,history:[9,0]})
})`,
    [
      ['lifo', 'history.pop()', 'history.shift()'],
      ['isolation', 'draft.history.slice()', 'draft.history'],
      ['empty-value', 'history.pop()', 'history.pop() || draft.value'],
    ],
  ),
  regression(
    'loader-tests',
    'load',
    'Cover async per-key deduplication within one load, output in original order including duplicates, and propagation of failures. Use awaited tests, no timers.',
    `export async function load(keys,fetch) {
  const cache=new Map()
  const lookup=k=>{
    if(!cache.has(k)) cache.set(k,fetch(k))
    return cache.get(k)
  }
  return Promise.all(keys.map(lookup))
}`,
    `test('empty',async()=>assert.deepEqual(await load([],async()=>null),[]))`,
    `test('order',async()=>{
  let calls=0
  const result=await load([2,1,2],async n=>{ calls++;return n*3 })
  assert.deepEqual(result,[6,3,6])
  assert.equal(calls,2)
  await assert.rejects(load([1],async()=>{throw Error('absent')}),/absent/)
})`,
    [
      ['dedupe', 'if(!cache.has(k)) ', ''],
      ['order', 'keys.map(lookup)', '[...new Set(keys)].map(lookup)'],
      ['failures', 'return cache.get(k)', 'return Promise.resolve(cache.get(k)).catch(()=>null)'],
    ],
    true,
  ),
]
