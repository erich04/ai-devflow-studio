import { createHash } from 'node:crypto'
import type { CodingToolReceipt } from '../../apps/desktop/electron/native-coding-session'

type Outcome = 'success' | 'error' | 'unknown'
const reads = new Set([
  'read_file',
  'read_ranges',
  'search_text',
  'glob_files',
  'list_directory',
  'find_symbol',
  'read_history',
  'repo_status',
  'read',
  'glob',
  'grep',
])
const writes = new Set(['write_file', 'apply_patch', 'write', 'edit'])
export type ToolObservation = ReturnType<typeof observation>

// Only equality within a workspace matters. Do not retain input, paths,
// results, file text, errors or credentials in the report.
export function observation(name: string, input: unknown, status: Outcome, end: number | null, output?: unknown) {
  return {
    kind: reads.has(name) ? 'read' : writes.has(name) ? 'write' : 'other',
    identity: createHash('sha256')
      .update(JSON.stringify([name, input, output]))
      .digest('hex'),
    status,
    end,
  }
}

export function nativeObservation(item: CodingToolReceipt, end: number) {
  const result = item.result
  const error =
    item.error ||
    (result && typeof result === 'object' && ('error' in result || ('executed' in result && !result.executed)))
  return observation(
    item.name,
    item.input,
    item.status !== 'completed' ? 'unknown' : error ? 'error' : 'success',
    end,
    result,
  )
}

function record(x: unknown): Record<string, unknown> {
  return typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {}
}
export function openObservation(part: unknown) {
  const root = record(part),
    state = record(root.state),
    end = record(state.time).end
  const status = state.status === 'completed' ? 'success' : state.status === 'error' ? 'error' : 'unknown'
  return observation(
    String(root.tool),
    state.input,
    status,
    typeof end === 'number' && Number.isSafeInteger(end) ? end : null,
    state.output,
  )
}

export function summarizeTools(tools: ToolObservation[], start: number) {
  const seen = new Set<string>()
  let failed = 0,
    duplicateReads = 0,
    unknown = 0,
    firstWriteMs: number | null = null
  for (const tool of tools) {
    if (tool.status === 'error') failed++
    else if (tool.status === 'unknown') unknown++
    else if (tool.kind === 'write') {
      seen.clear()
      if (tool.end !== null && tool.end >= start) firstWriteMs = Math.min(firstWriteMs ?? Infinity, tool.end - start)
    } else if (tool.kind === 'read') {
      if (seen.has(tool.identity)) duplicateReads++
      seen.add(tool.identity)
    }
  }
  return { observed: tools.length, failed, duplicateReads, unknown, firstWriteMs }
}
