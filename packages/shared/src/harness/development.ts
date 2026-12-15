export type DevelopmentFailure = 'syntax' | 'duplicate_implementation' | 'assertion' | 'test_design' | 'test_import' | 'environment' | 'preparation' | 'timeout' | 'stale' | 'interrupted' | 'command'

interface DevelopmentFacts {
  remaining: number
  reads: number
  writes: number
  consecutiveReads: number
  repeats: number
  checked?: boolean
  failure?: DevelopmentFailure
}

/** Deterministic from public receipts. This can guide a turn, never accept
 * delivery, authorize a command, or request extra tokens. */
export type DevelopmentStep = 'clarify' | 'investigate' | 'implement' | 'verify' | 'propose' | 'refresh' | 'repair_syntax' |
  'repair_behavior' | 'repair_implementation' | 'repair_import' | 'inspect_types' | 'inspect_environment' | 'narrow_check' | 'diagnose' | 'add_regression' | 'replan' | 'reconcile'

export function decideDevelopment(facts: DevelopmentFacts): { next: DevelopmentStep; action: string } {
  const { failure, reads, writes, remaining, consecutiveReads, repeats } = facts
  if (failure && repeats >= 2) return {
    next: 'replan', action: 'Same failure again. Discard the failed assumption, inspect the caller or contract and try a smaller different change. Keep the failing case.',
  }
  switch (failure) {
    case 'syntax': return { next: 'repair_syntax', action: 'Read both sides of the reported location. Fix unmatched tokens before a new run.' }
    case 'duplicate_implementation': return { next: 'repair_implementation', action: 'Inspect both reported declarations. If the edit introduced a second body, combine the behaviors in one implementation. Keep any needed overload signatures.' }
    case 'assertion': return { next: 'repair_behavior', action: 'Trace the failing input from its public call site. Compare expected and observed behavior. Preserve the failing assertion.' }
    case 'test_design': return { next: 'add_regression', action: 'Exercise the changed public route. Include an input distinguishing the old behavior. Assert an observable output.' }
    case 'test_import': return { next: 'repair_import', action: 'Check the extension in the new test import. Keep the assertions and rerun the saved tests.' }
    case 'environment': return { next: 'inspect_environment', action: 'Check the missing dependency, working directory or denied resource in the log. Use only granted paths. Preserve the tests and sandbox.' }
    case 'preparation': return { next: 'inspect_environment', action: 'The suite did not run. Check dependencies, runner and working directory. Avoid speculative product changes.' }
    case 'timeout': return { next: 'narrow_check', action: 'Check whether a process is still running. Isolate a single failing case within existing limits.' }
    case 'stale': return { next: 'refresh', action: 'Read current bytes and hash, then rebase the intended hunk on them.' }
    case 'interrupted': return { next: 'reconcile', action: 'Read the pending receipt before starting another command or editing.' }
    case 'command': return { next: 'diagnose', action: 'Inspect the failure log and locate the first actionable cause before editing.' }
  }
  if (writes && (facts.checked || remaining <= 2)) return {
    next: 'propose', action: 'Check uncovered criteria and propose the exact revision for host verification. State unexecuted checks.',
  }
  if (writes) return { next: 'verify', action: 'Finish related call sites and regression coverage, then run the smallest decisive check.' }
  if (reads && (consecutiveReads >= 3 || remaining <= 4)) return {
    next: 'implement', action: 'Use observed source to make a minimal coherent edit. If still uncertain, resolve one specific missing fact or ask.',
  }
  return { next: 'investigate', action: 'Locate the entry point, its consumers and an existing executable example.' }
}

