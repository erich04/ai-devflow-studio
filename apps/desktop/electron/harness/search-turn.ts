import type { NativeConversationRequest } from '@ai-devflow/shared'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { textRead } from './file-receipt'
import { codingPolicy } from './policy'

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
        const path = data.path
        if (typeof path === 'string' && !path.startsWith('.devflow-output/') && textRead(session, receipt, path)) {
          const pages = receipt.name === 'read_ranges' ? data.ranges : [data]
          if (
            Array.isArray(pages) &&
            pages.some(
              (page) =>
                object(page) &&
                typeof page.content === 'string' &&
                page.content.length > 0 &&
                typeof page.startLine === 'number' &&
                Number.isSafeInteger(page.startLine) &&
                page.startLine > 0,
            )
          )
            readSource = true
        }
        continue
      }
      // Explicit pagination and incomplete results are not repeated searches.
      const rows = receipt.name === 'search_text' ? data.matches : data.files
      if (data.offset !== 0 || data.nextOffset !== null || !Array.isArray(rows) || data.returned !== rows.length)
        return false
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

// An exact repeat of a complete listing is a common dead end before the first file read.
// Compare two separate decisions and actual receipts. Parallel calls and pages can be complementary.
function repeatedDirectory(session: NativeCodingSession) {
  if (
    !session.progressReads ||
    session.progressFingerprints.length < 2 ||
    session.pendingInput.length ||
    session.parent ||
    session.privateAcceptanceFor ||
    !session.binding?.executionGranted ||
    codingPolicy(session).strategy !== 'agent'
  )
    return false
  const listings: string[] = []
  for (let i = session.transcript.length - 1; i > 0 && listings.length < 2; i -= 2) {
    const page = session.transcript[i]!,
      request = session.transcript[i - 1]!
    if (
      page.role !== 'tool' ||
      request.role !== 'assistant' ||
      request.tool_calls?.length !== 1 ||
      request.tool_calls[0]?.function.name !== 'list_directory' ||
      request.tool_calls[0]?.id !== page.tool_call_id
    )
      return false
    const receipt = session.toolReceipts.at(-1 - listings.length)
    if (
      receipt?.name !== 'list_directory' ||
      receipt.id !== page.tool_call_id ||
      (receipt.input.offset ?? 0) !== 0
    )
      return false
    const data = result(receipt, session.objectiveVersion)
    if (!data || typeof data.revision !== 'string' || !Array.isArray(data.entries) || data.nextOffset !== null)
      return false
    const path = String(receipt.input.path ?? '')
    listings.push(JSON.stringify([path === '.' || path === './' ? '' : path, data.revision, data.entries]))
  }
  return listings.length === 2 && listings[0] === listings[1]
}

// Change only the next model menu. Never reinterpret an already authorized
// batch on resume. A focused read or plan update immediately restores search.
export function focusSearchTurn(
  session: NativeCodingSession,
  turn: Pick<NativeConversationRequest, 'tools' | 'systemPrompt'>,
) {
  if (
    turn.tools.some((t) => t.function.name === 'read_file') &&
    turn.tools.some((t) => t.function.name === 'list_directory') &&
    repeatedDirectory(session)
  ) {
    return {
      tools: turn.tools.filter((t) => t.function.name !== 'list_directory'),
      systemPrompt:
        turn.systemPrompt +
        '\n已经连续获得相同目录的完整清单。仅本轮暂停列目录，按已见路径读取具体文件或使用合适的通配符查找实现。',
    }
  }
  if (
    !stalledSearch(session) ||
    !turn.tools.some((t) => searches.has(t.function.name)) ||
    !turn.tools.some((t) => t.function.name === 'read_file')
  )
    return turn
  return {
    tools: turn.tools.filter((t) => !searches.has(t.function.name) && t.function.name !== 'list_directory'),
    systemPrompt:
      turn.systemPrompt +
      '\n连续检索未发现新路径。仅本轮暂停全文搜索、通配查找和列目录。可核对具体文件或历史原文，按证据修订计划。证据充分时按当前文件哈希编辑并预留验证、提交预算。证据不足时说明具体缺口，不要猜测或跳过检查。',
  }
}
