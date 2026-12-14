import { redactSensitiveText } from '@ai-devflow/shared'

// A symbol outside the catalog can connect the request, prior report and a
// current read. Require an explicit, unambiguous identifier from the user.
// Never extract a query, instruction or code fragment from a memory.
export function requestedSymbol(text: string) {
  if (
    text.length > 8000 ||
    /[?？]/u.test(text) ||
    !/(?:修复|修正|修改|调整|实现|添加|改进|新增|支持|优化|\b(?:fix|repair|update|implement|add|improve|change)\b)/iu.test(
      text,
    )
  )
    return
  const names = new Set([...text.matchAll(/`([^`\n]{1,100})`/gu)].map((m) => m[1]!))
  if (names.size !== 1) return
  const name = [...names][0]!
  if (
    !/^[A-Za-z][a-zA-Z0-9_]{4,47}$/u.test(name) ||
    !/[a-z](?:[A-Z]|_[a-z])/u.test(name) ||
    /(?:token|password|credential|secret|api_?key|private|cookie|authorization|bearer)/iu.test(name) ||
    redactSensitiveText(text).redacted
  )
    return
  return name
}

const topic = '历史故障 已验证修复 回归案例 regression incident '
export function symbolIntent(request: string) {
  const key = requestedSymbol(request)
  return key ? topic + key : undefined
}

// A separate recall topic may only repeat what the main redacted and
// clipped query would already send to the same bank.
export function withinRecallQuery(probe: string | undefined, query: string) {
  return !probe?.startsWith(topic) || query.includes('`' + probe.slice(topic.length) + '`')
}

// Token boundaries are case-sensitive and include the JS $ and _ characters.
export function mentions(text: string, name: string) {
  return text.match(/[A-Za-z_$][A-Za-z0-9_$]*/gu)?.includes(name) === true
}

export function relatedIncident(request: string, statements: readonly string[]) {
  const name = requestedSymbol(request)
  if (!name) return
  let incident = false,
    mitigation = false
  for (const statement of statements.slice(0, 32)) {
    for (const part of statement.slice(0, 8000).split(/[。！？!?;\n；]|\.\s/gu)) {
      if (
        part.length > 220 ||
        !mentions(part, name) ||
        /未发生|没有|并非|如果|假设|是否|可能|不存在|尚未|无需|未修复|\b(?:never|not|no|if|could|might|possible|hypothetical|would)\b/iu.test(
          part,
        )
      )
        continue
      incident ||=
        /故障|缺陷|回归失败|错误地|报错|线上事故|误判|\b(?:incident|regression|defect|bug|crashed)\b/iu.test(part)
      mitigation ||= /已修复|修复后|验证通过|已解决|\b(?:resolved|fixed|corrected)\b/iu.test(part)
    }
  }
  if (!incident) return
  return {
    risk: 'symbol_regression' as const,
    incident,
    mitigation,
    experiment:
      '核对需求点名的函数及其调用者。用历史故障的最小输入和正常输入各写一个断言，复现后再修复。以当前需求和代码为准。',
  }
}
