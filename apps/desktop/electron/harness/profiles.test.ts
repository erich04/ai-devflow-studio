// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import type { NativeConversationRequest } from '@ai-devflow/shared'
import { codingHarnessFixture, codingToolReply } from '../native-coding-test-fixture'
import { CodingCandidateWorkspace } from '../coding-candidate-workspace'
import { mutateNativeCodingSession } from '../native-coding-session'
import { assignment } from './profiles'
import { requireContributions } from './squad'

const paths = ['value.test.ts']
const group = assignment({
  profile: { name: 'lead', role: 'lead', instructions: 'LEAD-ONLY', skills: [] },
  squad: {
    name: 'pair',
    members: [
      {
        profile: {
          name: 'writer',
          role: 'test_author',
          instructions: 'TEST-ONLY',
          skills: [{ name: 'race', description: 'Probe', body: 'CLOCK-ONLY' }],
        },
        paths,
        required: true,
      },
      {
        profile: { name: 'check', role: 'verifier', instructions: 'VERIFY-ONLY', skills: [] },
        paths: [],
        required: true,
      },
    ],
  },
})
const task = { title: 'Check value', prompt: 'Look at value.ts', maxTokens: 2000, maxCostUsd: 0.2 }
it('enforces the selected roster, isolates role advice and waits for merged code and current verification', async () => {
  const seen: Record<string, string[]> = { lead: [], test_author: [], verifier: [] }
  let n = 0
  const f = await codingHarnessFixture(
    async (request: NativeConversationRequest) => {
      const reply = (name: string, args: unknown) => codingToolReply('squad-' + ++n, name, args)
      const first = request.messages[0]?.content ?? ''
      const role = first.includes('rootObjectiveVersion') ? JSON.parse(first).role : 'lead'
      const results = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
      seen[role]!.push(JSON.stringify(request))
      if (role === 'test_author') {
        if (!results.length)
          return reply('write_file', {
            path: paths[0],
            expectedHash: '',
            content:
              "import assert from 'node:assert/strict'\nimport {value} from './value'\nassert.equal(value,1)\n",
          })
        return reply('propose_changeset', { summary: 'Test value' })
      }
      if (role === 'verifier') {
        if (!results.length) return reply('report_findings', { summary: 'Nothing read yet', sources: [] })
        if (results.length === 1) return reply('read_file', { path: 'value.ts' })
        if (results.length === 2) return reply('read_file', { path: paths[0] })
        return reply('report_findings', { summary: 'Verified the new check of value 1', sources: [paths[0]] })
      }
      switch (results.length) {
        case 0:
          return reply('delegate_task', { ...task, role: 'test_author', paths, mode: 'isolated_coding' })
        case 1:
          return reply('await_task', { codingRunId: results[0].codingRunId })
        case 2:
          return reply('merge_task', {
            codingRunId: results[0].codingRunId,
            childChangeSetId: results[1].revision?.id,
            expectedParentRevision: results[0].baseDigest,
          })
        case 3:
          return reply('propose_changeset', { summary: 'Premature' })
        case 4:
          return reply('delegate_task', { ...task, role: 'verifier', paths: [], mode: 'read_only' })
        case 5:
          return reply('await_task', { codingRunId: results[4].codingRunId })
        default:
          return reply('propose_changeset', { summary: 'Verified' })
      }
    },
    undefined,
    {},
    undefined,
    { assignment: group },
  )
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const root = (await f.store.getNativeCodingSession('native-coding'))!
    expect(
      root.status,
      JSON.stringify([
        root.pauseReason,
        root.toolReceipts.map((t) => [t.name, t.error, (t.result as { error?: string })?.error]),
      ]),
    ).toBe('review')
    expect(root.revisions.map((x) => x.summary)).toEqual(['Verified'])
    expect(root.toolReceipts[3]?.result).toMatchObject({ error: expect.stringContaining('verifier') })
    expect(seen.lead!.join()).toContain('LEAD-ONLY')
    expect(seen.lead!.join()).not.toContain('CLOCK-ONLY')
    expect(seen.test_author!.join()).toContain('CLOCK-ONLY')
    expect(seen.test_author!.join()).not.toContain('LEAD-ONLY')
    expect(seen.verifier!.join()).toContain('VERIFY-ONLY')
    expect(seen.verifier!.join()).toContain('Cite at least one')
    const revision = root.revisions[0]!
    const workspace = await CodingCandidateWorkspace.open(root.binding!.workspaceRoot)
    const original = (await f.store.getNativeCodingSession(root.children[1]!.sessionId))!
    const report = original.toolReceipts.filter((r) => r.name === 'report_findings').at(-1)!
    const read = original.toolReceipts.find((r) => r.name === 'read_file' && r.input.path === 'value.ts')!
    const source = { path: 'value.ts', hash: (read.result as { hash: string }).hash }
    const check = async (sources: unknown, reads: 'before' | 'after' | 'missing' = 'before', extra = {}) => {
      const worker = structuredClone(original)
      const receipt = worker.toolReceipts.find((r) => r.id === report.id)!
      receipt.result = { ...(report.result as object), sources, ...extra }
      if (reads === 'after')
        worker.toolReceipts = [receipt, ...worker.toolReceipts.filter((r) => r.name !== 'report_findings')]
      if (reads === 'missing') worker.toolReceipts = worker.toolReceipts.filter((r) => r.name !== 'read_file')
      return requireContributions(
        { getNativeCodingSession: async (id) => (id === worker.id ? worker : f.store.getNativeCodingSession(id)) },
        root,
        revision.operations,
        revision.target.digest,
        workspace,
      )
    }
    const linked = [{ path: paths[0], hash: revision.operations.find((op) => op.path === paths[0])!.after!.hash }]
    await expect(check(linked)).resolves.toBeUndefined()
    for (const citations of [
      [],
      [source],
      [{ ...source, path: paths[0] }],
      [{ path: paths[0], hash: '0'.repeat(64) }],
    ]) {
      await expect(check(citations)).rejects.toThrow(/verifier/)
    }
    await expect(check(linked, 'missing')).rejects.toThrow(/verifier/)
    await expect(check(linked, 'after')).rejects.toThrow(/verifier/)
    for (const extra of [{ summary: ' ' }, { baseDigest: 'stale' }, { role: 'explorer' }, { denied: true }]) {
      await expect(check(linked, 'before', extra)).rejects.toThrow(/verifier/)
    }
    expect(seen.verifier!.join()).not.toContain('CLOCK-ONLY')
    await expect(
      mutateNativeCodingSession(f.store, 'native-coding', (draft) => {
        delete draft.binding!.assignment
      }),
    ).rejects.toThrow()
  } finally {
    await f.executor.shutdown()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
}, 30000)

