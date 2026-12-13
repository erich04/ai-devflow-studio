// @vitest-environment node
import { it, expect } from 'vitest'
import { reviewSource } from './coding-review-source'
import { redactSensitiveValue } from '@ai-devflow/shared'

it.each([
  ['const normalized = input.replace(/\\s+/gu, " ")', '\\s+'],
  ['const found = /\\[entry:([a-z_]+)\\]/g.exec(input)', '\\[entry:([a-z_]+)\\]'],
  ['for (const row of content.matchAll(/[^\\n\\r。！？；]+/gu)) observe(row)', '[^\\n\\r。！？；]+'],
  ['const match = /^abc[ \\t]*\\r?\\n([\\s\\S]*?)$/iu.exec(body)', '^abc[ \\t]*\\r?\\n([\\s\\S]*?)$'],
])('preserves a JS regex token for review without treating its delimiters as a path: %s', (text, pattern) => {
  const view = reviewSource('source.ts', text)
  expect(view.masked).toBe(false)
  expect(view.regexLiterals).toBe(true)
  expect(view.value).toContain(pattern)
  expect(redactSensitiveValue({ content: view.value }).redacted).toBe(false)
})

it('never reclassifies text in strings, comments, non-code files or regex paths as public code', () => {
  for (const [path, text] of [
    ['a.ts', "const a = '/home/dev/private.env'"],
    ['a.js', '// const privatePath = /home/person/private.env'],
    ['a.ts', "const fake = 'text.replace(/\\\\s+/g)'"],
    ['a.txt', 'const a = /\\s+/g'],
    ['a.ts', 'const path = /\\/home\\/person\\/private\\.env/'],
    ['a.ts', 'const a = /\\s+/g; const home = "/Users/dev/settings.ini"'],
    ['a.ts', 'const a = /\\s+/g; const key = "ghp_' + 'a'.repeat(36) + '"'],
  ] as const) {
    const view = reviewSource(path, text)
    expect(view.masked, text).toBe(true)
    expect(view.value).not.toContain('/home/')
    expect(view.value).not.toContain('/Users/')
    expect(view.value).not.toContain('ghp_')
  }
})
