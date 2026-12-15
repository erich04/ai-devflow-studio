import { activeRequest } from './instructions'
import type { ReadOnlyFunctionDefinition } from '@ai-devflow/shared'
import type { NativeCodingSession } from '../native-coding-session'

export const directoryPageSize = 200
export const menuTool = 'load_tools'
const groups = [
  {
    key: 'history',
    names: ['repo_status', 'read_history'],
    requested: /历史|提交记录|工作树|\b(?:git|blame|history|commits?|worktree)\b/iu,
  },
  {
    key: 'files',
    names: ['rename_file', 'delete_file'],
    requested: /重命名|迁移|搬迁|删除|移除|改名|移动|\b(?:renam\w*|mov(?:e|ing)|delet\w*|remov\w*|migrat\w*)\b/iu,
  },
  {
    key: 'team',
    names: ['delegate_task', 'await_task', 'cancel_task', 'merge_task'],
    requested:
      /委派|委托|子任务|子代理|子智能体|并行|协作|多智能体|\b(?:delegate\w*|parallel|sub-?agents?|squad|multi-agent|reviewer)\b/iu,
  },
  { key: 'skills', names: ['list_skills', 'read_skill'], requested: /技能|\bskills?\b/iu },
  { key: 'mcp', names: ['list_mcp', 'mcp_tools', 'call_mcp'], requested: /\bmcp\b/iu },
  {
    key: 'web',
    names: ['web_search', 'fetch_document'],
    requested: /联网|网上|网页|官网|查阅文档|https?:\/\/|\b(?:online|browse|web search|fetch document)\b/iu,
  },
]

const commands = {
  key: 'commands',
  names: ['run_command'],
  requested:
    /(?:自定义|额外|其他|指定|单独|手动|调试|终端|另一条)(?:执行|运行|的)?命令|\b(?:run_command|(?:custom|extra|other|additional|shell|specific|separate|manual) (?:\w+ )?command|terminal|shell|lint|typecheck)\b/iu,
}

function deferredGroups(fileCount: number, separateCommands: boolean) {
  if (fileCount <= directoryPageSize) return separateCommands ? [commands] : []
  return separateCommands ? [...groups, commands] : groups
}

// Registration happens after capability and role filtering. No family can
// introduce a new tool. When the host already has a plan that includes
// matching new tests, keep custom commands discoverable on small repos too.
export function toolMenu(names: string[], fileCount: number, preferPlan = false) {
  const separate = preferPlan && names.includes('run_command') && names.includes('run_test_plan')
  const rows = deferredGroups(fileCount, separate)
    .map((g) => ({ key: g.key, tools: g.names.filter((name) => names.includes(name)) }))
    .filter((g) => g.tools.length)
  if (!separate && rows.length < 3) return
  const options = rows.map((r) => r.key)
  const description =
    '按需显示一组工具的参数，下一轮可用。只影响展示，权限不变。all 显示全部。' +
    rows.map((r) => r.key + '=' + r.tools.join(',')).join('。')
  return {
    description,
    selector: { type: 'string' as const, enum: [...options, 'all'] },
    open(group: unknown) {
      const tools = rows.filter((r) => group === 'all' || group === r.key).flatMap((r) => r.tools)
      if (!tools.length) throw Error('Unknown tool group')
      return { group, tools }
    },
  }
}

// A projected tool result needs an immediately usable reader. Only expose
// the host-registered reader from the existing menu, never its siblings.
export const codingOutputProjection = 'coding_output_limit'
export const taskBudgetProjection = 'coding_task_budget'
export type ListingReason = typeof codingOutputProjection | typeof taskBudgetProjection
export function withHistoryReader(
  visible: ReadOnlyFunctionDefinition[],
  registered: readonly ReadOnlyFunctionDefinition[],
) {
  if (
    !visible.some((t) => t.function.name === menuTool) ||
    visible.some((t) => t.function.name === 'read_history')
  )
    return visible
  const reader = registered.find((t) => t.function.name === 'read_history')
  return reader ? [...visible, reader] : visible
}

// Reconstruct from original user intent and host receipts. Summaries,
// assistant messages, memory excerpts and arbitrary tool output are not intent.
export function offeredTools(session: NativeCodingSession, tools: ReadOnlyFunctionDefinition[]) {
  if (session.parent || session.privateAcceptanceFor || !tools.some((t) => t.function.name === menuTool))
    return tools
  const request = activeRequest(session)
  // Append families in discovery order. Loading the next group should not
  // reorder earlier definitions in a provider's cached prefix.
  const available = deferredGroups(
    session.binding?.input?.fileCount ?? Infinity,
    session.binding?.includeNewTests === true &&
      tools.some((t) => t.function.name === 'run_test_plan') &&
      tools.some((t) => t.function.name === 'run_command'),
  )
  const families = new Map(available.flatMap((g) => g.names.map((n) => [n, g.key] as const)))
  const loaded = new Set<string>()
  function include(key: string) {
    if (key === 'all') for (const g of available) loaded.add(g.key)
    else loaded.add(key)
  }
  if (session.binding?.assignment?.squad) include('team')
  for (const group of available) if (group.requested.test(request)) include(group.key)
  for (const r of session.toolReceipts) {
    if (r.status !== 'completed' || r.error) continue
    if (
      r.name === menuTool &&
      r.effect === 'read' &&
      r.objectiveVersion === session.objectiveVersion &&
      typeof r.input.group === 'string'
    )
      include(r.input.group)
    const group = families.get(r.name)
    if (group) include(group)
  }
  if (session.children.some((c) => c.state === 'active')) include('team')
  const offered = tools.filter((t) => !families.has(t.function.name))
  for (const key of loaded) offered.push(...tools.filter((t) => families.get(t.function.name) === key))
  // executeBatch rebuilds the menu from the saved session, including on resume.
  const reason = session.compactions?.at(-1)?.projection?.receipt.reason
  return reason === codingOutputProjection || reason === taskBudgetProjection
    ? withHistoryReader(offered, tools)
    : offered
}