it('accepts a real caller citation for binary-only changes but still requires changed text in a mixed revision', async () => {
  const team = assignment({
    profile: { name: 'lead', role: 'lead', instructions: 'Coordinate', skills: [] },
    squad: {
      name: 'assets',
      members: [
        {
          profile: { name: 'check', role: 'verifier', instructions: 'Check asset', skills: [] },
          paths: [],
          required: true,
        },
      ],
    },
  })
  let step = 0
  const fixture = await codingHarnessFixture(
    async (request) => {
      const reply = (name: string, args: unknown) => codingToolReply('asset-' + ++step, name, args)
      const results = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
      if (request.messages[0]?.content?.includes('rootObjectiveVersion')) {
        if (!results.length) return reply('read_file', { path: 'asset.bin' })
        if (results.length === 1) return reply('read_file', { path: 'load.ts' })
        return reply('report_findings', {
          summary: 'The caller reads asset.bin. Cannot verify the opaque contents.',
          sources: ['load.ts'],
        })
      }
      if (!results.length)
        return reply('write_file', { path: 'asset.bin', expectedHash: '', content: 'bin\u0000data' })
      if (results.length === 1)
        return reply('delegate_task', { ...task, role: 'verifier', paths: [], mode: 'read_only' })
      if (results.length === 2) return reply('await_task', { codingRunId: results[1].codingRunId })
      if (results.length === 3) return reply('propose_changeset', { summary: 'Added binary' })
      return reply('ask_user', { question: 'Unable to submit' })
    },
    undefined,
    {},
    undefined,
    { assignment: team, baselineFiles: { 'load.ts': "export const resource = 'asset.bin'\n" } },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const root = (await fixture.store.getNativeCodingSession('native-coding'))!
    expect(
      root.status,
      JSON.stringify(root.toolReceipts.map((r) => [r.name, r.error, (r.result as { error?: string })?.error])),
    ).toBe('review')
    const verifier = (await fixture.store.getNativeCodingSession(root.children[0]!.sessionId))!
    expect(verifier.toolReceipts[0]?.result).toMatchObject({ binary: true })
    const revision = root.revisions[0]!
    const workspace = await CodingCandidateWorkspace.open(root.binding!.workspaceRoot)
    const extra = revision.base.files.find((file) => file.path === 'value.ts')!
    // Exercise the same check with the content of another text file among the operations.
    const changes = [
      ...revision.operations,
      { kind: 'create' as const, path: 'new.ts', before: null, after: { ...extra, path: 'new.ts' } },
    ]
    await expect(
      requireContributions(fixture.store, root, changes, revision.target.digest, workspace),
    ).rejects.toThrow(/verifier/)
    await expect(
      requireContributions(fixture.store, root, revision.operations, 'a'.repeat(64), workspace),
    ).rejects.toThrow(/verifier/)
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
}, 30000)