function hasTieBreak(row: string) {
  // Look for an explicit secondary rule. Equality on its own may be a
  // deduplication or validation condition with no ranking involved.
  return row.split(/[.!?;。！？；\n]/u).some(clause => {
    if (/\b(?:not|no|never|don't|avoid|without|ignore)\b|(?:不必|不要|无需|不得|禁止|不限顺序)/iu.test(clause)) return false
    return /\b(?:break(?:ing)?\s+(?:the\s+)?ties?\s+(?:by|using|with)|tie[- ]breaker|ties?\s+(?:are\s+)?(?:broken|resolved)\s+(?:by|using|with))\b/iu.test(clause)
      || /(?:同分|平分|平局|并列|同(?:次数|票数|分数)|(?:库存|次数|票数|分数|得分|价格|权重|优先级|排名|距离|数量)(?:相同|相等))(?:时|的情况下|则)?[，, ]*(?:再|优先|按|根据|比较|选|取|以)/u.test(clause)
  })
}

export type RequirementProbe = {
  risk: 'incompatible' | 'target_removed' | 'filtered_total' | 'stale_result' | 'tie_break' | 'boundary' | 'unspecified'
  sources: number[]
  example: string
}

/** Conservative prompts for constructing counterexamples, scoped to original
 * source positions. A risk is a question, not an inferred requirement. */
export function challengeRequirements(source: readonly string[]): RequirementProbe[] {
  const rows = source.slice(0, 64).map(text => text.slice(0, 4000))
  const probes: RequirementProbe[] = []
  const directives = new Map<string, { index: number; negative: boolean }>()
  for (const [index, row] of rows.entries()) {
    const match = /^(must not\s+|must\s+|必须|不得|禁止)([^.。!？?\n;；]{2,180})[.。]?$/iu.exec(row.trim())
    if (!match) continue
    const key = match[2]!.trim().replace(/\s+/gu, ' ')
    const negative = /not|不得|禁止/iu.test(match[1]!)
    const previous = directives.get(key)
    if (previous && previous.negative !== negative) {
      probes.push({ risk: 'incompatible', sources: [previous.index + 1, index + 1],
        example: 'Opposite directives on the same action. Check exceptions, then clarify which instruction applies before an edit.' })
      break
    }
    directives.set(key, { index, negative })
  }
  function probe(risk: RequirementProbe['risk'], first: RegExp, second: RegExp | undefined, example: string) {
    const a = rows.findIndex(text => first.test(text)), b = second ? rows.findIndex(text => second.test(text)) : a
    if (a !== -1 && b !== -1) probes.push({ risk, sources: a === b ? [a + 1] : [a + 1, b + 1], example })
  }
  const filter = /筛选|过滤|\bfilter(?:s|ed|ing)?\b/iu
  probe('target_removed', /聚焦|焦点|\bfocus/iu, /筛选|过滤|删除|隐藏|移除|\b(?:filter|remove|delete|hide)/iu,
    'Switch visibility during an edit and cancel it. The original target can be absent. Which remaining element receives focus? Check any specified fallback.')
  probe('filtered_total', filter, /总数|剩余|计数|统计|全量|\b(?:total|remaining|count)\b/iu,
    'Use a view hiding one item. Compare the rendered total before and after filtering against the intended population.')
  probe('stale_result', /异步|请求|搜索|加载|并发|\b(?:async|request|fetch|search|concurrent)/iu, /结果|列表|覆盖|取消|刷新|更新|搜索|\b(?:result|update|cancel|refresh|search)/iu,
    'Start A, then B. Complete B first, then resolve or reject A. Which value and loading state remain visible?')
  const tie = rows.findIndex(hasTieBreak)
  if (tie !== -1) probes.push({ risk: 'tie_break', sources: [tie + 1],
    example: 'Tie the primary values. Keep the same identifiers and reverse only the secondary order. Does the winner switch? Then change only the primary value so the two rules disagree. Check which one wins.' })
  probe('boundary', /限额|上限|最[大小]|字节|长度|超时|\b(?:limit|maximum|minimum|bytes?|timeout)\b/iu, undefined,
    'Compare just below, at, and above the bound. Check units and the outcome on rejection.')
  probe('unspecified', /待定|待确认|尚未确定|\b(?:TBD|undecided)\b/iu, undefined,
    'Find an existing contract for the undecided behavior. Ask for a decision only if it changes a user-visible outcome.')
  return probes
}
