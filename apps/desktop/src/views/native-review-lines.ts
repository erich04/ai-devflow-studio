import { diffTextLines, type CodingHarnessSnapshot } from '@ai-devflow/shared'

export type NativeFile = NonNullable<CodingHarnessSnapshot['revision']>['files'][number]
export type NativeRow = { side: '旧版' | '新版'; number: number; text: string }

/** Only the host's complete, unmasked two-image projection has stable source line numbers.
 * Keep raw paged review available for every other case. Bound both Myers work and DOM size.
 */
export function nativeReviewLines(file: NativeFile): NativeRow[] | undefined {
  if (!file.numbered || file.truncated || file.binary || file.diff.length > 64000) return
  const rows = file.diff.split('\n')
  if (rows.length > 1500 || rows[0] !== '--- ' + file.path) return
  const split = rows.indexOf('+++ ' + file.path)
  if (split < 2 || split === rows.length - 1) return
  const left = rows.slice(1, split), right = rows.slice(split + 1)
  if (!left.every(s => s.startsWith('-')) || !right.every(s => s.startsWith('+'))) return
  const source = (lines: string[]) => lines.map(s => s.slice(1)).join('\n')
  const changes = diffTextLines(source(left), source(right))
  const output: NativeRow[] = []
  for (const change of changes) {
    for (const side of ['旧版', '新版'] as const) {
      const lines = side === '旧版' ? change.oldLines : change.newLines
      const start = side === '旧版' ? change.oldStart : change.newStart
      lines.forEach((text, index) => output.push({ side, number: start + index, text: text.replace(/\r?\n$/u, '') }))
    }
  }
  return output.length && output.length <= 500 ? output : undefined
}
