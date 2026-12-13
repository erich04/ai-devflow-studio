// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  createOpenAiCompatibleAgentProvider,
  runWorkflowStageAgent,
  buildCodingBrief,
  CODING_BRIEF_MAX_BYTES,
  resolveCodingApproval,
  advanceWorkflowAfterGateApproval,
  buildDesignRevisionIdentity,
  codingBriefFootprint,
  exceedsCodingBrief,
  resolveDesignRevisionInput,
} from '@ai-devflow/shared'
import { designRevisionFixture } from '../src/testing/design-revision'
import { createLocalStore } from './local-store'
import { parseBriefRecoveryInput } from './ipc-contract'
import { createWorkflowRuntime } from './workflow-runtime'
import { requireCurrentDesignRevision, designApprovalEvent } from './gate-approval-design'
import { commitDesignRevision } from './design-revision-completion'

const roots: string[] = []
const at = '2026-11-01T11:00:00.000Z'
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true })
})
async function setup(large: boolean | number = true) {
  const f = await designRevisionFixture()
  if (typeof large === 'number') {
    f.design.content += 'x'.repeat(large - codingBriefFootprint(f.run, f.artifacts)!.minimumBytes)
  } else if (large) f.design.content = '方案'.repeat(4900)
  const gateId = f.run.currentNodeId
  const { run } = advanceWorkflowAfterGateApproval({
    run: f.run,
    approvedNodeId: gateId,
    now: '2026-10-11T00:00:00.000Z',
  })
  const dbPath = join(await mkdtemp(join(tmpdir(), 'brief-recovery-')), 'db.sqlite')
  roots.push(join(dbPath, '..'))
  const store = await createLocalStore({ dbPath })
  await store.saveRun(run)
  for (const item of f.artifacts) await store.saveArtifact(item)
  const identity = await buildDesignRevisionIdentity(f.design)
  await store.saveEvent({
    id: 'approved-original',
    runId: run.id,
    nodeId: gateId,
    sequence: 1,
    kind: 'approval',
    timestamp: run.updatedAt,
    message: 'Approved',
    designAudit: { version: 1, action: 'approved', actorId: run.creatorId, ...identity },
  })
  const input = {
    runId: run.id,
    nodeId: run.currentNodeId,
    expectedRunVersion: run.version,
    expectedDesignRevision: identity,
  }
  return { ...f, store, dbPath, run, input, gateId }
}

