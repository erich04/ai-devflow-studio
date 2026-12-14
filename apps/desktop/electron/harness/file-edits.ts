// Keep read receipts, progress and stale verification in agreement about
// completed file edits. This classification never registers or grants a tool.
export const retryWrite = 'retry_last_write'
export const textEdits: ReadonlySet<string> = new Set(['write_file', 'apply_patch', retryWrite])
export const directEdits: ReadonlySet<string> = new Set([...textEdits, 'delete_file', 'rename_file'])
export const fileEdits: ReadonlySet<string> = new Set([...directEdits, 'merge_task'])
