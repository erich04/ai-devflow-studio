import type { StudioCase } from './definition'
export const issue324: StudioCase = {
  issue: 324,
  path: 'apps/desktop/electron/proposal-review-parser.ts',
  objective:
    'Implement a strict diagnostic decoder for proposal review tool arguments. Parse JSON, return review_json on syntax errors. Root must be an object with only coverageReview (array), else review_envelope. Require nonempty unique expected ids and exactly one row per expected id, else review_cardinality. Validate rows in input order. Each must be a plain object with no keys except criterionId, status, reason and a string criterionId or review_item. Then require exact expected id or review_unknown_id, no repeats or review_duplicate_id, status must be one of the three literal strings in the type or review_status, reason must be a nonblank string at most 2000 UTF-16 units or review_reason. No coercion, partial findings or echoed data on failure. On success preserve order and wording for host redaction, including missing and contradiction. Never throw.',
  baseline:
    "export type ReviewFinding={criterionId:string;status:'covered'|'missing'|'contradiction';reason:string}\nexport type ReviewFailure='review_json'|'review_envelope'|'review_cardinality'|'review_item'|'review_unknown_id'|'review_duplicate_id'|'review_status'|'review_reason'\ntype Parsed={ok:true;findings:ReviewFinding[]}|{ok:false;reason:ReviewFailure}\n\nexport function parseReviewBody(raw:string, expected:readonly string[]):Parsed{\n return {ok:false,reason:'review_envelope'}\n}\n",
  setup: `const one={criterionId:'A',status:'covered',reason:'OK'}
const two={criterionId:'B',status:'contradiction',reason:'Rule is incompatible'}
const run=(rows,ids=['A','B'])=>m.parseReviewBody(JSON.stringify({coverageReview:rows}),ids)
const code=(...rows)=>run(rows).reason`,
  checks: [
    [
      'preserves',
      `run([two,one])`,
      {
        ok: true,
        findings: [
          { criterionId: 'B', status: 'contradiction', reason: 'Rule is incompatible' },
          { criterionId: 'A', status: 'covered', reason: 'OK' },
        ],
      },
    ],
    ['syntax', `m.parseReviewBody('{SECRET',['X'])`, { ok: false, reason: 'review_json' }],
    [
      'envelope',
      `['[]','null','{"coverageReview":[],"more":1}','{"coverageReview":{}}'].map(r=>m.parseReviewBody(r,['A']).reason)`,
      Array(4).fill('review_envelope'),
    ],
    [
      'cardinality',
      `[run([],[]),run([one]),run([one,two],['A','A'])].map(r=>r.reason)`,
      Array(3).fill('review_cardinality'),
    ],
    [
      'shape',
      `[code(null,two),code(one,{...two,criterionId:2}),code({...one,note:'private'},two)]`,
      Array(3).fill('review_item'),
    ],
    [
      'identity',
      `[code(one,{...one}),code(one,{...two,criterionId:'B '})]`,
      ['review_duplicate_id', 'review_unknown_id'],
    ],
    [
      'value',
      `[code(one,{...two,status:['covered']}),code({...one,status:'approved'},two),code(one,{...two,reason:' '}),code({...one,reason:'x'.repeat(2001)},two)]`,
      ['review_status', 'review_status', 'review_reason', 'review_reason'],
    ],
    ['max', `run([{...one,status:'missing',reason:'X'.repeat(2000)},two]).ok`, true],
  ],
}
