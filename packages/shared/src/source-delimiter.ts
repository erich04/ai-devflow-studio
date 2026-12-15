// Only consider expression delimiters in JavaScript source returned by a
// workspace read. A slash in prose, an argument string or a path stays sensitive.
// Scan a bounded literal without evaluating it or compiling untrusted patterns.
export function sourceDelimiter(source: string, start: number) {
  const prefix = source.slice(Math.max(0, start - 64), start)
  if (/["'\x60][ \t]*$/u.test(prefix)) return false
  const method = /\.(?:replace(?:All)?|split|search|match(?:All)?)\(\s*$/u.test(prefix)
  if (!/^(?:\^|\[|\((?:\?|\[|\x60)|\\(?:\.|[dswpP]))/u.test(source.slice(start + 1, start + 3))) return false
  // A stand-alone const declaration can end with the expression itself.
  // Keep both sides anchored to physical line boundaries within a fixed scan.
  const declaration =
    (start <= prefix.length || prefix.includes('\n')) &&
    /(?:^|\n)[ \t]*const[ \t]+[a-zA-Z_$][\w$]*[ \t]*=[ \t]*$/u.test(prefix)
  let characterClass = false
  let codeSpan = false
  for (let i = start + 1; i < Math.min(start + 1024, source.length); i++) {
    const c = source[i]!
    if (c === '\n' || c === '\r') return false
    if (declaration && c === '[' && !characterClass) {
      // Skip a class of quote delimiters, never a string containing a path.
      const quotes = /^\x5b["'\x60]{1,3}\x5d/u.exec(source.slice(i, i + 5))
      if (quotes) {
        i += quotes[0].length - 1
        continue
      }
    }
    if (c === '"' || c === "'") return false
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
    if (declaration && /^(?:[dgimsy]{0,6}u[dgimsy]{0,6});?[ \t]{0,16}(?:\r?\n|$)/u.test(tail)) return true
    return /^[dgimsuy]{0,7}\s*\.(?:test|exec)\s*\(/u.test(tail) || (method && /^[dgimsuy]{0,7}\s*[,)]/u.test(tail))
  }
  return false
}
