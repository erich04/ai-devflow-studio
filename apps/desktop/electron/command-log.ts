import { stripVTControlCharacters } from 'node:util'
import { redactSecrets, redactSensitiveText } from '@ai-devflow/shared'

const maxLineBytes = 256 * 1024
const begin = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/u
const end = /-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----/u

/** Sanitization must precede tails, byte ranges and publication. Hold only a
 * bounded unfinished line, including splits inside UTF-8 or terminal escapes. */
class CommandLogFilter {
  private readonly block = Buffer.allocUnsafe(maxLineBytes)
  private length = 0
  private oversized = false
  private privateKey = false
  redacted = false

  constructor(private readonly emit: (value: string) => void, private readonly hidePaths: boolean) {}

  write(chunk: Buffer) {
    let at = 0
    while (at < chunk.length) {
      if (this.oversized) {
        const newline = chunk.indexOf(10, at)
        if (newline === -1) return
        at = newline + 1
        this.oversized = false
        continue
      }
      const count = chunk.copy(this.block, this.length, at)
      this.length += count
      at += count
      const bytes = this.block.subarray(0, this.length)
      const last = bytes.subarray(this.length - count).lastIndexOf(10)
      const consumed = last < 0 ? 0 : this.length - count + last + 1
      if (consumed > 0) {
        this.flush(bytes.subarray(0, consumed))
        bytes.copy(this.block, 0, consumed)
        this.length -= consumed
      } else if (this.length === maxLineBytes) {
        if (bytes.includes('-----BEGIN ')) this.privateKey = true
        this.emit('[REDACTED:oversized_line]\n')
        this.redacted = this.oversized = true
        this.length = 0
      }
    }
  }

  finish() {
    if (this.length) this.flush(this.block.subarray(0, this.length))
    this.length = 0
  }

  private flush(bytes: Buffer) {
    const raw = bytes.toString('utf8')
    let text = stripVTControlCharacters(raw)
    if (text !== raw) this.redacted = true
    // Remove PEM bodies before filtering individual assignments. A key may
    // span chunks or terminate with the process before its footer arrives.
    while (text) {
      if (this.privateKey) {
        const stop = end.exec(text)
        if (!stop) return
        text = text.slice(stop.index + stop[0].length)
        this.privateKey = false
      }
      const marker = text.search(begin)
      const clean = (this.hidePaths ? redactSensitiveText : redactSecrets)(marker < 0 ? text : text.slice(0, marker))
      this.emit(clean.value)
      if (clean.redacted) this.redacted = true
      if (marker < 0) return
      this.emit('[REDACTED:private_key]')
      this.privateKey = this.redacted = true
      text = text.slice(marker)
    }
  }
}

/** Public offsets address the sanitized UTF-8 stream. Keep one code point of
 * lookahead so paging forward never emits half a character. */
export function publicCommandPage(offset: number, limit: number) {
  const page = Buffer.alloc(limit + 4)
  let visibleBytes = 0
  const filter = new CommandLogFilter(text => {
    const data = Buffer.from(text)
    const start = Math.max(0, offset - visibleBytes)
    const to = Math.max(0, visibleBytes - offset)
    if (start < data.length && to < page.length) data.copy(page, to, start)
    visibleBytes += data.length
  }, true)
  return {
    write: (chunk: Buffer) => filter.write(chunk),
    result(running: boolean) {
      if (!running) filter.finish()
      const count = Math.min(page.length, Math.max(0, visibleBytes - offset))
      const continuation = (i: number) => i < count && (page[i]! & 0xc0) === 0x80
      let start = 0, stop = Math.min(limit, count)
      while (continuation(start)) start++
      while (continuation(stop)) stop++
      return { output: page.subarray(start, stop).toString('utf8'), visibleBytes,
        nextOffset: offset + stop < visibleBytes ? offset + stop : null }
    },
  }
}

const testOutputLimit = 20_000
export function testOutputTail(hidePaths: boolean) {
  let value = '', clipped = false
  const filter = new CommandLogFilter(text => {
    value += text
    if (value.length > testOutputLimit) {
      clipped = true
      value = value.slice(-testOutputLimit)
    }
  }, hidePaths)
  return {
    write: (chunk: Buffer) => filter.write(chunk),
    result() {
      filter.finish()
      if (clipped) value = '[…]\n' + value.slice(4).replace(/^[\udc00-\udfff]/u, '')
      return { value, redacted: clipped || filter.redacted }
    },
  }
}
