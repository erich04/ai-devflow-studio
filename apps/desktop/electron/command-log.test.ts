import { describe, expect, it } from 'vitest'
import { publicCommandPage as startPage, testOutputTail } from './command-log'

function publicCommandPage(raw: Buffer, offset: number, limit: number, running: boolean) {
  const page = startPage(offset, limit)
  for (let i = 0; i < raw.length; i += 16007) page.write(raw.subarray(i, i + 16007))
  return page.result(running)
}

describe('public pages for coding tools', () => {
  it('filters an assignment split across individual bytes and terminal escapes', () => {
    const output = testOutputTail(true)
    for (const b of Buffer.from('ok🌱\nAPI_\u001b[31mKEY=private\u001b[0m\nend')) output.write(Buffer.of(b))
    expect(output.result()).toEqual({ value: 'ok🌱\n[REDACTED:env_secret_assignment]\nend', redacted: true })
  })
  it('holds back partial writes, then reveals only sanitized text on the next page', () => {
    const pending = Buffer.from('✅ first\nAPI_KEY=unfinished')
    const first = publicCommandPage(pending, 0, 200, true)
    expect(first.output).toBe('✅ first\n')
    expect(first.nextOffset).toBeNull()
    const raw = Buffer.concat([pending, Buffer.from('_value\nok\n')])
    const rest = publicCommandPage(raw, first.visibleBytes, 200, true)
    expect(rest.output).toContain('REDACTED')
    expect(rest.output).not.toContain('unfinished')
    expect(rest.output).toMatch(/ok\n$/)
    expect(rest.visibleBytes).toBe(Buffer.byteLength(first.output + rest.output))
  })
  it('does not reveal partial keys across processing blocks or when interrupted', () => {
    const intro = 'start\n-----BEGIN RSA PRIVATE KEY-----\n'
    const body = 'confidential\n'.repeat(21000)
    for (const tail of ['', '-----END RSA PRIVATE KEY-----\ndone']) {
      const page = publicCommandPage(Buffer.from(intro + body + tail), 0, 4096, false)
      expect(page.output).toContain('start\n')
      expect(page.output).toContain('REDACTED')
      expect(page.output).not.toContain('confidential')
      expect(page.output.endsWith('done')).toBe(Boolean(tail))
      expect(page.nextOffset).toBeNull()
    }
  })
  it('omits oversized lines and can resume at a single-byte page size', () => {
    const input = Buffer.from('前🌱\n' + 'z'.repeat(300000) + '\n最后🎯')
    const parts: string[] = []
    let offset: number | null = 0
    for (let i = 0; offset !== null && i < 80; i++) {
      const page: ReturnType<typeof publicCommandPage> = publicCommandPage(input, offset, 1, false)
      parts.push(page.output)
      offset = page.nextOffset
    }
    expect(offset).toBeNull()
    expect(parts.join('')).toBe('前🌱\n[REDACTED:oversized_line]\n最后🎯')
  })
})
