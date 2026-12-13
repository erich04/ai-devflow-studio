import type { StudioCase } from './definition'
export const issue313: StudioCase = {
  issue: 313,
  path: 'apps/desktop/electron/memory-source-signal.ts',
  objective:
    'Implement retainedUserMatch for a bounded local diagnosis of an empty or timed out memory search. Trim needle; reject if outside 2..120 UTF-16 code units or blank. Inspect at most first 32 supplied documents. Require exact projectId, ownerUserId and bankId (all nonblank), sourceKind conversation, status retained and parseable retainedAt. Skip malformed or >49152 UTF-16 unit payloads. Payload must be JSON array, each message must be a non-null object with role user or assistant and string content; reject the whole document if any message malformed. Match the trimmed needle as exact case-sensitive substring within one user message. No joining messages. Never return text or identifiers, log, mutate or throw on malformed JSON.',
  baseline:
    "export type RetainedSlice = {\n  payload: string\n  status: string\n  sourceKind: string\n  projectId: string\n  ownerUserId: string\n  bankId: string\n  retainedAt?: string\n}\ntype Scope = Pick<RetainedSlice,'projectId'|'ownerUserId'|'bankId'>\n// Only a diagnostic bit. Never promote raw conversation text to a fact.\nexport function retainedUserMatch(scope: Scope, docs: readonly RetainedSlice[], needle: string): boolean {\n  return false\n}\n",
  setup: `const scope={projectId:'p',ownerUserId:'u',bankId:'b'}
const base={...scope,status:'retained',sourceKind:'conversation',retainedAt:'2026-11-01T02:05:11Z',payload:'[{"role":"user","content":"请检查 Alpha-442 用例"}]'}
const ask=(v={},q='Alpha-442')=>m.retainedUserMatch(scope,[{...base,...v}],q)
const msg=(role,content)=>({role,content})
const test=(...rows)=>ask({payload:JSON.stringify(rows)})`,
  checks: [
    [
      'scope',
      `['projectId','ownerUserId','bankId','status','sourceKind','retainedAt'].map(k=>ask({[k]:'wrong'}))`,
      Array(6).fill(false),
    ],
    [
      'role',
      `[test(msg('assistant','Alpha-442')),test(msg('user','Alpha-'),msg('user','442')),test(msg('user','Alpha-442'),null),test(msg('user','Alpha-442'),msg('system','x'))]`,
      [false, false, false, false],
    ],
    [
      'exact',
      `['Alpha-442','alpha-442','  Alpha-442  ','用例','请','   ','x'.repeat(121)].map(q=>ask({},q))`,
      [true, false, true, true, false, false, false],
    ],
    [
      'payload',
      `['{}','[','null',' '.repeat(49152)+base.payload,'[{"role":"user","content":["Alpha-442"]}]'].every(payload=>!ask({payload}))`,
      true,
    ],
    [
      'range',
      `[31,32].map(n=>m.retainedUserMatch(scope,[...Array(n).fill({...base,payload:'['}),base],'用例'))`,
      [true, false],
    ],
    ['empty', `m.retainedUserMatch({...scope,bankId:' '},[{...base,bankId:' '}],'用例')`, false],
  ],
}
