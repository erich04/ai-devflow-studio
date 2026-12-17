import { expect, it } from 'vitest'
import { acceptanceTraceFixture } from '@ai-devflow/shared/fixtures'
import { sha256Text } from '@ai-devflow/shared'
import { acceptanceLinkFixture } from './acceptance-links.fixture'
import { resolveLinkSource, readChecks, serializeChecks, reviewDraft } from './acceptance-links'

it('only anchors the exact archived patch, separating removed lines from added lines', async () => {
  const { source, input, diff } = await acceptanceLinkFixture(await acceptanceTraceFixture())
  expect(source.files[0]).toMatchObject({ path: 'colors.js', lines: [
    { side: 'old', line: 7, text: 'set("blue")' }, { side: 'new', line: 7, text: 'set("green")' },
  ] })
  for (const diffs of [
    [], [diff, diff], [{ ...diff, truncated: true }], [{ ...diff, redacted: true }],
    [{ ...diff, patch: diff.patch.replace('green', 'red') }], [{ ...diff, changedPaths: ['other.js'] }],
    [{ ...diff, nodeId: 'wrong' }], [{ ...diff, projectId: 'another' }], [{ ...diff, secretReplacementCount: 1 }],
  ]) {
    const other = await resolveLinkSource({ ...input, diffs })
    expect(other?.files).toEqual([])
    expect(other?.key).not.toEqual(source.key)
  }
  for (const delivery of [
    { ...input.delivery, status: 'failed' as const }, { ...input.delivery, expectedCommitSha: 'b'.repeat(40) },
    { ...input.delivery, testEvidenceId: 'old-test' }, { ...input.delivery, testEvidenceCreatedAt: '2025-01-01' },
    { ...input.delivery, localProjectId: 'another' },
  ]) expect(await resolveLinkSource({ ...input, delivery })).toBeUndefined()
})

it('isolates personal checks by author, approved version and commit and stores no patch, paths or identity', async () => {
  const { input, source } = await acceptanceLinkFixture(await acceptanceTraceFixture())
  const data = { 'AC-1': { verdict: 'issue' as const, anchors: [{ file: 0, side: 'new' as const, line: 7 }] } }
  const raw = serializeChecks(source, input.approval, data)
  expect(raw).not.toMatch(/set\(|colors\.js|Green|user-a|https:/u)
  expect(readChecks(source, input.approval, raw)).toEqual(data)
  expect(readChecks(source, input.approval, raw.replace('"line":7', '"line":9'))).toEqual({})
  expect(readChecks(source, input.approval, '{')).toEqual({})
  for (const other of [
    { ...input, account: 'user-b' }, { ...input, approval: { ...input.approval, revisionDigest: 'f'.repeat(64) } },
    { ...input, delivery: { ...input.delivery, expectedCommitSha: 'b'.repeat(40) },
      evidence: { ...input.evidence, sourceCommitSha: 'b'.repeat(40) } },
  ]) {
    const next = (await resolveLinkSource(other))!
    expect(next.key).not.toBe(source.key)
    expect(readChecks(next, input.approval, raw)).toEqual({})
  }
  const draft = reviewDraft(source, input.approval, data)
  expect(draft.reason).toContain('colors.js')
  expect(draft.reason).not.toContain('set("green")')
  expect(draft.items.map(i => i.id)).toEqual(['AC-1'])
})

it('never offers positions for a binary, incomplete, unbounded or ambiguous hunk', async () => {
  const { input, diff } = await acceptanceLinkFixture(await acceptanceTraceFixture())
  for (const contents of [
    'Binary files a/colors.js and b/colors.js differ',
    '@@ -1,2 +1,2 @@\n-old\n+new',
    '@@ -0,0 +9007199254741000 @@\n+new',
    '@@ -0,0 +7 @@\n+new\n@@ -0,0 +7 @@\n+also new',
  ]) {
    const patch = 'diff --git a/colors.js b/colors.js\n' + contents + '\n'
    const sourceDigest = await sha256Text(patch)
    const source = await resolveLinkSource({ ...input, delivery: { ...input.delivery, diffSourceDigest: sourceDigest },
      diffs: [{ ...diff, patch, sourceDigest }] })
    expect(source?.files).toEqual([{ path: 'colors.js', lines: [] }])
  }
})
