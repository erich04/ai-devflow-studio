// Keep the exclusion rule in each new immutable manifest. Replaying an older
// manifest must not silently change its digest or reinterpret a frozen edit.
export const privateInputPaths = ['.env', '.env.*', '.ssh', '.aws', 'credentials']

export function privateCodingInput(relative: string, rules: readonly string[] = privateInputPaths) {
  return relative.split('/').some(part => {
    const name = part.toLowerCase()
    return privateInputPaths.some(rule => rules.includes(rule) &&
      (rule.endsWith('*') ? name.startsWith(rule.slice(0, -1)) : name === rule))
  })
}

export function excludedCodingInput(relative: string, excluded: readonly string[]) {
  if (relative.toLowerCase() === '.git' || privateCodingInput(relative, excluded)) return true
  const segments = relative.split('/')
  return excluded.some(item => item.includes('/')
    ? relative === item || relative.startsWith(`${item}/`)
    : segments.includes(item))
}
