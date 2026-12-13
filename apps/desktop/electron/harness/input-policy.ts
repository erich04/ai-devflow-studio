// Keep the exclusion rule in each new immutable manifest. Replaying an older
// manifest must not silently change its digest or reinterpret a frozen edit.
export const privateInputPaths = ['.env', '.env.*', '.ssh', '.aws', 'credentials']

export function privateCodingInput(relative: string) {
  return relative.split('/').some(part => /^(?:\.env(?:\..*)?|\.ssh|\.aws|credentials)$/iu.test(part))
}

export function excludedCodingInput(relative: string, excluded: readonly string[]) {
  if (relative.toLowerCase() === '.git') return true
  if (excluded.includes('.env.*') && privateCodingInput(relative)) return true
  const segments = relative.split('/')
  return excluded.some(item => item.includes('/')
    ? relative === item || relative.startsWith(`${item}/`)
    : segments.includes(item))
}
