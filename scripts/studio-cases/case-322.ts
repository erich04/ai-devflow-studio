import type { StudioCase } from './definition'
export const issue322: StudioCase = {
  issue: 322,
  path: 'packages/shared/src/clarification-conflict.ts',
  objective:
    'Ground conflicts in the clarification review. Implement independentDecisions, a pure check over previously located quotes with UTF-16 offsets, end exclusive. Require exactly two quotes, one or both from current clarification subjectIds. Only subject sources and run-request are allowed. Quote texts must differ after trimming, collapsing whitespace and NFC; never case fold. Reject blank source or text, negative or non-safe offsets and lengths not equal to the original quote length. Same-source excerpts may touch but must not overlap. Accept either order, including two independent clauses in the same artifact. Do not infer semantic truth or priority.',
  baseline:
    'export type DecisionSpan = { sourceId: string; start: number; end: number; quote: string }\n\n// The caller has already located each quotation uniquely in current, redacted sources.\nexport function independentDecisions(quotes: readonly DecisionSpan[], subjectIds: readonly string[]): boolean {\n  return false\n}\n',
  setup: `const q=(quote,start=0,sourceId='doc')=>({sourceId,quote,start,end:start+quote.length})
const a=q('保存后更新库存')
const b=q('取消时恢复已删除行',a.end)
const test=(...args)=>m.independentDecisions(args,['doc','next'])`,
  checks: [
    ['one-artifact', `[test(b,a),test(a,b)]`, [true, true]],
    [
      'different-sources',
      `[test(a,q('保留所有旧行',0,'run-request')),test(q('保留所有旧行',1,'next'),a)]`,
      [true, true],
    ],
    ['cardinality', `[test(),test(a),test(a,b,q('third',99))]`, [false, false, false]],
    ['distinct', `[test(q('é  Rule'),q(' e\\u0301  \\n Rule  ',20)),test(q('Case'),q('case',8))]`, [false, true]],
    [
      'source',
      `[test(a,q('different',22,'old')),test(q('text',0,'run-request'),q('other',8,'run-request'))]`,
      [false, false],
    ],
    ['overlap', `[test(q('prefix'),q('fix more',3)),test(q('prefix'),q('full prefix text'))]`, [false, false]],
    [
      'offsets',
      `[test(a,q('bad',-2)),test(a,{...b,end:b.end+1}),test(a,q('invalid',6.5)),test(a,q('   ',99)),test(q('🌿home'),q('away',6))]`,
      [false, false, false, false, true],
    ],
  ],
}
