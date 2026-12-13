import type { NativeConversationRequest } from '@ai-devflow/shared'
import type { CodingToolReceipt, NativeCodingSession } from './native-coding-session'
import { codingPolicy } from './native-coding-policy'

const searches = new Set(['search_text', 'glob_files'])
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function result(receipt: CodingToolReceipt | undefined, objective: number) {
  if (
    !receipt ||
    receipt.objectiveVersion !== objective ||
    receipt.effect !== 'read' ||
    receipt.status !== 'completed' ||
    receipt.error ||
    !object(receipt.result) ||
    receipt.result.error ||
    receipt.result.denied ||
    receipt.result.executed === false
  )
    return
  return receipt.result
}

// Count completed model decisions, not parallel calls. Use only host receipts
// from this uninterrupted read sequence. A compacted view may hide the visits,
// and tool text in a summary cannot prove that any read actually happened.
export function stalledSearch(session: NativeCodingSession) {
  if (
    !session.progressReads ||
    session.progressFingerprints.length < 5 ||
    session.pendingInput.length ||
    session.parent ||
    session.privateAcceptanceFor ||
    session.progressNudge ||
    !session.binding?.executionGranted ||
    codingPolicy(session).strategy !== 'agent'
  )
    return false
  const receipts = new Map(session.toolReceipts.slice(-144).map((t) => [t.id, t]))
  const groups: string[][] = []
  let readSource = false
  for (let i = session.transcript.length - 1; i >= 0 && groups.length < session.progressFingerprints.length; i--) {
    const turn = session.transcript[i]!
    if (turn.role === 'tool') continue
    if (turn.role !== 'assistant' || !turn.tool_calls?.length) break
    const paths: string[] = []
    let other = false
    for (const call of turn.tool_calls) {
      const receipt = receipts.get(call.id)
      const data = result(receipt, session.objectiveVersion)
      if (!data || receipt?.name !== call.function.name) return false
      if (!searches.has(receipt.name)) {
        other = true
        if (
          receipt.name === 'read_file' &&
          typeof data.hash === 'string' &&
          /^[0-9a-f]{64}$/.test(data.hash) &&
          typeof data.content === 'string' &&
          data.content.length &&
          typeof data.path === 'string' &&
          !data.path.startsWith('.devflow-output/') &&
          Number.isSafeInteger(data.startLine)
        )
          readSource = true
        continue
      }
      // Explicit pagination and incomplete results are not repeated searches.
      const rows = receipt.name === 'search_text' ? data.matches : data.files
      if (data.offset !== 0 || !Array.isArray(rows) || data.returned !== rows.length) return false
      for (const row of rows) {
        if (!object(row) || typeof row.path !== 'string') return false
        paths.push(row.path)
      }
    }
    if (other) break
    groups.push(paths)
  }
  if (!readSource || groups.length < 4) return false
  if (groups.slice(0, 4).every((g) => !g.length)) return true
  if (groups.length < 6) return false
  const known = new Set(groups.slice(3).flat())
  return groups.slice(0, 3).every((g) => g.every((p) => known.has(p)))
}

// Change only the next model menu. Never reinterpret an already authorized
// batch on resume. A focused read or plan update immediately restores search.
export function focusSearchTurn(
  session: NativeCodingSession,
  turn: Pick<NativeConversationRequest, 'tools' | 'systemPrompt'>,
) {
  if (
    !stalledSearch(session) ||
    !turn.tools.some((t) => searches.has(t.function.name)) ||
    !turn.tools.some((t) => t.function.name === 'read_file')
  )
    return turn
  return {
    tools: turn.tools.filter((t) => !searches.has(t.function.name)),
    systemPrompt:
      turn.systemPrompt +
      '\n连续检索未发现新路径。仅本轮暂停全文搜索与通配查找。可核对具体文件或历史原文，按证据修订计划。证据充分时按当前文件哈希编辑并预留验证、提交预算。证据不足时说明具体缺口，不要猜测或跳过检查。',
  }
}