it('returns an unstarted oversized build to design once, leaving prior approval and material immutable across restart', async () => {
  const f = await setup()
  const { recoverOversizedBrief } = await import('./brief-recovery')
  const input = parseBriefRecoveryInput(f.input)
  expect(() => parseBriefRecoveryInput({ ...input, actorId: 'other' })).toThrow()
  const record = await recoverOversizedBrief(f.store, input, at)
  expect(record.run).toMatchObject({ status: 'paused_at_gate', version: f.run.version + 1, currentNodeId: f.gateId })
  expect(record.run.nodes.find((n) => n.id === f.run.currentNodeId)?.status).toBe('pending')
  await expect(recoverOversizedBrief(f.store, input, at)).rejects.toThrow()
  f.store.close()
  const reopened = await createLocalStore({ dbPath: f.dbPath })
  try {
    const run = (await reopened.getRun(f.run.id))!
    const artifacts = await reopened.listArtifacts(f.run.id)
    expect(artifacts.find((item) => item.id === f.design.id)).toEqual(f.design)
    const events = await reopened.listEvents(run.id)
    expect(events).toHaveLength(2)
    expect(events[0]?.designAudit).toMatchObject(f.input.expectedDesignRevision)
    expect(events[1]?.briefRecovery).toMatchObject({
      actorId: run.creatorId,
      fromVersion: f.run.version,
      design: f.input.expectedDesignRevision,
    })
    expect(JSON.stringify(events[1])).not.toContain(f.design.content)
    expect(exceedsCodingBrief(codingBriefFootprint(run, artifacts))).toBe(true)
    const request = {
      expectedRunVersion: run.version,
      previous: input.expectedDesignRevision,
      proposals: [],
      changeRequest: '保留全部验收条件，删除重复示例。',
    }
    const revision = await resolveDesignRevisionInput({ run, gateNodeId: f.gateId, artifacts, request })
    expect(revision.previous.id).toBe(f.design.id)
    const runtime = createWorkflowRuntime(reopened)
    const confirmation = {
      runId: run.id,
      command: { type: 'approve_gate' as const, nodeId: f.gateId },
      now: '2026-11-02T00:00:00.000Z',
      approval: {
        roleAllowed: true,
        policy: { blocksApproval: false },
        review: 'not_required' as const,
        budget: 'not_required' as const,
      },
    }
    expect((await runtime.execute(confirmation)).blockers[0]?.code).toBe('coding_brief_too_large')
    let prompt = ''
    const provider = createOpenAiCompatibleAgentProvider({
      id: 'deepseek',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'fixture',
      fetcher: async (_url, init) => {
        prompt = JSON.parse(String(init?.body)).messages[1].content
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: 'Concise design',
                  summary: 'Keep existing tasks',
                  content: 'Filter search by title. Preserve filters and storage.',
                  goals: ['Search'],
                  acceptanceCriteria: ['Preserve tasks'],
                  nonGoals: ['Dependencies'],
                  openQuestions: [],
                  assumptions: [],
                  risks: [],
                }),
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
        })
      },
    })
    const generated = await runWorkflowStageAgent({
      run,
      node: revision.node,
      artifacts,
      designRevision: request,
      runtime: 'electron',
      requestedBy: run.creatorId,
      provider,
    })
    expect(prompt).toContain('CODING_BRIEF_CAPACITY')
    expect(prompt).toContain(f.design.content)
    const updated = await commitDesignRevision({
      run,
      gateNodeId: f.gateId,
      store: reopened,
      request,
      generated,
      actor: { userId: run.creatorId, userName: 'Owner' },
    })
    const docs = await reopened.listArtifacts(run.id)
    const gateNode = updated.run.nodes.find((n) => n.id === f.gateId)!
    const check = { run: updated.run, gateNode, artifacts: docs }
    await expect(requireCurrentDesignRevision({ ...check, expected: input.expectedDesignRevision })).rejects.toThrow()
    const { identity } = await requireCurrentDesignRevision({
      ...check,
      expected: await buildDesignRevisionIdentity(updated.artifact),
    })
    const event = designApprovalEvent({
      identity,
      actorId: run.creatorId,
      base: {
        id: 'signature-v2',
        kind: 'approval',
        sequence: 4,
        runId: run.id,
        nodeId: f.gateId,
        timestamp: confirmation.now,
        message: 'Approved revised design',
      },
    })
    const next = await runtime.execute({
      ...confirmation,
      candidates: { events: [event] },
      expectedRunUpdatedAt: updated.run.updatedAt,
    })
    if (!next.applied) throw new Error(JSON.stringify(next.blockers))
    expect(next.run.status).toBe('building')
    const requirement = docs.find((d) => d.kind === 'clarification')!
    expect((await resolveCodingApproval(next.run, docs))?.artifactId).toBe(requirement.id)
    for (const executionModel of [undefined, 'native-harness-v3'] as const) {
      const brief = buildCodingBrief({
        run: next.run,
        node: next.nextNode!,
        upstreamArtifacts: docs,
        knowledgeReferences: [],
        governanceChecks: [],
        gateDecisions: [],
        testEvidence: [],
        ...(executionModel ? { executionModel } : {}),
        project: {
          id: run.projectId,
          name: 'Test',
          path: roots[0]!,
          packageManager: 'npm',
          detectedTestCommand: 'npm test',
          testCommand: 'npm test',
          createdAt: at,
          updatedAt: at,
        },
        userInstruction: 'Implement the approved design',
        worktreePath: '<test>',
        branchName: 'test',
        maxContextBytes: CODING_BRIEF_MAX_BYTES,
      })
      expect(brief.prompt).toContain(updated.artifact.content)
      expect(brief.prompt).toContain(requirement.content)
      expect(brief.prompt).not.toContain(f.design.content)
      expect(Buffer.byteLength(brief.prompt)).toBeLessThanOrEqual(CODING_BRIEF_MAX_BYTES)
    }
    expect(
      (await reopened.listEvents(run.id)).filter((e) => e.designAudit).map((e) => e.designAudit!.artifactId),
    ).toEqual([f.design.id, updated.artifact.id])
  } finally {
    reopened.close()
  }
})

