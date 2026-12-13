// Conditional challenges only. A lexical match cannot establish a conflict,
// settle the priority or change the gate. Excerpts retain their UTF-16 offsets.
type Span = { start: number; end: number; quote: string }
type Rule = {
  kind: 'target' | 'retain' | 'once'
  a: RegExp
  b: RegExp
  subject: RegExp
  challenge: string
}
export type ClarificationScenario = {
  kind: Rule['kind']
  mode: 'challenge' | 'test_exception'
  sources: [Span, Span]
  challenge: string
  exception?: Span
}
const rules: Rule[] = [
  {
    kind: 'target',
    a: /(?:焦点|选中项|光标|滚动位置).{0,40}(?:回到|恢复|移回|还原|返回)|(?:恢复|移回|重新聚焦|返回).{0,30}(?:焦点|选中项|光标|原行|滚动位置)|(?:restore|return|move)\s+(?:the\s+)?(?:focus|selection|cursor)/iu,
    b: /(?:应用|切换|恢复|执行|刷新|生效).{0,28}(?:筛选|过滤|分页|视图)|(?:筛选|过滤|分页|视图).{0,24}(?:切换|生效|应用|刷新)|(?:移除|隐藏|删除).{0,15}(?:行|元素|条目|目标|按钮)|(?:apply|switch|change).{0,28}(?:filter|page|view)|(?:hide|remove).{0,20}(?:item|row|element)/iu,
    subject: /焦点|选中|光标|原行|滚动|focus|cursor|selection/iu,
    challenge:
      '在一条记录上开始操作，期间请求把它排除在外的视图或移除动作。分别完成和取消操作，等界面更新后检查原目标是否仍存在。若原目标已消失，就不能再聚焦或选中它。核对替代目标和执行顺序。',
  },
  {
    kind: 'retain',
    a: /(?:任何|始终|原样|必须|仍须|完整).{0,18}(?:保留|恢复)|(?:retain|preserve).{0,22}(?:all|every|after)/iu,
    b: /(?:撤销|撤回|失效|过期|登出|注销).{0,32}(?:清空|删除|清除|销毁)|(?:revo[ck]|expiry|logout).{0,38}(?:purge|delete|clear|erase)/iu,
    subject: /权限|授权|撤销|草稿|保留|清空|删除|过期|revo[ck]|retain|erase/iu,
    challenge:
      '在数据尚未同步时撤销权限，再恢复访问。检查必须删除的范围是否覆盖唯一可恢复的副本。同一份数据若没有其他合法副本，清空后不能原样恢复。',
  },
  {
    kind: 'once',
    a: /(?:同一|相同|每个).{0,38}(?:只[能可]|至多|最多|仅).{0,15}(?:一|1)|(?:same|each).{0,30}(?:only one|at most once)/iu,
    b: /(?:每次|每个|重试).{0,30}(?:新建|独立创建|重新创建|独立生成)|(?:every|each).{0,24}(?:create|generate).{0,20}(?:new|fresh)/iu,
    subject: /重试|同号|唯一|重复|幂等|同一|retry|duplicate|idempoten/iu,
    challenge:
      '让第一次操作成功落库但响应中断，再带相同标识重试。分别核对请求日志条数与业务结果条数，同一业务结果不能既复用又新增。',
  },
]
const priority = /例外|优先于|改为|降级|除外|否则|兜底|优先级|改用|替代|fallback|instead|except|takes precedence/iu
function clauses(content: string) {
  const lines: Span[] = []
  let fence = '',
    ignoreDepth = 0
  for (const line of content.slice(0, 65536).matchAll(/[^\n\r]+/gu)) {
    const text = line[0],
      plain = text.trim()
    const marker = plain.match(/^(`{3,}|~{3,})/u)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence) && plain === marker) fence = ''
      continue
    }
    if (fence || plain.startsWith('>')) continue
    const heading = plain.match(/^(#{1,6})\s+(.+)$/u)
    if (heading) {
      if (ignoreDepth && heading[1]!.length <= ignoreDepth) ignoreDepth = 0
      if (
        !ignoreDepth &&
        /^(?:非目标|不在范围|non[- ]?goals?|out of scope|示例|examples?)\s*[:：]?$/iu.test(heading[2]!)
      )
        ignoreDepth = heading[1]!.length
      continue
    }
    if (ignoreDepth) continue
    // Replace only sentence-ending ASCII punctuation with a one-unit separator.
    for (const fragment of text.replace(/[.!?](?=\s|$)/gu, '。').matchAll(/[^。！？；]+/gu)) {
      const quote = fragment[0].trim()
      if (quote.length < 4 || quote.length > 400) continue
      const start = line.index + fragment.index + fragment[0].indexOf(quote)
      lines.push({ start, end: start + quote.length, quote })
      if (lines.length >= 512) return lines
    }
  }
  return lines
}
export function clarificationScenarios(content: string): ClarificationScenario[] {
  const lines = clauses(content)
  const probes: ClarificationScenario[] = []
  for (const rule of rules) {
    const first = lines.find((row) => rule.a.test(row.quote))
    if (!first) continue
    const second = lines.find((row) => row !== first && row.quote !== first.quote && rule.b.test(row.quote))
    if (!second) continue
    const exception = lines.find((row) => priority.test(row.quote) && rule.subject.test(row.quote))
    probes.push({
      kind: rule.kind,
      mode: exception ? 'test_exception' : 'challenge',
      sources: [first, second],
      challenge: rule.challenge,
      ...(exception ? { exception } : {}),
    })
  }
  return probes
}

// Only trusted, bounded labels and scenarios enter the instruction. Original
// text stays in REVIEW_SUBJECT, quoted by the model from the actual artifact.
export function interactionGuidance(content: string) {
  return clarificationScenarios(content)
    .map(
      (p) =>
        p.challenge +
        (p.exception
          ? ' 本文还有例外线索。先按例外推演，已能执行时仅建议回归测试。'
          : ' 若两个目标确实不能同时实现且未提供替代规则，由需求负责人确定优先级。'),
    )
    .join(' ')
}
