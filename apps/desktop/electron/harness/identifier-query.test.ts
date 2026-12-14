// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { rankMemoryByRelevance, tokenizeMemoryText } from '@ai-devflow/shared'
import { nearbyLines } from './nearby-lines'

type Memory = { id: string; statement: string }
const statementOf = (memory: Memory) => memory.statement

function scan(query: string, files: Record<string, string>) {
  const index = nearbyLines(query)
  for (const [path, body] of Object.entries(files)) index?.visit(path, body.split('\n'))
  return index?.result()
}

describe('project-memory tokens across identifier boundaries', () => {
  it('reads an acronym and the mixed-case word after it as separate terms in both directions', () => {
    expect(tokenizeMemoryText('APIClient')).toEqual(['api', 'client'])
    expect(tokenizeMemoryText('api client')).toEqual(['api', 'client'])
    expect(tokenizeMemoryText('HTTPResponseCache')).toEqual(['http', 'response', 'cache'])
    expect(tokenizeMemoryText('http response cache')).toEqual(['http', 'response', 'cache'])
  })

  it('matches memory text from either side of the boundary', () => {
    const memories: Memory[] = [
      { id: 'split', statement: 'Wrap the HTTPResponseCache behind the APIClient adapter.' },
      { id: 'other', statement: 'Deploy the docs site.' },
    ]
    expect(rankMemoryByRelevance(memories, 'api client', statementOf).map((entry) => entry.item.id)).toEqual([
      'split',
    ])
    const plain: Memory[] = [{ id: 'plain', statement: 'api client and http response cache notes' }]
    expect(rankMemoryByRelevance(plain, 'HTTPResponseCache', statementOf).map((entry) => entry.item.id)).toEqual([
      'plain',
    ])
  })

  it('keeps digits attached to the preceding word', () => {
    expect(tokenizeMemoryText('HTTP2Response')).toEqual(['http2', 'response'])
    expect(tokenizeMemoryText('loadURL2')).toEqual(['load', 'url2'])
    expect(tokenizeMemoryText('http2 response and load url2')).toEqual(['http2', 'response', 'load', 'url2'])
  })

  it('splits camelCase placed before an acronym', () => {
    expect(tokenizeMemoryText('parseURL')).toEqual(['parse', 'url'])
    expect(tokenizeMemoryText('cacheHTTPResponse')).toEqual(['cache', 'http', 'response'])
  })

  it('preserves ordinary camelCase, Han text, stop words and plural folding', () => {
    expect(tokenizeMemoryText('codingContext')).toEqual(['coding', 'context'])
    expect(tokenizeMemoryText('清理已完成的任务')).toEqual(['清理', '理已', '已完', '完成', '任务'])
    expect(tokenizeMemoryText('For the message changes')).toEqual(['message', 'change'])
  })
})

describe('zero-hit source hints reuse the same boundaries', () => {
  it('suggests a line for an acronym and the mixed-case word written separately in both directions', () => {
    const files = { 'src/client.ts': '// api client wrapper\nconst other = 1' }
    expect(scan('APIClient', files)?.candidates).toEqual([{ path: 'src/client.ts', line: 1, basis: 'terms' }])
    expect(scan('http response cache', { 'src/cache.ts': '// HTTPResponseCache helper' })?.candidates).toEqual([
      { path: 'src/cache.ts', line: 1, basis: 'terms' },
    ])
  })

  it('counts digit-bearing terms such as http2 and url2', () => {
    const files = {
      'src/http.ts': '// http2 response negotiation\nconst x = 1',
      'src/loader.ts': '// load url2 helper\nconst y = 2',
    }
    expect(scan('HTTP2Response', files)?.candidates).toEqual([{ path: 'src/http.ts', line: 1, basis: 'terms' }])
    expect(scan('loadURL2', files)?.candidates).toEqual([{ path: 'src/loader.ts', line: 1, basis: 'terms' }])
  })

  it('does not qualify a line by counting a pure number', () => {
    const files = { 'src/mixed.ts': '// load 2024\n// url2 2024' }
    expect(scan('loadURL2', files)).toBeUndefined()
    expect(scan('http2 2024', files)).toBeUndefined()
  })

  it('keeps the length, letter-first, private path and literal filename limits', () => {
    expect(scan('2x4 5y6', { 'src/n.ts': '2x4 5y6' })).toBeUndefined()
    expect(scan('ab cd', { 'src/ab.ts': 'ab cd' })).toBeUndefined()
    expect(scan('api client', { 'credentials/api.ts': '// api client' })).toBeUndefined()
    expect(scan('editor.ts', { 'src/editor.ts': 'export const value = 1' })?.candidates).toEqual([
      { path: 'src/editor.ts', basis: 'filename' },
    ])
  })
})

describe('existing retrieval policies', () => {
  it('still stems English plurals with an es suffix', () => {
    expect(tokenizeMemoryText('switches boxes fixes')).toEqual(['switch', 'box', 'fix'])
  })

  it('keeps an ASCII identifier immediately adjacent to Han text', () => {
    expect(tokenizeMemoryText('调用fetchCache失败')).toEqual(['fetch', 'cache', '调用', '失败'])
  })

  it('ranks a declaration ahead of a comment mentioning the same declaration', () => {
    const result = scan('cart total', {
      'src/main.ts': '// const cartTotal = 1\nexport const cartTotal = 1',
    })
    expect(result?.candidates[0]?.line).toBe(2)
  })

  it('does not penalize a source basename just because it ends in test or spec', () => {
    const files = {
      'src/contest.ts': 'const cartTotal = 0',
      'src/logic.ts': 'const cartTotal = 0',
    }
    expect(scan('cart total', files)?.candidates[0]?.path).toBe('src/contest.ts')
  })
})
