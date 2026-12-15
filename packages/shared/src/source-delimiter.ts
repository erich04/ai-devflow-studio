// Only consider expression delimiters in JavaScript source returned by a
// workspace read. A slash in prose, an argument string or a path stays sensitive.
// Scan a bounded literal without evaluating it or compiling untrusted patterns.
export function sourceDelimiter(source: string, start: number) {
  const prefix = source.slice(Math.max(0, start - 64), start)
  if (/["'\x60][ \t]*$/u.test(prefix)) return false
  const method = /\.(?:replace(?:All)?|split|search|match(?:All)?)\(\s*$/u.test(prefix)
  if (!/^(?:\^|\[|\((?:\?|\[|\x60)|\\(?:\.|[dswpP]))/u.test(source.slice(start + 1, start + 3))) return false
  let characterClass = false
  let codeSpan = false
  for (let i = start + 1; i < Math.min(start + 1024, source.length); i++) {
    const c = source[i]!
    if (c === '\n' || c === '\r' || c === '"' || c === "'") return false
    // Markdown patterns can pair literal backticks around a negated class.
    // Only consider them in a method argument. A backtick in the class is
    // data, and a slash before the matching delimiter is never a safe tail.
    if (c === '\x60') {
      if (!method || (!codeSpan && (characterClass || !source.startsWith('[^\x60', i + 1)))) return false
      if (!characterClass) codeSpan = !codeSpan
      continue
    }
    if (c === '\\') {
      const escaped = source[++i]
      if (!escaped || escaped === '/' || escaped === '\\' || escaped === '\n' || escaped === '\r') return false
      continue
    }
    if (c === '[') characterClass = true
    if (c === ']') characterClass = false
    if (c !== '/') continue
    if (codeSpan) return false
    if (characterClass) {
      // Allow a slash in a separator class, never a path segment.
      if (!/^(?:\]|\||-\])/u.test(source.slice(i + 1, i + 3))) return false
      continue
    }
    const tail = source.slice(i + 1, i + 48)
    return /^[dgimsuy]{0,7}\s*\.(?:test|exec)\s*\(/u.test(tail) || (method && /^[dgimsuy]{0,7}\s*[,)]/u.test(tail))
  }
  return false
}
