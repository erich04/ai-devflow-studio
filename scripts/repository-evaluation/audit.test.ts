import { describe, expect, it } from 'vitest'
import { visibleCandidateChanges } from './audit.mjs'
import { sha } from './study.mjs'

const excludedPaths = ['.env.*', '.cache']
const files = [{ path: 'apps/edit.ts', hash: '1'.repeat(64), mode: 420, size: 3 }]
const baseline = { schemaVersion: 1, files, excludedPaths }
const digest = sha(JSON.stringify(baseline))
const manifest = { ...baseline, digest }
const binding = { excludedPaths: [...excludedPaths].reverse(), digest, fileCount: 1 }

describe('candidate and delivery scope', () => {
  it('excludes only absent baseline private inputs without removing real deletions or new files', () => {
    const retained = [
      { path: 'apps/edit.ts', kind: 'deleted' },
      { path: '.env', kind: 'deleted' },
      { path: 'local/.env.other', kind: 'added' },
      { path: 'config/.env.foo', kind: 'modified' },
      { path: 'env.example', kind: 'deleted' },
      { path: 'apps/.cache/a.txt', kind: 'deleted' },
    ]
    const raw = [
      ...retained,
      { path: '.env.example', kind: 'deleted' },
      { path: 'deploy/.ENV.example', kind: 'deleted' },
    ]
    expect(visibleCandidateChanges(raw, manifest, binding)).toEqual(retained)
    expect(raw).toHaveLength(8)
  })
  it('never erases a path in the frozen manifest or trusts changed exclusions', () => {
    const files = [{ path: '.env.example', hash: '1'.repeat(64), mode: 420, size: 3 }]
    const base = { ...baseline, files }
    const digest = sha(JSON.stringify(base))
    const changes = [{ path: files[0]!.path, kind: 'deleted' }]
    expect(visibleCandidateChanges(changes, { ...base, digest }, { ...binding, digest })).toEqual(changes)
    expect(() => visibleCandidateChanges(changes, { ...manifest, files }, binding)).toThrow(/manifest/)
    expect(() => visibleCandidateChanges(changes, manifest, { ...binding, excludedPaths: [] })).toThrow(/manifest/)
    expect(() => visibleCandidateChanges(changes, manifest, undefined)).toThrow(/manifest/)
  })
})
