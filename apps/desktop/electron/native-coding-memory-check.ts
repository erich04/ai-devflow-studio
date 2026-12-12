import { redactSensitiveText, type CodingBrief, type CodingHarnessSnapshot } from '@ai-devflow/shared'
import type { NativeCodingSession } from './native-coding-session'
import { codeLiterals } from './project-memory-recall'

type MemoryBrief = Pick<CodingBrief, 'prompt' | 'memorySpans' | 'userInstruction'>
type Duration = { key:string; values:Set<number> }

// Only compare explicit integer millisecond revisions. Conflicting or
// unstructured records require a human decision, not a guessed conversion.
function durationPair(text: string): Duration | undefined {
  if (text.length > 1024) return
  const names = codeLiterals(text)
  if (names.size !== 1 || !/\breplacing\b|\bfrom\b.+\bto\b|(?:从|由).+(?:改为|调整为|调到|变为)/iu.test(text)) return
  const values = new Set<number>()
  for (const [,value] of text.matchAll(/(?<![\w.,+-])(\d{1,9}|\d{1,3}(?:,\d{3}){1,2})\s*(?:ms\b|毫秒)/giu)) {
    values.add(Number(value!.replaceAll(',','')))
  }
  return values.size === 2 ? { key:[...names][0]!, values } : undefined
}

const assignment = /^\s*(?:export\s+)?(?:(?:const|let|var)\s+)?(["']?)([A-Za-z_][A-Za-z0-9._-]{0,127})\1\s*[:=]\s*(\d{1,9})(?:\s*[,;])?\s*$/u

function durationDisagrees(pair: Duration, line: string, scalar: boolean, explicitUnit: boolean) {
  if (line.length > 512) return false
  const match = assignment.exec(line)
  if (!match || pair.values.has(Number(match[3]))) return false
  const name = match[2]!
  if (name === pair.key) return explicitUnit || /(?:_MS|Ms)$/u.test(name)
  // A selector and its value can live in different files. For a file
  // containing only an unnamed scalar, the user must establish its scope.
  return scalar && explicitUnit && !codeLiterals(name).size
}

/** Negative evidence only. Never imply that matching strings prove a change.
 * Compare visible lines against just the initial memory excerpts. Return
 * neither names nor values. The caller still needs independent approval. */
export function initialMemoryKeyCheck(brief: MemoryBrief) {
  if (!Array.isArray(brief.memorySpans) || brief.memorySpans.length > 12) return
  const names = new Set<string>()
  let duration: Duration | undefined
  for (const span of brief.memorySpans) {
    if (!Number.isSafeInteger(span?.start) || !Number.isSafeInteger(span?.end) ||
        span.start < 0 || span.end > brief.prompt.length || span.end <= span.start) return
    const text = brief.prompt.slice(span.start, span.end)
    if (brief.memorySpans.length === 1) duration = durationPair(text)
    for (const key of codeLiterals(text)) {
      if (key.length >= 4 && key.length <= 128) names.add(key)
      if (names.size > 128) return
    }
  }
  if (!names.size) return
  const folded = [...names].map(key => key.toLowerCase())
  const near = (key: string) => {
    if (names.has(key) || key.length < 4 || key.length > 128) return false
    const candidate = key.toLowerCase()
    return folded.some(k => k.startsWith(candidate) || candidate.startsWith(k) ||
      k.endsWith(candidate) || candidate.endsWith(k))
  }
  const explicitUnit = /毫秒|\b(?:ms|milliseconds?)\b/iu.test(brief.userInstruction)
  const paths = new Set(brief.userInstruction.match(/[\w./-]+/gu) ?? [])
  return (content: string, start: number, path: string, whole: boolean) => {
    const similar: number[] = [], unmatched: number[] = []
    const scalar = whole && paths.has(path) && !content.trim().includes('\n')
    let remaining = 256
    for (const [offset, line] of content.split('\n').entries()) {
      if (!remaining || similar.length === 4 || unmatched.length === 4) break
      if (duration && durationDisagrees(duration, line, scalar, explicitUnit)) unmatched.push(start + offset)
      for (const key of codeLiterals(line)) {
        if (!remaining) break
        remaining--
        if (near(key)) { similar.push(start + offset); break }
      }
    }
    if (similar.length) return { kind:'similar_identifier_only', lines:similar,
      warning:'在这些行发现与初始记忆名称相近、但没有完整同名依据的标识符。不要套用不同键的值。缺少该键的独立证据时请报告阻塞。' }
    if (unmatched.length) return { kind:'unmatched_duration', lines:unmatched,
      warning:'本行数值与初始记忆里时长变更的两个毫秒值均不相同。请核实键名、单位和原值。仅凭这次记录无法确认从当前值升级，请先报告阻塞。' }
  }
}

/** Link only to completed host reads for this objective. Never project raw
 * statements or model-authored warnings, even in a restored transcript. */
export function projectMemoryChecks(session: Pick<NativeCodingSession, 'parent' | 'privateAcceptanceFor' | 'objectiveVersion' | 'transcript' | 'toolReceipts'>): CodingHarnessSnapshot['memoryChecks'] {
  if (session.parent || session.privateAcceptanceFor || !session.toolReceipts.some(item =>
        item.name === 'read_file' && item.objectiveVersion === session.objectiveVersion &&
        (item.result as { initialMemoryCheck?:unknown } | undefined)?.initialMemoryCheck)) return
  const locations = new Map<string, number>()
  session.transcript.forEach((m,i) => {
    if (m.role === 'tool') locations.set(m.tool_call_id, locations.has(m.tool_call_id) ? -1 : i)
  })
  const unique = new Map<string, NonNullable<CodingHarnessSnapshot['memoryChecks']>['items'][number]>()
  for (const receipt of session.toolReceipts) {
    if (receipt.status !== 'completed' || receipt.name !== 'read_file' || receipt.error ||
        receipt.objectiveVersion !== session.objectiveVersion) continue
    const index = locations.get(receipt.id)
    if (index === undefined || index < 0) continue
    const result = receipt.result as { path?:unknown; initialMemoryCheck?:{kind?:unknown; lines?:unknown} } | undefined
    const {kind, lines} = result?.initialMemoryCheck ?? {}
    if (kind !== 'similar_identifier_only' && kind !== 'unmatched_duration') continue
    if (typeof result?.path !== 'string' || result.path !== receipt.input.path ||
        !Array.isArray(lines) || !lines.length || lines.length > 4 ||
        !lines.every(n => Number.isSafeInteger(n) && n >= 1 && n < 11_000_000)) continue
    const path = redactSensitiveText(result.path).value.slice(0, 240)
    const id = JSON.stringify([path,kind,lines])
    unique.delete(id)
    unique.set(id,{kind,lines:[...lines],path,messageId:'message-' + index})
  }
  if (unique.size) return {total:unique.size, items:[...unique.values()].slice(-6).reverse()}
}
