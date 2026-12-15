import type { NativeToolMessage } from '@ai-devflow/shared'
import type { NativeCodingSession } from '../native-coding-session'
import { textRead } from './file-receipt'
import { row } from './public-checks'

type Page = { id: string; first: number; lines: string[] }

// Only for the frozen reviewer. Build the index from this wire view after compaction.
// Never point at an offloaded message, a diff, a summary, or another reference.
export function foldReviewReads(
  session: Pick<NativeCodingSession, 'objectiveVersion' | 'toolReceipts'>,
  visible: NativeToolMessage[],
): NativeToolMessage[] {
  const receipts = new Map(session.toolReceipts.filter((r) => r.name === 'read_file').map((r) => [r.id, r]))
  const pages = new Map<string, Page[]>()
  const folded = visible.map((message) => {
    if (message.role !== 'tool' || message.content.length < 512) return message
    // A receipt can already contain the same masking as the wire view.
    if (message.content.includes('[REDACTED:')) return message
    const receipt = receipts.get(message.tool_call_id)
    if (!receipt || typeof receipt.input.path !== 'string') return message
    const read = textRead(session, receipt, receipt.input.path)
    if (!read) return message
    let data
    try {
      data = row(JSON.parse(message.content))
    } catch {
      return message
    }
    if (
      !data ||
      data.path !== receipt.input.path ||
      data.hash !== read.hash ||
      typeof data.revision !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(data.revision) ||
      read.result.revision !== data.revision ||
      typeof data.content !== 'string' ||
      !data.content ||
      data.content !== read.result.content ||
      typeof data.startLine !== 'number' ||
      !Number.isSafeInteger(data.startLine) ||
      data.startLine < 1 ||
      data.startLine !== read.result.startLine
    )
      return message
    const { content, ...metadata } = data
    const first = data.startLine
    const key = JSON.stringify([data.path, data.hash, data.revision])
    const sources = pages.get(key) ?? []
    const lines = content.split('\n')
    for (const previous of sources) {
      const skip = first - previous.first
      if (
        skip < 0 ||
        skip + lines.length > previous.lines.length ||
        !lines.every((line, index) => line === previous.lines[skip + index])
      )
        continue
      const shorter = JSON.stringify({
        ...metadata,
        repeatedRead: {
          toolCallId: previous.id,
          firstLine: previous.first,
          note: 'The requested lines are already visible in this earlier result. Use that text.',
        },
      })
      if (Buffer.byteLength(shorter) < Buffer.byteLength(message.content)) return { ...message, content: shorter }
    }
    if (/^[\w.:-]{1,160}$/u.test(receipt.id)) {
      sources.push({ id: receipt.id, first, lines })
      pages.set(key, sources)
    }
    return message
  })
  return folded.some((message, index) => message !== visible[index]) ? folded : visible
}
