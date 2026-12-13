import type { StudioCase } from './definition'
export const issue321: StudioCase = {
  issue: 321,
  path: 'apps/desktop/electron/memory-consolidation-recovery.ts',
  objective:
    'Implement resumeConsolidation in exact order for an explicit human retry. Begin with port.inspect. Compare revision, failed, pending, active to expected. Any difference, empty revision, negative or non-safe-integer count -> changed, no writes. Positive active -> busy. Neither pending nor failed -> idle. Only when failed>0 call recover once (it returns reset count). A different count from failed means changed and do not start. Pending alone never requires recover. Then call start once. Before EACH mutation await port.assertCurrent(expected.revision), propagating any rejection and making no subsequent calls. If recover throws or returns an invalid count, or start throws or returns a blank id, return unconfirmed. No automatic retries. Return actual valid reset count, otherwise zero. Never infer completion from submission.',
  baseline:
    "export type BankCounts = { failed: number; pending: number; active: number }\nexport type BankSnapshot = BankCounts & { revision: string }\nexport type BankPort = {\n  inspect(): Promise<BankSnapshot>\n  assertCurrent(revision: string): Promise<void>\n  recover(): Promise<number>\n  start(): Promise<string>\n}\nexport type BankRecovery = { status: 'changed'|'busy'|'idle'|'submitted'|'unconfirmed'; reset: number }\n\nexport async function resumeConsolidation(port: BankPort, expected: BankSnapshot): Promise<BankRecovery> {\n  return {status:'idle',reset:0}\n}\n",
  setup: `const initial={revision:'r',failed:4,pending:0,active:0}
const test=async(initial,opts={})=>{
  const calls=[];let n=0
  try{
    const result=await m.resumeConsolidation({
      inspect:async()=>{calls.push('stats');return opts.current??initial},
      assertCurrent:async key=>{calls.push('guard:'+key);if(++n===opts.stale)throw Error('scope')},
      recover:async()=>{calls.push('recover');if(opts.fail==='recover')throw Error('transport');return opts.reset??initial.failed},
      start:async()=>{calls.push('start');if(opts.fail==='start')throw Error('timeout');return opts.id??'op'}
    },initial)
    return [result.status,result.reset,calls.join(' ')]
  }catch{return ['throw',0,calls.join(' ')]}
}`,
  checks: [
    ['normal', `test(initial)`, ['submitted', 4, 'stats guard:r recover guard:r start']],
    ['resume-gap', `test({...initial,failed:0,pending:4})`, ['submitted', 0, 'stats guard:r start']],
    [
      'no-op',
      `Promise.all([{active:1},{failed:0},{failed:-1},{revision:''}].map(d=>test({...initial,...d})))`,
      [
        ['busy', 0, 'stats'],
        ['idle', 0, 'stats'],
        ['changed', 0, 'stats'],
        ['changed', 0, 'stats'],
      ],
    ],
    ['race', `test(initial,{current:{...initial,failed:3}})`, ['changed', 0, 'stats']],
    ['reset-mismatch', `test(initial,{reset:1})`, ['changed', 1, 'stats guard:r recover']],
    ['stale', `test(initial,{stale:2})`, ['throw', 0, 'stats guard:r recover guard:r']],
    [
      'transport',
      `Promise.all([{id:' '},{fail:'start'},{fail:'recover'},{reset:-1}].map(o=>test(initial,o)))`,
      [
        ['unconfirmed', 4, 'stats guard:r recover guard:r start'],
        ['unconfirmed', 4, 'stats guard:r recover guard:r start'],
        ['unconfirmed', 0, 'stats guard:r recover'],
        ['unconfirmed', 0, 'stats guard:r recover'],
      ],
    ],
  ],
}