it('refuses a normal sized build, stale design, changed actor rights or a write racing first coding evidence', async () => {
  const { recoverOversizedBrief } = await import('./brief-recovery')
  for (const large of [false, true]) {
    const f = await setup(large)
    try {
      if (!large) await expect(recoverOversizedBrief(f.store, f.input, at)).rejects.toThrow()
      else {
        await expect(
          recoverOversizedBrief(
            f.store,
            {
              ...f.input,
              expectedDesignRevision: { ...f.input.expectedDesignRevision, contentDigest: '0'.repeat(64) },
            },
            at,
          ),
        ).rejects.toThrow()
        const mock = vi
          .spyOn(f.store, 'getDesktopPairingCredential')
          .mockResolvedValue({
            localProjectId: f.run.projectId,
            userId: 'reader',
            role: 'member',
            tokenId: 'reader',
            organizationId: 'org',
            projectId: 'team',
            authAccountId: 'account',
            projectMemberships: [],
            createdAt: at,
          })
        await expect(recoverOversizedBrief(f.store, f.input, at)).rejects.toThrow()
        mock.mockResolvedValue({
          localProjectId: f.run.projectId,
          userId: 'lead',
          role: 'lead',
          tokenId: 'expired',
          organizationId: 'org',
          projectId: 'team',
          authAccountId: 'account',
          projectMemberships: [{ projectId: 'team', userId: 'lead', role: 'lead' }],
          createdAt: at,
          expiresAt: at,
        })
        await expect(recoverOversizedBrief(f.store, f.input, at)).rejects.toThrow()
        mock.mockRestore()
        // The last async read runs outside the serialized store mutation. Another writer wins the race.
        vi.spyOn(f.store, 'getDesktopPairingCredential').mockImplementationOnce(async () => {
          await f.store.saveTestEvidence({
            id: 'racing-check',
            projectId: f.run.projectId,
            runId: f.run.id,
            nodeId: f.input.nodeId,
            command: 'npm test',
            status: 'passed',
            summary: 'ok',
            stdout: '',
            stderr: '',
            createdAt: at,
            cwd: roots.at(-1)!,
            exitCode: 0,
            durationMs: 5,
            redacted: true,
          })
          return null
        })
        await expect(recoverOversizedBrief(f.store, f.input, at)).rejects.toThrow()
        expect(await f.store.listTestEvidence(f.run.id)).toHaveLength(1)
      }
      expect(await f.store.getRun(f.run.id)).toEqual(f.run)
      expect(await f.store.listEvents(f.run.id)).toHaveLength(1)
    } finally {
      f.store.close()
    }
  }
})

it('records a real V3 assembly overflow below the preflight threshold and allows an audited return after restart', async () => {
  const { createFakeCodingEngineAdapter } = await import('./coding-engine')
  const { createCodingExecutorCompatibilityAdapter } = await import('./coding-executor')
  const { createCodingRuntime } = await import('./coding-runtime')
  const { recoverOversizedBrief } = await import('./brief-recovery')
  const { oversizedBuildTarget } = await import('@ai-devflow/shared')
  const f = await setup(23_500)
  const executor = createCodingExecutorCompatibilityAdapter(createFakeCodingEngineAdapter())
  executor.descriptor = { ...executor.descriptor, version: 3 }
  const start = vi.spyOn(executor, 'start')
  try {
    expect(oversizedBuildTarget(f.run, f.artifacts)).toBeUndefined()
    await f.store.upsertProject({
      id: f.run.projectId, name: 'Test', path: roots[0]!, packageManager: 'npm',
      detectedTestCommand: 'npm test', testCommand: 'npm test', createdAt: at, updatedAt: at,
    })
    const runtime = createCodingRuntime({ store: f.store, executor, now: () => at })
    const attempt = () => runtime.runCodingAgent({
      runId: f.run.id, nodeId: f.run.currentNodeId, projectId: f.run.projectId, requestedBy: f.run.creatorId,
      providerId: executor.providerId, userInstruction: 'Only implement the approved design. Private detail.',
    })
    await expect(attempt()).rejects.toThrow('narrow the task')
    await expect(attempt()).rejects.toThrow('narrow the task')
    expect(start).not.toHaveBeenCalled()
    expect(await f.store.listCodingAgentRuns()).toHaveLength(0)
  } finally {
    f.store.close()
  }
  const store = await createLocalStore({ dbPath: f.dbPath })
  try {
    const events = await store.listEvents(f.run.id)
    expect(events).toHaveLength(2)
    expect(JSON.stringify(events)).not.toContain('Private detail')
    const target = oversizedBuildTarget(f.run, f.artifacts, events)
    expect(target?.overflow?.requiredBytes).toBeGreaterThan(24_000)
    expect(oversizedBuildTarget({ ...f.run, version: f.run.version + 1 }, f.artifacts, events)).toBeUndefined()
    const result = await recoverOversizedBrief(store, f.input, at)
    expect(result.run.currentNodeId).toBe(f.gateId)
    expect(result.event.briefRecovery?.overflow).toEqual(target!.overflow)
    expect((await store.listEvents(f.run.id))[0]?.designAudit).toMatchObject(f.input.expectedDesignRevision)
  } finally {
    store.close()
  }
})
