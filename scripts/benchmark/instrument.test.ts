// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { observation, summarizeTools } from './instrument'

describe('comparable delivery observations', () => {
  it('counts tool errors once, only considers identical reads redundant before another edit and never exports arguments', () => {
    const item = observation('read_file', { path: 'private.txt' }, 'success', 111, 'same')
    const failed = observation('write_file', { path: 'other' }, 'error', 141)
    const write = observation('apply_patch', { path: 'private.txt' }, 'success', 152)
    const unknown = observation('edit', {}, 'unknown', 153)
    const stats = summarizeTools([item, item, failed, write, item, unknown], 100)
    expect(stats).toEqual({ observed: 6, failed: 1, duplicateReads: 1, unknown: 1, firstWriteMs: 52 })
    expect(JSON.stringify(stats)).not.toContain('private')
  })
  it('does not assign V2 fictitious tool calls or count different responses as duplicate', () => {
    expect(summarizeTools([], 33).firstWriteMs).toBeNull()
    const rows = ['a', 'b'].map((content) => observation('read', { path: 'f' }, 'success', 123, content))
    expect(summarizeTools(rows, 121).duplicateReads).toBe(0)
  })
})
