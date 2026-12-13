// A bounded exercise derived from the lost trace in #342, without a checkout.
export const path = 'trace.mjs'
export const spec = 'trace.test.mjs'
export const objective = [
  'Fix a long worker trace that loses the only recall when setup emits many operations. The supplied repository is complete.',
  'Named export retain(rows) in trace.mjs takes an array of plain records in chronological order. Each has a unique numeric id, an operation string from at most 15 distinct names, and status "ok" or "error".',
  'Return an array of the original records in input order, without mutating the input. Up to 64 records keep all. Above 64 retain exactly 64.',
  'Always retain the first 8 records and the first observation of every (operation, status) pair across the whole input. A record meeting both conditions counts only once. Fill the remaining slots with the most recent other records.',
  'Use only Node built-ins and ESM. Include a new public regression suite using node:test in trace.test.mjs that exercises the reported loss, both outcomes and boundaries. Run via node --test trace.test.mjs.',
].join(' ')
export const baseline = `export function retain(rows) {
  return rows.length <= 64 ? rows.slice() : rows.slice(0,8).concat(rows.slice(-56))
}
`
// This correct reference is never exposed to paid actors. Check developer
// and test author separately against the baseline, reference and two defects.
export const reference = `export function retain(rows) {
  const first=new Map()
  rows.forEach((r,i)=>{
    const key=JSON.stringify([r.operation,r.status])
    if(!first.has(key))first.set(key,i)
  })
  const keep=new Set([...Array(Math.min(8,rows.length)).keys(),...first.values()])
  for(let i=rows.length-1;i>=0&&keep.size<64;i--)keep.add(i)
  return rows.filter((_,i)=>keep.has(i))
}
`
export const mutants = {
  losesOutcome: reference.replace('[r.operation,r.status]', '[r.operation]'),
  losesOpening: reference.replace('Math.min(8,rows.length)', 'Math.min(1,rows.length)'),
}
export const publicRegression = `import test from 'node:test'
import assert from 'node:assert/strict'
import {retain} from './trace.mjs'
test('a middle failure should survive late noise',()=>{
 const rows=Array.from({length:100},(_,id)=>({id,operation:id===11?'recall':'read',status:id===12?'error':'ok'}))
 const out=retain(rows)
 assert.equal(out.length,64)
 assert.ok([7,11,12,99].every(id=>out.includes(rows[id])))
})
`
export const acceptance = `
  const {retain}=await import('./trace.mjs')
  const rows=Object.freeze(Array.from({length:121},(_,id)=>Object.freeze({id,operation:id===23?'recall':'read',status:id===27?'error':'ok'})))
  const result=retain(rows)
  check(Array.isArray(result))
  check(result.length===64)
  check(result.every((r,i)=>r===rows[i<8?i:i===8?23:i===9?27:i+57]))
  for(const n of [0,7,8,63,64]){
    const short=rows.slice(0,n)
    const kept=retain(short)
    check(kept.length===n && kept.every((r,i)=>r===short[i]))
  }
`
