// @vitest-environment node
import { expect, it } from 'vitest'
import { redactSourceRead, redactSensitiveValue } from './redaction'

const hash = 'b'.repeat(64)
const source = String.raw`if (/(?:ch|sh|x)es$/u.test(word)) return word.replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2')`
const patterns = [
  String.raw`  const leaf = /^[\w.-]+\.[a-z0-9]{1,8}$/iu.test(query)`,
  String.raw`  value.matchAll(/\p{Script=Han}+/gu)`,
  String.raw`  .filter(t=>/^[a-z][a-z0-9]{2,39}$|^\p{Script=Han}{2,16}$/u.test(t))`,
  String.raw`  .split(/[ _./|-]+/u)`,
  String.raw`  /^\s*(?:function|class|interface|type)\s+/u.test(line)`,
  source,
]

it('only preserves pattern delimiters in source snippets bound to JS or TS bytes', () => {
  const content = patterns.join('\n')
  const read = { path: 'lib/match.cjs', hash, content }
  expect(redactSourceRead(read)).toEqual({ value: read, redacted: false })
  const { value } = redactSourceRead({
    matches: [{ path: 'match.tsx', hash, text: source, context: patterns, other: source }],
    note: source,
  }) as { value: { matches: { context: string[]; text: string; other: string }[]; note: string } }
  expect(value.matches[0]?.context).toEqual(patterns)
  expect(value.matches[0]?.text).toBe(source)
  expect(value.matches[0]?.other).not.toBe(source)
  expect(value.note).not.toBe(source)
  for (const input of [
    { ...read, path: 'lib/x.txt' },
    { ...read, hash: 'bad' },
    { content },
    { path: 'lib/x.ts', hash, metadata: { content } },
  ]) {
    expect(redactSourceRead(input)).toEqual(redactSensitiveValue(input))
  }
})

it('keeps real paths hidden inside source, including comments, string arguments and incomplete expressions', () => {
  const paths = [
    '/private/fixture/config.json',
    '/* /Users/example/private/notes.txt */',
    "text.replace('/home/demo/config', '')",
    'const filename = "/[cache]/g.test(record)"',
    'file:///Users/example/.env',
    'const p = "/[a-z]/private/case"',
    'const p = /[a-z]/private/case',
    'source.replace(/[x]/settings/config)',
    'source.replace(/^[a-z]+' + 'x'.repeat(1100) + '/u, "")',
    'source.replace(/^[a-z]+',
    'const match = /[a-z]/u.test(x) && /Users/private/report',
  ]
  for (const content of paths) {
    const input = { path: 'src/sample.js', hash, content }
    const result = redactSourceRead(input)
    expect(result.redacted).toBe(true)
    expect(JSON.stringify(result.value)).not.toMatch(/private|\/home|\.env|settings|\[cache\]/)
  }
})

it('still runs credential checks on the entire expression and every sibling key', () => {
  const fake = 'sk-' + 'a'.repeat(25)
  const content = 'const m = /^' + fake + '$/u.test(name)\n' + source
  const result = redactSourceRead({
    path: 'm.ts',
    hash,
    content,
    authorization: 'never-send',
    ranges: [{ content }],
  })
  const raw = JSON.stringify(result.value)
  expect(result.redacted).toBe(true)
  expect(raw).not.toContain(fake)
  expect(raw).not.toContain('never-send')
  expect(raw).toContain('[REDACTED:openai_api_key]')
})

it('preserves balanced backtick spans in JS regex arguments, not paths, quoted strings, or unbound logs', () => {
  const inline = 'text.split(/(`[^`\\r\\n]{1,80}`|[\\w$]+\\([^()]*\\))/gu)'
  const read = { path: 'parser.ts', hash, content: inline }
  expect(redactSourceRead(read)).toEqual({ value: read, redacted: false })
  expect(redactSensitiveValue(read).redacted).toBe(true)
  for (const content of [
    'text.split(/(`alpha|beta)/gu)',
    'text.split(/(`private`)/gu)',
    'text.split(/(`/Users/example/home`)/gu)',
    'text.split("/(`private`)/gu")',
    'text.split(/(`file`)/private/folder)',
    inline + ' // /Users/example/private',
    'text.split(/(`abc\\\\path`)/gu)',
    'text.split(/(`[^\n]`)/gu)',
  ]) {
    const clean = redactSourceRead({ ...read, content })
    expect(clean.redacted).toBe(true)
    expect(JSON.stringify(clean.value)).not.toContain('/Users/example')
  }
  const token = 'sk-' + 'x'.repeat(26)
  const guarded = redactSourceRead({ ...read, content: inline.replace('80', token) })
  expect(guarded.redacted).toBe(true)
  expect(JSON.stringify(guarded.value)).not.toContain(token)
})

it('preserves complete Unicode pattern declarations without treating paths as expressions', () => {
  const quoteSet = '[\x60\'"]'
  const safe = [
    'const list = /[，,]+|(?:and|or)/gu',
    '  const heading = /^(?:ask|offer)\\s*$/iu;',
    'const names = /^' + quoteSet + '?[\\w./-]+\\.[\\w-]+' + quoteSet + '?$/iu',
    'const answer = /^(?:yes|no|okay)$/u',
  ].join('\n')
  const read = { path: 'lexer.ts', hash, content: safe }
  expect(redactSourceRead(read)).toEqual({ value: read, redacted: false })
  expect(redactSensitiveValue(read).redacted).toBe(true)
  for (const content of [
    'const value = "/^[cache]/u"',
    '// const value = /[cache]/u',
    'const p = /[cache]/Users/person/private',
    'const scan = /[cache]/u/private',
    'const scan = /[cache]/u; // /home/user',
    'const scan = /[a-z/Users/example/name]/u',
    'let scan = /[private]/u',
    'const scan = /[private]/g',
    'const scan = /[private]/u + x',
    'const scan = /^\x60/Users/example/name\x60$/u',
    'const scan = /^"quoted"$/u',
    "const scan = /^'quoted'$/u",
    'const scan = /^' + 'z'.repeat(1100) + '$/u',
  ]) {
    const result = redactSourceRead({ ...read, content })
    expect(result.redacted, content).toBe(true)
  }
  const token = 'sk-' + 'd'.repeat(32)
  const clean = redactSourceRead({ ...read, content: 'const pattern = /^' + token + '$/u' })
  expect(JSON.stringify(clean)).not.toContain(token)
  expect(clean.redacted).toBe(true)
})
