import type { StudioCase } from './definition'
export const issue323: StudioCase = {
  issue: 323,
  path: 'apps/desktop/electron/conversation-design-excerpts.ts',
  objective:
    'Implement designExcerpts for a bounded preview of literal shared clauses in the current design and this conversation’s saved revision inputs. Split each plain text into maximal pieces separated by ANY of newline, CR, 。！？；, trim surrounding whitespace. A clause must be identical as a whole in both documents, 6 to 160 UTF-16 units inclusive, and occur exactly once as a whole in body. Do not include headings (trimmed # prefix) or normalize/case fold/strip negations. Deduplicate proposals. Return at most three matches in body order with UTF-16 offsets into body (end exclusive, excluding whitespace and delimiters). Use linear passes without rescanning the body per proposal. No semantic approval or absence claim.',
  baseline:
    'export type DesignExcerpt = { start: number; end: number; quote: string }\n\n// Inputs were already redacted and bound to this conversation and exact design revision.\n// A matching excerpt is only a navigation aid, never an approval or decision.\nexport function designExcerpts(body: string, proposals: readonly string[]): DesignExcerpt[] {\n  return []\n}\n',
  setup: `const f=m.designExcerpts
const before='先突出正在处理的记录',target='焦点移到当前选中的筛选按钮'
const body='  '+before+'。\\r\\n🌱  留在原页；\\n  '+target+'！ '
const p=(s,t)=>({start:s.indexOf(t),end:s.indexOf(t)+t.length,quote:t})`,
  checks: [
    [
      'locate',
      `f(body,[target+'。'+before,target]).map(x=>[x.quote,body.slice(x.start,x.end)])`,
      [
        ['先突出正在处理的记录', '先突出正在处理的记录'],
        ['焦点移到当前选中的筛选按钮', '焦点移到当前选中的筛选按钮'],
      ],
    ],
    [
      'ends',
      `JSON.stringify(f('  abcdef。\\t甲乙丙丁戊己\\n',['甲乙丙丁戊己？abcdef']).map(x=>[x.start,x.end]))`,
      '[[2,8],[10,16]]',
    ],
    ['ambiguity', `f(target+'。 '+target,[target])`, []],
    ['negation', `[f('禁止'+target,[target]),f(target,['禁止'+target]),f(target,['xyz'+target+'!'])]`, [[], [], []]],
    ['privacy', `f('#123456。abcd。'+'x'.repeat(161),['#123456。abcd。'+'x'.repeat(161)])`, []],
    [
      'bounds',
      `f(['z'.repeat(160),'🌱🌱🌱','123456','7891011'].join('！'),['7891011；123456；🌱🌱🌱？'+'z'.repeat(160)]).map(x=>x.quote.length)`,
      [160, 6, 6],
    ],
    ['exact', `f('No Change。'+target,['No change','焦点移到当前  选中的筛选按钮'])`, []],
  ],
}
