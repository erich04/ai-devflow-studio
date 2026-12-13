/** Decode an integer citation, never a command or permission. Consistency only
 * concerns the supplied lines. It says nothing about the rest of a memory bank. */
export function citedInteger(key: string, lines: readonly string[], index: number) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= lines.length) return
  const values = lines.map((line) => {
    const pair = /^([a-zA-Z][a-zA-Z0-9_.-]{1,127})[ \t]*=[ \t]*(0|-?[1-9]\d{0,11})$/u.exec(line)
    return pair?.[1] === key ? pair[2] : undefined
  })
  const integer = values[index]
  if (integer !== undefined && values.every((value) => value === integer)) return integer
}
