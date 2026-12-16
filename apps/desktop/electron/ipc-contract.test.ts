import { describe, expect, it } from 'vitest'
import type { McpServerDefinition } from '@ai-devflow/shared'
import {
  ipcChannels,
  parseTestEnvironmentInput,
  parseContextCollapseEnabled,
  parseManualCompactInput,
  parseCreateCodingRuntimeBudgetApprovalInput,
  parseApproveGateInput,
  parseAdvanceAgentRuntimeInput,
  parseCancelAgentRuntimeInput,
  parseAgentProviderCredentialInput,
  parseAgentProviderRemovalInput,
  parseProviderThinkingInput,
  parseCancelCodingAgentRunInput,
  parseCreateAcceptanceBundleInput,
  parseCreatePrDraftInput,
  parsePrepareGitHubDeliveryInput,
  parseReviseGitHubDeliveryInput,
  parseRetryGitHubDeliveryInput,
  parseResumeGitHubDeliveryInput,
  parseStopGitHubDeliveryInput,
  parseStartAgentRuntimeInput,
  parseVerifyGitHubDeliveryRevocationInput,
  parseCreateRunInput,
  parseDeleteRunInput,
  parseCompleteWorkflowAgentNodeInput,
  parseCancelWorkflowAgentNodeInput,
  parseRequestClarificationChangesInput,
  parsePairDesktopInput,
  parseMcpServersInput,
  parseOpenManagedWorktreeInput,
  parseReplyCodingPermissionInput,
  parseReplyCodingQuestionInput,
  parseRenewCodingPermissionInput,
  parseLoadRepositoryKnowledgeInput,
  parseGetAgentRuntimeInput,
  parseGetCoordinationSessionInput,
  parseGetCodingChangeSetPreviewInput,
  parseSaveCodingRuntimeConfigurationInput,
  parseStartCoordinationPlanInput,
  parseResumeCoordinationSessionInput,
  parseStartCoordinationTaskInput,
  parseCancelCoordinationSessionInput,
  parseListAgentMemoryLifecycleInput,
  parseDeleteAgentMemoryInput,
  parsePromoteAgentMemoryCandidateInput,
  parseDismissAgentMemoryCandidateInput,
  parseReviseAgentMemoryInput,
  parseListAgentRuntimesInput,
  parseListCoordinationSessionsInput,
  parseListWorkRequestsInput,
  parseMaterializeWorkRequestInput,
  parseRefreshRepositoryKnowledgeInput,
  parseRunCodingAgentInput,
  parseRunKnowledgeReviewInput,
  parseRemoteSnapshotInput,
  parseRetryRemoteSyncOperationInput,
  parseRunProjectTestsInput,
  parseSaveGateOverrideInput,
  parseSaveProjectTestCommandInput,
  parseSettingsInput,
  parseConfigureProjectMemoryInput,
  parseProjectMemoryProjectInput,
  parseClearProjectMemoryInput,
  parseRefreshProjectKnowledgePageInput,
  parseForgetProjectMemoryInput,
  parseForgetProjectMemorySourceInput,
  parseListProjectMemoriesInput,
  parseUpdateProjectMemoryInput,
  parseReviewProjectMemoryInput,
  parseValidateTestCommandInput,
} from './ipc-contract'

const mcpServer: McpServerDefinition = {
  id: 'mcp-filesystem',
  name: 'Filesystem',
  command: 'npx @modelcontextprotocol/server-filesystem',
  permission: 'read',
  enabledLocally: true,
  lastAuditEvent: 'Enabled locally',
}

describe('IPC contract parsers', () => {
  it('accepts only boolean collapse settings and bounded, identifier-only compact commands', () => {
    for (const value of [true, false]) expect(parseContextCollapseEnabled(value)).toBe(value)
    for (const value of [1, 0, '1', 'false', null, undefined, {}]) expect(() => parseContextCollapseEnabled(value)).toThrow('enabled')
    for (const input of [{ sessionId: 'one' }, { sessionId: 'id', target: 'conversation' }, { sessionId: 'x'.repeat(200), target: 'coding' }])
      expect(parseManualCompactInput(input)).toEqual(input)
    for (const input of [null, 'id', [], {}, { sessionId: 1 }, { sessionId: '' }, { sessionId: ' ' }, { sessionId: 'x'.repeat(201) },
      { sessionId: 'bad\nID' }, { sessionId: 'id', target: null }, { sessionId: 'id', target: undefined }, { sessionId: 'id', target: 'other' },
      { sessionId: 'id', text: 'private' }]) expect(() => parseManualCompactInput(input)).toThrow()
  })

  it('accepts an explicit model scope for non-coding approvals and rejects an empty scope', () => {
    const input = { projectId: 'p', requestedBy: 'u', providerId: 'saved-review', maxAdditionalCostUsd: 1, reason: 'Explicit scoped approval' }
    expect(parseCreateCodingRuntimeBudgetApprovalInput(input)).toEqual(input)
    expect(() => parseCreateCodingRuntimeBudgetApprovalInput({ ...input, providerId: '' })).toThrow()
    expect(() => parseCreateCodingRuntimeBudgetApprovalInput({ ...input, apiKey: 'never accepted' })).toThrow()
  })
  it('accepts a valid save test command payload', () => {
    expect(parseSaveProjectTestCommandInput({ projectId: 'project-1', testCommand: 'pnpm test' })).toEqual({
      projectId: 'project-1',
      testCommand: 'pnpm test',
    })
  })

  it('accepts a valid validate test command payload', () => {
    expect(parseValidateTestCommandInput({ projectId: 'project-1', testCommand: 'pnpm test' })).toEqual({
      projectId: 'project-1',
      testCommand: 'pnpm test',
    })
  })

  it('rejects an empty validate test command payload', () => {
    expect(() => parseValidateTestCommandInput({ projectId: 'project-1', testCommand: ' ' })).toThrow(
      /testCommand/,
    )
  })

  it('rejects an empty test command payload', () => {
    expect(() => parseSaveProjectTestCommandInput({ projectId: 'project-1', testCommand: ' ' })).toThrow(
      /testCommand/,
    )
  })

  it('accepts a valid run project tests payload', () => {
    expect(
      parseRunProjectTestsInput({
        projectId: 'project-1',
        runId: 'run-1',
        nodeId: 'node-test',
      }),
    ).toEqual({ projectId: 'project-1', runId: 'run-1', nodeId: 'node-test' })
  })
  it('parses a desktop acceptance decision only with one exact, bounded identity', () => {
    const expectedAcceptance = { runVersion: 7, artifactId: 'bundle', reviewId: 'review', digest: 'd'.repeat(64) }
    const input = { runId: 'run', nodeId: 'accept', expectedAcceptance }
    expect(parseApproveGateInput(input)).toEqual(input)
    for (const patch of [{ runVersion: 0 }, { artifactId: '  ' }, { reviewId: null },
      { digest: 'd'.repeat(63) }, { approve: true }]) {
      expect(() => parseApproveGateInput({ ...input, expectedAcceptance: { ...expectedAcceptance, ...patch } })).toThrow()
    }
  })


  it('accepts an exact design revision and rejects malformed ones (plan S4, Z2)', () => {
    const expectedDesignRevision = { artifactId: 'artifact-run-1-design', updatedAt: '2026-09-28T10:00:00.000Z', contentDigest: 'b'.repeat(64) }
    expect(parseApproveGateInput({ runId: 'run-1', nodeId: 'design-gate', expectedDesignRevision })).toEqual({
      runId: 'run-1', nodeId: 'design-gate', expectedDesignRevision,
    })
    for (const invalid of [
      'artifact-run-1-design',
      { ...expectedDesignRevision, contentDigest: 'B'.repeat(64) },
      { ...expectedDesignRevision, updatedAt: 'not a time' },
      { ...expectedDesignRevision, updatedAt: ` ${expectedDesignRevision.updatedAt}` },
      { ...expectedDesignRevision, artifactId: '' },
      { ...expectedDesignRevision, revision: 1 },
      { artifactId: expectedDesignRevision.artifactId, updatedAt: expectedDesignRevision.updatedAt },
    ]) {
      expect(() => parseApproveGateInput({ runId: 'run-1', nodeId: 'design-gate', expectedDesignRevision: invalid })).toThrow(/Invalid/)
    }
  })

  it('keeps gate approval input identifier-only', () => {
    expect(
      parseApproveGateInput({
        runId: 'run-1',
        nodeId: 'node-gate',
      }),
    ).toEqual({ runId: 'run-1', nodeId: 'node-gate' })

    expect(() =>
      parseApproveGateInput({
        runId: 'run-1',
        nodeId: 'node-gate',
        userId: 'spoofed-owner',
        userName: 'Spoofed Owner',
        role: 'owner',
      }),
    ).toThrow(/unexpected field/i)
  })

  it('accepts an exact clarification revision identity and rejects forged actor fields', () => {
    const digest = 'a'.repeat(64)
    expect(parseRequestClarificationChangesInput({
      runId: 'run-1', nodeId: 'node-gate', artifactId: 'artifact-clarification-v1',
      revision: 1, revisionDigest: digest, reason: 'Clarify the boundary.',
    })).toEqual({
      runId: 'run-1', nodeId: 'node-gate', artifactId: 'artifact-clarification-v1',
      revision: 1, revisionDigest: digest, reason: 'Clarify the boundary.',
    })
    expect(() => parseRequestClarificationChangesInput({
      runId: 'run-1', nodeId: 'node-gate', artifactId: 'artifact-clarification-v1',
      revision: 1, revisionDigest: digest, reason: 'Clarify.', actorId: 'forged-owner',
    })).toThrow(/unexpected field/i)
  })
  it('accepts 0-20 exact unique proposal identities on a clarification revision request', () => {
    const digest = 'a'.repeat(64)
    const base = { runId: 'run-1', nodeId: 'node-gate', artifactId: 'artifact-clarification-v1',
      revision: 1, revisionDigest: digest, reason: 'Clarify the boundary.' }
    const identity = (index: number) => ({ artifactId: `conversation-proposal-${index}`,
      updatedAt: '2026-10-30T10:00:00.000Z', contentDigest: 'b'.repeat(64) })
    expect(parseRequestClarificationChangesInput({ ...base, proposals: [] })).toEqual({ ...base, proposals: [] })
    expect(parseRequestClarificationChangesInput({ ...base, proposals: [identity(1)] })).toEqual({ ...base, proposals: [identity(1)] })
    expect(parseRequestClarificationChangesInput({ ...base, proposals: Array.from({ length: 20 }, (_item, index) => identity(index)) }).proposals).toHaveLength(20)
    expect(parseRequestClarificationChangesInput(base)).not.toHaveProperty('proposals')
    for (const proposals of [
      'conversation-proposal-1',
      [identity(1), identity(1)],
      Array.from({ length: 21 }, (_item, index) => identity(index)),
      [{ ...identity(1), contentDigest: 'not-a-digest' }],
      [{ ...identity(1), extra: true }],
      [null],
    ]) {
      expect(() => parseRequestClarificationChangesInput({ ...base, proposals }))
        .toThrow('Invalid clarification proposal selection')
    }
  })

  it('binds Agent Runtime commands to the selected project, Run, and exact checkpoint', () => {
    expect(parseStartAgentRuntimeInput({
      runId: 'run-1',
      nodeId: 'node-1',
      localProjectId: 'project-1',
    })).toEqual({
      runId: 'run-1',
      nodeId: 'node-1',
      localProjectId: 'project-1',
    })
    const command = {
      runtimeId: 'agent-runtime-1',
      runId: 'run-1',
      localProjectId: 'project-1',
      expectedVersion: 4,
      expectedCheckpointVersion: 4,
    }
    expect(parseAdvanceAgentRuntimeInput(command)).toEqual(command)
    expect(parseCancelAgentRuntimeInput(command)).toEqual(command)

    for (const incomplete of [
      { runtimeId: 'agent-runtime-1' },
      { ...command, runId: '' },
      { ...command, localProjectId: '' },
      { ...command, expectedVersion: 0 },
      { ...command, expectedCheckpointVersion: 1.5 },
    ]) {
      expect(() => parseAdvanceAgentRuntimeInput(incomplete)).toThrow()
      expect(() => parseCancelAgentRuntimeInput(incomplete)).toThrow()
    }

    for (const forbidden of [
      { path: '/tmp/repository' },
      { command: 'rm -rf build' },
      { capabilityId: 'shell.execute' },
      { checkpoint: { version: 99 } },
      { result: { outcome: 'success' } },
      { stopReason: 'success' },
      { contextDigest: 'a'.repeat(64) },
      { policyVersion: 99 },
    ]) {
      expect(() =>
        parseStartAgentRuntimeInput({
          runId: 'run-1',
          nodeId: 'node-1',
          localProjectId: 'project-1',
          ...forbidden,
        }),
      ).toThrow(/unexpected field/i)
      expect(() =>
        parseAdvanceAgentRuntimeInput({ ...command, ...forbidden }),
      ).toThrow(/unexpected field/i)
    }
  })

  it('binds Agent Runtime list and detail reads to one selected Run and local project', () => {
    expect(parseListAgentRuntimesInput({
      runId: 'run-1',
      localProjectId: 'project-1',
    })).toEqual({ runId: 'run-1', localProjectId: 'project-1' })
    expect(parseGetAgentRuntimeInput({
      runtimeId: 'agent-runtime-1',
      runId: 'run-1',
      localProjectId: 'project-1',
    })).toEqual({
      runtimeId: 'agent-runtime-1',
      runId: 'run-1',
      localProjectId: 'project-1',
    })

    for (const payload of [
      undefined,
      {},
      { runId: 'run-1' },
      { runId: 'run-1', localProjectId: 'project-1', source: 'raw' },
    ]) {
      expect(() => parseListAgentRuntimesInput(payload)).toThrow()
    }
    expect(() => parseGetAgentRuntimeInput({
      runtimeId: 'agent-runtime-1',
      runId: 'run-1',
      localProjectId: 'project-1',
      path: '/Users/example/repo',
    })).toThrow(/unexpected field/i)
  })

  it('binds Agent Coordination list and detail reads to one selected Run and local project', () => {
    expect(parseListCoordinationSessionsInput({
      runId: 'run-1',
      localProjectId: 'project-1',
    })).toEqual({ runId: 'run-1', localProjectId: 'project-1' })
    expect(parseGetCoordinationSessionInput({
      coordinationId: 'coordination-1',
      runId: 'run-1',
      localProjectId: 'project-1',
    })).toEqual({
      coordinationId: 'coordination-1',
      runId: 'run-1',
      localProjectId: 'project-1',
    })
    expect(() => parseListCoordinationSessionsInput({
      runId: 'run-1',
      localProjectId: 'project-1',
      scope: { sessionId: 'secret' },
    })).toThrow(/unexpected field/i)
    expect(() => parseGetCoordinationSessionInput({
      coordinationId: 'coordination-1',
      runId: 'run-1',
      localProjectId: 'project-1',
      summary: 'hidden reasoning',
    })).toThrow(/unexpected field/i)
  })

  it('keeps Coordination commands identifier-only, version-exact, and main-owned', () => {
    const start = {
      planId: 'bounded-repair-v1',
      runId: 'run-1',
      nodeId: 'run-1-build',
      localProjectId: 'project-1',
      expectedRunVersion: 3,
    }
    expect(parseStartCoordinationPlanInput(start)).toEqual(start)
    const command = {
      coordinationId: 'coordination-1',
      runId: 'run-1',
      localProjectId: 'project-1',
      expectedSessionVersion: 4,
    }
    expect(parseResumeCoordinationSessionInput(command)).toEqual(command)
    expect(parseStartCoordinationTaskInput({
      ...command,
      taskId: 'task-contract',
      expectedTaskVersion: 2,
    })).toEqual({
      ...command,
      taskId: 'task-contract',
      expectedTaskVersion: 2,
    })
    expect(parseCancelCoordinationSessionInput({
      ...command,
      confirmation: 'cancel-coordination',
    })).toEqual({
      ...command,
      confirmation: 'cancel-coordination',
    })

    for (const forbidden of [
      { graph: { nodes: [] } },
      { roleId: 'renderer-agent' },
      { capabilityIds: ['workspace.write_text'] },
      { scope: { sessionId: 'secret' } },
      { transition: { status: 'success' } },
      { summary: 'hidden reasoning' },
    ]) {
      expect(() => parseResumeCoordinationSessionInput({ ...command, ...forbidden }))
        .toThrow(/unexpected field/i)
      expect(() => parseStartCoordinationPlanInput({ ...start, ...forbidden }))
        .toThrow(/unexpected field/i)
    }
    expect(() => parseStartCoordinationPlanInput({ ...start, planId: 'renderer-plan' }))
      .toThrow(/planId/)
    for (const expectedSessionVersion of [0, -1, 1.5, 2_147_483_648, '4']) {
      expect(() => parseResumeCoordinationSessionInput({
        ...command,
        expectedSessionVersion,
      })).toThrow(/expectedSessionVersion/)
    }
    expect(() => parseCancelCoordinationSessionInput({
      ...command,
      confirmation: true,
    })).toThrow(/confirmation/)
  })

  it('keeps Agent Memory lifecycle reads bound to one exact Runtime or project selection', () => {
    expect(parseListAgentMemoryLifecycleInput({
      runtimeId: 'agent-runtime-1',
      runId: 'run-1',
      localProjectId: 'project-1',
    })).toEqual({
      runtimeId: 'agent-runtime-1',
      runId: 'run-1',
      localProjectId: 'project-1',
    })
    // Without runtimeId Main resolves the project-wide view from the Run and pairing (ADR 0024).
    expect(parseListAgentMemoryLifecycleInput({ runId: 'run-1', localProjectId: 'project-1' }))
      .toEqual({ runId: 'run-1', localProjectId: 'project-1' })
    expect(parseListAgentMemoryLifecycleInput({ localProjectId: 'project-1' }))
      .toEqual({ localProjectId: 'project-1' })

    for (const payload of [
      undefined,
      {},
      { runtimeId: 'agent-runtime-1', runId: 'run-1', localProjectId: '' },
      { runtimeId: 'agent-runtime-1', localProjectId: 'project-1' },
      { runtimeId: '', runId: 'run-1', localProjectId: 'project-1' },
      { runId: 'run-1', localProjectId: 'project-1', userId: 'spoofed-user' },
      { runtimeId: 'agent-runtime-1', runId: 'run-1', localProjectId: 'project-1', memoryId: 'memory-1' },
      { runtimeId: 'agent-runtime-1', runId: 'run-1', localProjectId: 'project-1', candidateId: 'candidate-1' },
      { runtimeId: 'agent-runtime-1', runId: 'run-1', localProjectId: 'project-1', sessionId: 'pairing-token' },
      { runtimeId: 'agent-runtime-1', runId: 'run-1', localProjectId: 'project-1', capability: {} },
      { runtimeId: 'agent-runtime-1', runId: 'run-1', localProjectId: 'project-1', statement: 'untrusted renderer text' },
    ]) {
      expect(() => parseListAgentMemoryLifecycleInput(payload)).toThrow()
    }
  })

  it('accepts only exact candidate identities for a human Memory promotion command', () => {
    const payload = {
      runtimeId: 'agent-runtime-1',
      runId: 'run-1',
      localProjectId: 'project-1',
      candidateId: 'memory-candidate-1',
      expectedContentDigest: 'a'.repeat(64),
      expectedProvenanceDigest: 'b'.repeat(64),
    }
    expect(parsePromoteAgentMemoryCandidateInput(payload)).toEqual(payload)

    for (const forbidden of [
      { memoryId: 'renderer-memory-1' },
      { decisionId: 'renderer-decision-1' },
      { actorId: 'spoofed-user' },
      { actorKind: 'policy' },
      { policyId: 'renderer-policy' },
      { policyVersion: 99 },
      { capability: {} },
      { authorityDigest: 'c'.repeat(64) },
      { statement: 'Renderer replacement text.' },
      { scope: { kind: 'local' } },
    ]) {
      expect(() => parsePromoteAgentMemoryCandidateInput({ ...payload, ...forbidden })).toThrow()
    }
    for (const malformed of [
      { ...payload, candidateId: '' },
      { ...payload, expectedContentDigest: 'A'.repeat(64) },
      { ...payload, expectedProvenanceDigest: 'b'.repeat(63) },
    ]) {
      expect(() => parsePromoteAgentMemoryCandidateInput(malformed)).toThrow()
    }
  })

  it('accepts only exact candidate identities for dismissing a Memory candidate', () => {
    const payload = {
      runId: 'run-1',
      localProjectId: 'project-1',
      candidateId: 'memory-candidate-1',
      expectedContentDigest: 'a'.repeat(64),
      expectedProvenanceDigest: 'b'.repeat(64),
    }
    expect(parseDismissAgentMemoryCandidateInput(payload)).toEqual(payload)
    expect(parseDismissAgentMemoryCandidateInput({ ...payload, runtimeId: 'agent-runtime-1' }))
      .toEqual({ ...payload, runtimeId: 'agent-runtime-1' })
    for (const forbidden of [
      { actorId: 'spoofed-user' },
      { dismissedAt: '2026-09-30T00:00:00.000Z' },
      { statement: 'Renderer replacement text.' },
      { scope: { kind: 'local' } },
    ]) {
      expect(() => parseDismissAgentMemoryCandidateInput({ ...payload, ...forbidden })).toThrow()
    }
    for (const malformed of [
      { ...payload, candidateId: '' },
      { ...payload, expectedContentDigest: 'A'.repeat(64) },
      { ...payload, expectedProvenanceDigest: 'b'.repeat(63) },
    ]) {
      expect(() => parseDismissAgentMemoryCandidateInput(malformed)).toThrow()
    }
  })

  it('accepts only exact current versions and replacement text for a human Memory revision', () => {
    const payload = {
      runtimeId: 'agent-runtime-1',
      runId: 'run-1',
      localProjectId: 'project-1',
      memoryId: 'agent-memory-1',
      expectedRevision: 2,
      expectedHeadVersion: 3,
      expectedContentDigest: 'a'.repeat(64),
      expectedProvenanceDigest: 'b'.repeat(64),
      statement: 'Use the newly reviewed bounded retry policy.',
    }
    expect(parseReviseAgentMemoryInput(payload)).toEqual(payload)

    for (const forbidden of [
      { decisionId: 'renderer-decision-1' },
      { actorId: 'spoofed-user' },
      { actorKind: 'policy' },
      { policyId: 'renderer-policy' },
      { policyVersion: 99 },
      { visibility: 'project_shared' },
      { sensitivity: 'internal' },
      { retentionClass: 'session' },
      { expiresAt: '2026-08-13T13:00:00.000Z' },
      { capability: {} },
      { authorityDigest: 'c'.repeat(64) },
      { scope: { kind: 'local' } },
    ]) {
      expect(() => parseReviseAgentMemoryInput({ ...payload, ...forbidden })).toThrow()
    }
    for (const malformed of [
      { ...payload, memoryId: '' },
      { ...payload, expectedRevision: 0 },
      { ...payload, expectedHeadVersion: 1.5 },
      { ...payload, expectedContentDigest: 'A'.repeat(64) },
      { ...payload, expectedProvenanceDigest: 'b'.repeat(63) },
      { ...payload, statement: '' },
      { ...payload, statement: ' padded ' },
      { ...payload, statement: 'x'.repeat(8_193) },
    ]) {
      expect(() => parseReviseAgentMemoryInput(malformed)).toThrow()
    }
  })

  it('accepts only exact current versions and digests for a human Memory deletion', () => {
    const payload = {
      runtimeId: 'agent-runtime-1',
      runId: 'run-1',
      localProjectId: 'project-1',
      memoryId: 'agent-memory-1',
      expectedRevision: 2,
      expectedHeadVersion: 3,
      expectedContentDigest: 'a'.repeat(64),
      expectedProvenanceDigest: 'b'.repeat(64),
    }
    expect(parseDeleteAgentMemoryInput(payload)).toEqual(payload)

    for (const forbidden of [
      { decisionId: 'renderer-decision-1' },
      { actorId: 'spoofed-user' },
      { actorKind: 'policy' },
      { policyId: 'renderer-policy' },
      { policyVersion: 99 },
      { capability: {} },
      { authorityDigest: 'c'.repeat(64) },
      { purgedAt: '2026-08-13T13:00:00.000Z' },
      { scope: { kind: 'local' } },
    ]) {
      expect(() => parseDeleteAgentMemoryInput({ ...payload, ...forbidden })).toThrow()
    }
    for (const malformed of [
      { ...payload, memoryId: '' },
      { ...payload, expectedRevision: 0 },
      { ...payload, expectedHeadVersion: 1.5 },
      { ...payload, expectedContentDigest: 'A'.repeat(64) },
      { ...payload, expectedProvenanceDigest: 'b'.repeat(63) },
    ]) {
      expect(() => parseDeleteAgentMemoryInput(malformed)).toThrow()
    }
  })

  it('keeps Gate override input command-only and rejects derived trust fields', () => {
    expect(
      parseSaveGateOverrideInput({
        runId: 'run-1',
        nodeId: 'node-gate',
        reason: 'Reviewed the canonical blocking evidence.',
      }),
    ).toEqual({
      runId: 'run-1',
      nodeId: 'node-gate',
      reason: 'Reviewed the canonical blocking evidence.',
    })

    for (const derivedField of [
      { projectId: 'spoofed-project' },
      { userId: 'spoofed-owner' },
      { role: 'owner' },
      { blockedReasonIds: [] },
      { policyVersion: 999 },
      { provisional: false },
    ]) {
      expect(() =>
        parseSaveGateOverrideInput({
          runId: 'run-1',
          nodeId: 'node-gate',
          reason: 'Reviewed the canonical blocking evidence.',
          ...derivedField,
        }),
      ).toThrow(/unexpected field/i)
    }
  })

  it('accepts a request-based create run payload', () => {
    expect(
      parseCreateRunInput({
        title: 'Fix webhook retry',
        request: 'Clarify retry boundaries and implement the fix.',
        projectId: 'p-payments',
        creatorId: 'u-wang',
        branchName: 'ai/webhook-retry',
      }),
    ).toEqual({
      title: 'Fix webhook retry',
      request: 'Clarify retry boundaries and implement the fix.',
      projectId: 'p-payments',
      creatorId: 'u-wang',
      branchName: 'ai/webhook-retry',
    })
  })

  it('accepts only exact bounded stage cancellation identifiers', () => {
    expect(parseCancelWorkflowAgentNodeInput({ runId: 'run', nodeId: 'node' })).toEqual({ runId: 'run', nodeId: 'node' })
    for (const payload of [null, {}, { runId: 'run' }, { runId: ' run', nodeId: 'node' },
      { runId: '', nodeId: 'node' }, { runId: 'run', nodeId: 'x'.repeat(1024) },
      { runId: 'run', nodeId: 'node', providerId: 'untrusted' }]) {
      expect(() => parseCancelWorkflowAgentNodeInput(payload)).toThrow()
    }
  })

  it('accepts a workflow agent node completion payload', () => {
    expect(
      parseCompleteWorkflowAgentNodeInput({
        runId: 'run-1',
        nodeId: 'run-1-clarify',
        userId: 'u-ling',
        userName: 'Ling',
        providerId: 'doubao-review',
        executor: 'direct-provider',
      }),
    ).toEqual({
      runId: 'run-1',
      nodeId: 'run-1-clarify',
      userId: 'u-ling',
      userName: 'Ling',
      providerId: 'doubao-review',
      executor: 'direct-provider',
    })
  })

  it('rejects workflow agent node completion payloads with renderer-supplied artifacts', () => {
    expect(() =>
      parseCompleteWorkflowAgentNodeInput({
        runId: 'run-1',
        nodeId: 'run-1-clarify',
        userId: 'u-ling',
        userName: 'Ling',
        artifact: {
          id: 'artifact-forged',
          content: 'forged',
        },
      }),
    ).toThrow(/artifact/)
  })

  it('accepts only exact saved input identities for a design revision, never renderer content', () => {
    const identity = { artifactId: 'design', updatedAt: '2026-10-10T00:00:00.000Z', contentDigest: 'a'.repeat(64) }
    const designRevision = { expectedRunVersion: 4, previous: identity, proposals: [{ ...identity, artifactId: 'conversation-proposal-one' }] }
    const payload = { runId: 'run', nodeId: 'design-gate', userId: 'u', userName: 'User', designRevision }
    expect(parseCompleteWorkflowAgentNodeInput(payload)).toEqual(payload)
    for (const bad of [null, {}, { ...designRevision, proposals: [] }, { ...designRevision, expectedRunVersion: -1 },
      { ...designRevision, proposals: [identity, identity] }, { ...designRevision, previous: { ...identity, content: 'forged' } },
      { ...designRevision, previous: { ...identity, contentDigest: 'bad' } },
      { ...designRevision, proposals: [{ ...identity, content: 'forged' }] }, { ...designRevision, run: {} }]) {
      expect(() => parseCompleteWorkflowAgentNodeInput({ ...payload, designRevision: bad })).toThrow()
    }
  })

  it('accepts a bounded design change list with 0-20 proposals', () => {
    const identity = { artifactId: 'design', updatedAt: '2026-10-10T00:00:00.000Z', contentDigest: 'a'.repeat(64) }
    const proposal = (index: number) => ({ ...identity, artifactId: `conversation-proposal-${index}` })
    const designRevision = { expectedRunVersion: 4, previous: identity, proposals: [], changeRequest: '1. 来自意见 2：补充失败重试。' }
    const payload = { runId: 'run', nodeId: 'design-gate', userId: 'u', userName: 'User', designRevision }
    expect(parseCompleteWorkflowAgentNodeInput(payload)).toEqual(payload)
    const twenty = { ...designRevision, proposals: Array.from({ length: 20 }, (_item, index) => proposal(index)) }
    expect(parseCompleteWorkflowAgentNodeInput({ ...payload, designRevision: twenty }).designRevision?.proposals).toHaveLength(20)
    const limit = { ...designRevision, changeRequest: ` ${'改'.repeat(4000)} ` }
    expect(parseCompleteWorkflowAgentNodeInput({ ...payload, designRevision: limit }).designRevision?.changeRequest).toBe(limit.changeRequest)
    for (const changeRequest of ['', '   ', '改'.repeat(4001), 'a\u0000b', 12]) {
      expect(() => parseCompleteWorkflowAgentNodeInput({ ...payload, designRevision: { ...designRevision, changeRequest } }))
        .toThrow('Invalid design revision')
    }
    expect(() => parseCompleteWorkflowAgentNodeInput({ ...payload,
      designRevision: { ...designRevision, proposals: Array.from({ length: 21 }, (_item, index) => proposal(index)) } }))
      .toThrow('Invalid design proposal selection')
    const { changeRequest: _omitted, ...proposalsOnly } = designRevision
    expect(() => parseCompleteWorkflowAgentNodeInput({ ...payload, designRevision: proposalsOnly }))
      .toThrow('Invalid design proposal selection')
  })

  it('rejects create run payloads without a raw request', () => {
    expect(() =>
      parseCreateRunInput({
        title: 'Fix webhook retry',
        projectId: 'p-payments',
        creatorId: 'u-wang',
        branchName: 'ai/webhook-retry',
      }),
    ).toThrow(/request/)
  })

  it.each(['run', 'artifact', 'event', 'evidence'])(
    'rejects renderer-supplied %s data in run project tests payloads',
    (field) => {
      expect(() =>
        parseRunProjectTestsInput({
          projectId: 'project-1',
          runId: 'run-1',
          nodeId: 'node-test',
          [field]: { id: 'forged' },
        }),
      ).toThrow(new RegExp(field))
    },
  )

  it('exposes dedicated delivery channels without generic persistence channels', () => {
    expect(ipcChannels).not.toHaveProperty('saveRun')
    expect(ipcChannels).not.toHaveProperty('saveArtifact')
    expect(ipcChannels).not.toHaveProperty('saveEvent')
    expect(ipcChannels).toMatchObject({
      createPrDraft: 'devflow:pr-draft:create',
      prepareGitHubDelivery: 'devflow:github-delivery:prepare',
      reviseGitHubDelivery: 'devflow:github-delivery:revise',
      retryGitHubDelivery: 'devflow:github-delivery:retry',
      resumeGitHubDelivery: 'devflow:github-delivery:resume',
      stopGitHubDelivery: 'devflow:github-delivery:stop',
      createAcceptanceBundle: 'devflow:acceptance-bundle:create',
    })
  })

  it('keeps GitHub Delivery recovery bound to an exact local Intent version', () => {
    const input = {
      intentId: 'github-delivery-intent-1',
      expectedUpdatedAt: '2026-08-11T12:34:56.000Z',
    }

    expect(parseResumeGitHubDeliveryInput(input)).toEqual(input)
    expect(() =>
      parseResumeGitHubDeliveryInput({
        ...input,
        token: 'renderer-must-never-send-a-token',
      }),
    ).toThrow(/unexpected field/i)
    expect(() =>
      parseResumeGitHubDeliveryInput({
        ...input,
        expectedUpdatedAt: 'yesterday',
      }),
    ).toThrow(/expectedUpdatedAt/i)
  })

  it('accepts only an exact local Intent CAS for a credential revocation proof', () => {
    const input = {
      intentId: 'github-delivery-intent-1',
      expectedUpdatedAt: '2026-08-11T12:34:56.000Z',
    }

    expect(parseVerifyGitHubDeliveryRevocationInput(input)).toEqual(input)
    expect(ipcChannels.verifyGitHubDeliveryRevocation).toBe(
      'devflow:github-delivery:revocation:verify',
    )
    for (const derived of [
      { requestId: 'renderer-request' },
      { repository: 'example/project' },
      { expectedStateVersion: 8 },
      { token: 'renderer-token' },
      { path: '/private/worktree' },
    ]) {
      expect(() =>
        parseVerifyGitHubDeliveryRevocationInput({ ...input, ...derived }),
      ).toThrow(/unexpected field/i)
    }
  })

  it.each([
    ['revision', parseReviseGitHubDeliveryInput],
    ['retry', parseRetryGitHubDeliveryInput],
  ])('accepts only an exact local Intent CAS for GitHub Delivery %s', (_label, parser) => {
    const input = {
      intentId: 'github-delivery-intent-1',
      expectedUpdatedAt: '2026-08-11T12:34:56.000Z',
    }
    expect(parser(input)).toEqual(input)
    for (const derived of [
      { runId: 'renderer-run' },
      { nodeId: 'renderer-node' },
      { deliveryAttempt: 999 },
      { deliverySeriesKey: 'renderer-series' },
      { path: '/private/worktree' },
      { token: 'renderer-token' },
    ]) {
      expect(() => parser({ ...input, ...derived })).toThrow(/unexpected field/i)
    }
  })

  it('accepts only an exact local Intent CAS for GitHub Delivery Stop', () => {
    const input = {
      intentId: 'github-delivery-intent-1',
      expectedUpdatedAt: '2026-08-11T12:34:56.000Z',
    }

    expect(parseStopGitHubDeliveryInput(input)).toEqual(input)
    expect(() => parseStopGitHubDeliveryInput({
      ...input,
      token: 'renderer-must-never-send-a-token',
    })).toThrow(/unexpected field/i)
    expect(() => parseStopGitHubDeliveryInput({
      ...input,
      expectedUpdatedAt: 'yesterday',
    })).toThrow(/expectedUpdatedAt/i)
    expect(() => parseStopGitHubDeliveryInput({
      ...input,
      expectedUpdatedAt: ` ${input.expectedUpdatedAt}`,
    })).toThrow(/expectedUpdatedAt/i)
    expect(() => parseStopGitHubDeliveryInput({
      ...input,
      intentId: '/Users/alice/private-intent',
    })).toThrow(/intentId/i)
  })

  it.each([
    ['PR draft', parseCreatePrDraftInput],
    ['GitHub delivery preparation', parsePrepareGitHubDeliveryInput],
    ['acceptance bundle', parseCreateAcceptanceBundleInput],
  ])('accepts a minimal %s command payload', (_label, parser) => {
    expect(
      parser({
        runId: 'run-1',
        nodeId: 'node-delivery',
      }),
    ).toEqual({ runId: 'run-1', nodeId: 'node-delivery' })
  })

  it.each([
    ['PR draft', parseCreatePrDraftInput],
    ['GitHub delivery preparation', parsePrepareGitHubDeliveryInput],
    ['acceptance bundle', parseCreateAcceptanceBundleInput],
  ])('fails closed for renderer-supplied delivery data in %s commands', (_label, parser) => {
    for (const field of ['run', 'artifact', 'event', 'evidence', 'projectId']) {
      expect(() =>
        parser({
          runId: 'run-1',
          nodeId: 'node-delivery',
          [field]: { id: 'forged' },
        }),
      ).toThrow(new RegExp(field))
    }
  })

  it('accepts valid settings and MCP payloads', () => {
    expect(parseSettingsInput({ themePreference: 'dark' })).toEqual({ themePreference: 'dark' })
    expect(parseMcpServersInput([mcpServer])).toEqual([mcpServer])
  })

  it('accepts only an exact provider identity and the displayed confirmation version for removal', () => {
    expect(parseAgentProviderRemovalInput({ providerId: 'provider-one' })).toEqual({ providerId: 'provider-one' })
    expect(parseAgentProviderRemovalInput({ providerId: 'provider-one', expectedUpdatedAt: '2026-09-10T12:00:00Z' }, true)).toEqual({ providerId: 'provider-one', expectedUpdatedAt: '2026-09-10T12:00:00Z' })
    expect(() => parseAgentProviderRemovalInput({ providerId: 'provider-one' }, true)).toThrow()
    expect(() => parseAgentProviderRemovalInput({ providerId: ' provider-one ' })).toThrow()
    expect(() => parseAgentProviderRemovalInput({ providerId: 'provider-one', apiKey: 'forged' })).toThrow()
    expect(parseSettingsInput({ selectedAgentProviderId: '' })).toEqual({ selectedAgentProviderId: '' })
    expect(() => parseSettingsInput({ selectedAgentProviderId: ' invalid ' })).toThrow()
    // Gate Review execution mode (knowledge-context K2).
    expect(parseSettingsInput({ knowledgeReviewExecutor: 'local-agent' })).toEqual({ knowledgeReviewExecutor: 'local-agent' })
    expect(parseSettingsInput({ knowledgeReviewExecutor: 'direct-provider' })).toEqual({ knowledgeReviewExecutor: 'direct-provider' })
    expect(() => parseSettingsInput({ knowledgeReviewExecutor: 'codex' })).toThrow(/knowledgeReviewExecutor/)
  })

  it('validates thinking updates through IPC independently of provider removal', () => {
    const input = { providerId: 'provider-one', expectedUpdatedAt: '2026-09-19T00:00:00.000Z', thinking: { mode: 'disabled' } }
    expect(parseProviderThinkingInput(input)).toEqual(input)
    for (const invalid of [
      { ...input, thinking: undefined },
      { ...input, thinking: { mode: 'enabled', effort: 'medium' } },
      { ...input, providerId: ' provider-one ' },
      { ...input, expectedUpdatedAt: '' },
      { ...input, apiKey: 'forged' },
    ]) expect(() => parseProviderThinkingInput(invalid)).toThrow()
    expect(() => parseAgentProviderRemovalInput(input, true)).toThrow()
  })

  it('rejects invalid settings and MCP payloads', () => {
    expect(() => parseSettingsInput({ themePreference: 'neon' })).toThrow(/themePreference/)
    expect(() => parseMcpServersInput([{ id: 'mcp-bad', name: 'Bad' }])).toThrow(/MCP/)
  })

  it('accepts remote snapshot payloads without exposing renderer-controlled upload channels', () => {
    expect(parseRemoteSnapshotInput({ organizationId: 'org-1' })).toEqual({
      organizationId: 'org-1',
    })
    expect(parseRemoteSnapshotInput(undefined)).toEqual({})
    expect(ipcChannels).not.toHaveProperty('uploadRunSummary')
    expect(ipcChannels).not.toHaveProperty('uploadTestEvidenceSummary')
    expect(ipcChannels).not.toHaveProperty('uploadCodingAgentSummary')
  })

  it('accepts an identifier-only remote sync retry command', () => {
    expect(parseRetryRemoteSyncOperationInput({ operationId: ' operation-1 ' })).toEqual({
      operationId: 'operation-1',
    })
  })

  it('accepts an identifier-only repository knowledge load command', () => {
    expect(parseLoadRepositoryKnowledgeInput({ projectId: ' project-1 ' })).toEqual({
      projectId: 'project-1',
    })
  })

  it.each(['path', 'root', 'cwd', 'project', 'markdown'])(
    'rejects renderer-supplied %s in repository knowledge load commands',
    (field) => {
      expect(() =>
        parseLoadRepositoryKnowledgeInput({
          projectId: 'project-1',
          [field]: field === 'project' ? { path: '/private/repo' } : 'private content',
        }),
      ).toThrow(new RegExp(field))
    },
  )

  it('accepts an identifier-only repository knowledge refresh command', () => {
    expect(parseRefreshRepositoryKnowledgeInput({ projectId: ' project-1 ' })).toEqual({
      projectId: 'project-1',
    })
  })

  it.each(['path', 'root', 'cwd', 'project', 'markdown'])(
    'rejects renderer-supplied %s in repository knowledge refresh commands',
    (field) => {
      expect(() =>
        parseRefreshRepositoryKnowledgeInput({
          projectId: 'project-1',
          [field]: field === 'project' ? { path: '/private/repo' } : 'private content',
        }),
      ).toThrow(new RegExp(field))
    },
  )

  it.each([
    ['load', parseLoadRepositoryKnowledgeInput],
    ['refresh', parseRefreshRepositoryKnowledgeInput],
  ])('rejects an empty projectId in repository knowledge %s commands', (_label, parser) => {
    expect(() => parser({ projectId: ' ' })).toThrow(/projectId/)
  })

  it('exposes identifier-only repository knowledge channels without raw repository writers', () => {
    expect(ipcChannels).toMatchObject({
      loadRepositoryKnowledge: 'devflow:repository-knowledge:load',
      refreshRepositoryKnowledge: 'devflow:repository-knowledge:refresh',
    })
    expect(ipcChannels).not.toHaveProperty('indexRepositoryPath')
    expect(ipcChannels).not.toHaveProperty('uploadRepositoryKnowledge')
    expect(ipcChannels).not.toHaveProperty('writeRepositoryKnowledge')
  })

  it.each(['payload', 'scope', 'body', 'token'])(
    'rejects renderer-supplied %s data in remote sync retry commands',
    (field) => {
      expect(() =>
        parseRetryRemoteSyncOperationInput({
          operationId: 'operation-1',
          [field]: { forged: true },
        }),
      ).toThrow(new RegExp(field))
    },
  )

  it('exposes only an operator retry channel for renderer-initiated remote sync writes', () => {
    expect(ipcChannels).toMatchObject({
      retryRemoteSyncOperation: 'devflow:remote-sync:operation:retry',
    })
    expect(ipcChannels).not.toHaveProperty('enqueueRemoteSyncOperation')
    expect(ipcChannels).not.toHaveProperty('uploadRunSummary')
  })

  it('defines a dedicated main-to-renderer local state update channel', () => {
    expect(ipcChannels.localStateUpdated).toBe('devflow:local-state:updated')
  })

  it('accepts provider credential and knowledge review payloads', () => {
    expect(
      parseAgentProviderCredentialInput({
        providerId: 'doubao-review',
        apiKey: 'sk-test-secret',
        model: 'ark-code-latest',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
      }),
    ).toEqual({
      name: 'doubao-review',
      providerId: 'doubao-review',
      apiKey: 'sk-test-secret',
      model: 'ark-code-latest',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    })

    expect(
      parseAgentProviderCredentialInput({
        name: 'OpenAI production',
        apiKey: 'sk-test-secret',
        model: 'gpt-4.1-mini',
      }),
    ).toEqual({
      name: 'OpenAI production',
      apiKey: 'sk-test-secret',
      model: 'gpt-4.1-mini',
    })

    expect(
      parseRunKnowledgeReviewInput({
        runId: 'run-1',
        nodeId: 'node-test',
        projectId: 'project-1',
        requestedBy: 'u-ling',
        runtime: 'electron',
      }),
    ).toEqual({
      runId: 'run-1',
      nodeId: 'node-test',
      projectId: 'project-1',
      requestedBy: 'u-ling',
      runtime: 'electron',
    })

    expect(
      parseRunKnowledgeReviewInput({
        runId: 'run-1',
        nodeId: 'node-test',
        projectId: 'project-1',
        requestedBy: 'u-ling',
        runtime: 'electron',
        providerId: 'team-openai',
        runtimeBudgetApprovalId: ' approval-knowledge-1 ',
        previousReviewId: ' prior-review-1 ',
      }),
    ).toEqual({
      runId: 'run-1',
      nodeId: 'node-test',
      projectId: 'project-1',
      requestedBy: 'u-ling',
      runtime: 'electron',
      providerId: 'team-openai',
      runtimeBudgetApprovalId: 'approval-knowledge-1',
      previousReviewId: 'prior-review-1',
    })

    // Read-only OpenCode review (knowledge-context K2); the default stays a direct model call.
    const review = { runId: 'run-1', nodeId: 'node-test', projectId: 'project-1', requestedBy: 'u-ling', runtime: 'electron' }
    expect(parseRunKnowledgeReviewInput({ ...review, executor: 'local-agent' })).toEqual({ ...review, executor: 'local-agent' })
    expect(parseRunKnowledgeReviewInput({ ...review, executor: 'native-agent' })).toEqual({ ...review, executor: 'native-agent' })
    expect(parseRunKnowledgeReviewInput({ ...review, executor: 'direct-provider' })).toEqual(review)
    expect(() => parseRunKnowledgeReviewInput({ ...review, executor: 'shell-agent' })).toThrow(/executor/)
  })

  it('requires a local project when pairing the desktop with a team project', () => {
    expect(parsePairDesktopInput({
      code: 'pair-id.copy-once-secret',
      localProjectId: 'local-project-1',
    })).toEqual({
      code: 'pair-id.copy-once-secret',
      localProjectId: 'local-project-1',
    })
    expect(() => parsePairDesktopInput({ code: ' ' })).toThrow(/code/)
    expect(() =>
      parsePairDesktopInput({ code: 'pair-id.copy-once-secret' }),
    ).toThrow(/localProjectId/)
  })

  it('keeps Work Request list and materialization commands identifier-only', () => {
    expect(
      parseListWorkRequestsInput({ localProjectId: 'local-project-1' }),
    ).toEqual({ localProjectId: 'local-project-1' })
    expect(
      parseMaterializeWorkRequestInput({
        localProjectId: 'local-project-1',
        workRequestId: 'work-request-1',
        expectedVersion: 2,
      }),
    ).toEqual({
      localProjectId: 'local-project-1',
      workRequestId: 'work-request-1',
      expectedVersion: 2,
    })

    expect(() =>
      parseListWorkRequestsInput({
        localProjectId: 'local-project-1',
        projectId: 'renderer-team-project',
      }),
    ).toThrow(/unexpected field/i)
  })

  it.each([
    ['runId', 'renderer-run'],
    ['projectId', 'renderer-team-project'],
    ['teamProjectId', 'renderer-team-project'],
    ['organizationId', 'renderer-organization'],
    ['title', 'Renderer title'],
    ['request', 'Renderer request'],
    ['creatorId', 'renderer-user'],
    ['branchName', 'renderer/branch'],
    ['idempotencyKey', 'renderer-idempotency'],
    ['pairing', { tokenId: 'renderer-token-record' }],
    ['token', 'renderer-bearer-secret'],
    ['authToken', 'renderer-bearer-secret'],
  ])('rejects renderer-supplied Work Request authority field %s', (field, value) => {
    expect(() =>
      parseMaterializeWorkRequestInput({
        localProjectId: 'local-project-1',
        workRequestId: 'work-request-1',
        expectedVersion: 2,
        [field]: value,
      }),
    ).toThrow(/unexpected field/i)
  })

  it('requires exact Work Request identifiers and a positive int4 version', () => {
    for (const input of [
      { localProjectId: ' local-project-1 ' },
      { localProjectId: '' },
      { localProjectId: '   ' },
      { localProjectId: 'x'.repeat(201) },
    ]) {
      expect(() => parseListWorkRequestsInput(input)).toThrow(/localProjectId/)
    }

    for (const expectedVersion of [0, -1, 1.5, 2_147_483_648, Number.NaN, Infinity, '1']) {
      expect(() =>
        parseMaterializeWorkRequestInput({
          localProjectId: 'local-project-1',
          workRequestId: 'work-request-1',
          expectedVersion,
        }),
      ).toThrow(/expectedVersion/)
    }

    expect(() =>
      parseMaterializeWorkRequestInput({
        localProjectId: 'local-project-1',
        workRequestId: 'x'.repeat(201),
        expectedVersion: 1,
      }),
    ).toThrow(/workRequestId/)
    expect(() =>
      parseMaterializeWorkRequestInput({
        localProjectId: 'local-project-1',
        workRequestId: ' work-request-1 ',
        expectedVersion: 1,
      }),
    ).toThrow(/workRequestId/)
  })

  it('exposes only narrow Work Request list and materialize channels', () => {
    expect(ipcChannels).toMatchObject({
      listWorkRequests: 'devflow:work-requests:list',
      materializeWorkRequest: 'devflow:work-requests:materialize',
    })
    expect(ipcChannels).not.toHaveProperty('claimWorkRequest')
    expect(ipcChannels).not.toHaveProperty('createWorkRequest')
  })

  it('rejects empty provider credentials and malformed knowledge review payloads', () => {
    expect(() =>
      parseAgentProviderCredentialInput({
        name: ' ',
        apiKey: 'sk-test-secret',
        model: 'gpt-4.1-mini',
      }),
    ).toThrow('Provider name is required.')

    expect(() =>
      parseAgentProviderCredentialInput({
        providerId: 'openai-default',
        apiKey: ' ',
        model: 'gpt-4.1-mini',
      }),
    ).toThrow(/apiKey/)

    expect(() =>
      parseRunKnowledgeReviewInput({
        runId: 'run-1',
        nodeId: 'node-test',
      }),
    ).toThrow(/projectId/)
  })

  it('accepts only identifier-bound coding agent payloads and rejects renderer provider or prompt authority', () => {
    const identifiers = { runId: 'run-1', nodeId: 'node-build', projectId: 'project-1', requestedBy: 'user-1', userInstruction: 'Retry.' }
    expect(parseRunCodingAgentInput({ ...identifiers, additionalAttemptAfterCount: 3 }).additionalAttemptAfterCount).toBe(3)
    for (const value of [true, '3', 0, -1, 3.5, Infinity]) {
      expect(() => parseRunCodingAgentInput({ ...identifiers, additionalAttemptAfterCount: value })).toThrow('Invalid additional OpenCode attempt count')
    }
    expect(() => parseRenewCodingPermissionInput({ requestId: 'expired', codingRunId: 'run-1', decidedBy: 'user-1', decision: 'approved' })).toThrow()
    expect(parseRenewCodingPermissionInput({ requestId: 'expired', codingRunId: 'run-1', decidedBy: 'user-1' })).toEqual({ requestId: 'expired', codingRunId: 'run-1', decidedBy: 'user-1' })
    expect(
      parseRunCodingAgentInput({
        runId: 'run-1',
        nodeId: 'node-build',
        projectId: 'project-1',
        requestedBy: 'user-1',
        userInstruction: 'Keep changes minimal.',
      }),
    ).toEqual({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      userInstruction: 'Keep changes minimal.',
    })

    expect(
      parseRunCodingAgentInput({
        runId: 'run-1',
        nodeId: 'node-build',
        projectId: 'project-1',
        requestedBy: 'user-1',
        userInstruction: 'Use the approved runtime budget.',
        runtimeBudgetApprovalId: ' runtime-budget-approval-1 ',
      }),
    ).toEqual({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      userInstruction: 'Use the approved runtime budget.',
      runtimeBudgetApprovalId: 'runtime-budget-approval-1',
    })

    expect(() =>
      parseRunCodingAgentInput({
        runId: 'run-1',
        nodeId: 'node-build',
        projectId: 'project-1',
        requestedBy: 'user-1',
        userInstruction: 'Do it.',
        prompt: 'renderer must not send prebuilt prompts',
      }),
    ).toThrow(/prompt/)

    expect(() =>
      parseRunCodingAgentInput({
        runId: 'run-1',
        nodeId: 'node-build',
        projectId: 'project-1',
        requestedBy: 'user-1',
        providerId: 'renderer-selected-provider',
        userInstruction: 'Do it.',
      }),
    ).toThrow(/providerId/)
  })

  it('accepts only an exact Coding Change Set preview lookup', () => {
    expect(parseGetCodingChangeSetPreviewInput({
      changeSetId: 'change-set-1',
      codingRunId: 'coding-run-1',
    })).toEqual({
      changeSetId: 'change-set-1',
      codingRunId: 'coding-run-1',
    })
    expect(() => parseGetCodingChangeSetPreviewInput({
      changeSetId: 'change-set-1',
      codingRunId: 'coding-run-1',
      providerId: 'renderer-selected-provider',
    })).toThrow(/providerId/)
  })

  it('keeps Native Provider and confirmed OpenCode configuration payloads distinct', () => {
    const native = { projectId: 'project-1', executor: 'native-model', providerId: 'saved-deepseek' }
    for (const nativeMode of ['auto', 'fast', 'agent']) {
      expect(parseSaveCodingRuntimeConfigurationInput({ ...native, nativeMode })).toEqual({ ...native, nativeMode })
    }
    for (const nativeMode of ['turbo', 2, null, false]) {
      expect(() => parseSaveCodingRuntimeConfigurationInput({ ...native, nativeMode })).toThrow()
    }
    expect(() => parseSaveCodingRuntimeConfigurationInput({ ...native, nativeMode: 'fast', nativeVersion: 3 })).toThrow()
    expect(() => parseSaveCodingRuntimeConfigurationInput({ ...native, executor: 'opencode-http', nativeMode: 'fast', binaryPath: '/bin/opencode', modelId: 'm', detectedVersion: '1.0' })).toThrow()
    expect(parseSaveCodingRuntimeConfigurationInput({
      projectId: 'project-1',
      executor: 'native-model',
      providerId: 'saved-deepseek',
    })).toEqual({
      projectId: 'project-1',
      executor: 'native-model',
      providerId: 'saved-deepseek',
    })
    expect(parseSaveCodingRuntimeConfigurationInput({
      projectId: 'project-1',
      executor: 'opencode-http',
      providerId: 'openai',
      modelId: 'gpt-4.1-mini',
      binaryPath: '/opt/devflow/bin/opencode',
      detectedVersion: '1.2.3',
    })).toEqual({
      projectId: 'project-1',
      executor: 'opencode-http',
      providerId: 'openai',
      modelId: 'gpt-4.1-mini',
      binaryPath: '/opt/devflow/bin/opencode',
      detectedVersion: '1.2.3',
    })
    expect(() => parseSaveCodingRuntimeConfigurationInput({
      projectId: 'project-1',
      executor: 'native-model',
      providerId: 'saved-deepseek',
      binaryPath: '/tmp/forged-opencode',
    })).toThrow(/binaryPath/)
    expect(() => parseSaveCodingRuntimeConfigurationInput({
      projectId: 'project-1',
      executor: 'opencode-http',
      providerId: 'openai',
    })).toThrow(/binaryPath/)
  })

  it('accepts coding permission replies, cancellations, and managed worktree actions', () => {
    expect(
      parseReplyCodingPermissionInput({
        requestId: 'permission-1',
        codingRunId: 'coding-run-1',
        decidedBy: 'user-1',
        decision: 'approved',
        comment: 'Allow once.',
      }),
    ).toEqual({
      requestId: 'permission-1',
      codingRunId: 'coding-run-1',
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Allow once.',
    })

    expect(parseCancelCodingAgentRunInput({ codingRunId: 'coding-run-1' })).toEqual({
      codingRunId: 'coding-run-1',
    })

    expect(parseOpenManagedWorktreeInput({ workspaceId: 'workspace-1' })).toEqual({
      workspaceId: 'workspace-1',
    })

    expect(parseDeleteRunInput({ runId: ' run-1 ', deleteRemote: true })).toEqual({
      runId: 'run-1',
      deleteRemote: true,
    })
    expect(() => parseDeleteRunInput({ runId: ' ' })).toThrow(/runId/)
    expect(() => parseDeleteRunInput({ runId: 'run-1', deleteRemote: 'yes' })).toThrow(/deleteRemote/)
  })
})
describe('coding question IPC', () => {
  const payload = { codingRunId: 'run', requestId: 'que-1', revision: 'a'.repeat(64), reply: { kind: 'answer', answers: [['Blue'], ['Web', 'App']] } }
  it('accepts bounded business answers and no renderer-supplied authority', () => {
    expect(parseReplyCodingQuestionInput(payload)).toEqual(payload)
    for (const extra of [{ answeredBy: 'owner' }, { projectId: 'another' }, { sessionId: 'another' }, { permission: 'always' }, { directory: '/another' }]) {
      expect(() => parseReplyCodingQuestionInput({ ...payload, ...extra })).toThrow()
    }
  })
  it('rejects malformed or oversized payloads before reaching the runtime', () => {
    for (const reply of [{ kind: 'approve' }, { kind: 'answer', answers: [['x'.repeat(4001)]] }, { kind: 'answer', answers: [['Blue']], scope: 'session' }, { kind: 'dismiss', answers: [] }]) {
      expect(() => parseReplyCodingQuestionInput({ ...payload, reply })).toThrow()
    }
    expect(() => parseReplyCodingQuestionInput({ ...payload, revision: 'wrong' })).toThrow()
  })
})

describe('project memory IPC boundaries', () => {
  it('accepts only the project memory switch, endpoint, Provider and optional key', () => {
    const input = { projectId: 'project-1', enabled: true, endpoint: ' http://127.0.0.1:8890 ', providerId: 'deepseek' }
    expect(parseConfigureProjectMemoryInput(input)).toEqual({ ...input, endpoint: 'http://127.0.0.1:8890' })
    expect(parseConfigureProjectMemoryInput({ ...input, apiKey: '' })).toEqual({ ...input, endpoint: 'http://127.0.0.1:8890', apiKey: '' })
    expect(parseProjectMemoryProjectInput({ projectId: 'project-1' })).toEqual({ projectId: 'project-1' })
    for (const extra of [{ enabled: 'yes' }, { endpoint: '' }, { providerId: ' padded ' }, { apiKey: 'line\nbreak' }, { apiKey: 1 },
      { ownerUserId: 'user-1' }, { bankId: 'df-memory-x' }]) {
      expect(() => parseConfigureProjectMemoryInput({ ...input, ...extra })).toThrow()
    }
    expect(() => parseProjectMemoryProjectInput({ projectId: 'project-1', bankId: 'df-memory-x' })).toThrow()
  })
  it('refreshes only a known knowledge page of the named project', () => {
    expect(parseRefreshProjectKnowledgePageInput({ projectId: 'project-1', pageId: 'decisions' })).toEqual({ projectId: 'project-1', pageId: 'decisions' })
    for (const extra of [{ pageId: 'devflow-decisions' }, { pageId: undefined }, { bankId: 'df-memory-x' }, { projectId: '' }]) {
      expect(() => parseRefreshProjectKnowledgePageInput({ projectId: 'project-1', pageId: 'decisions', ...extra })).toThrow()
    }
  })
  it('bounds memory page requests and requires explicit confirmation to clear', () => {
    expect(parseListProjectMemoriesInput({ projectId: 'project-1', kind: 'observation', query: ' 撤销 ', offset: 50 }))
      .toEqual({ projectId: 'project-1', kind: 'observation', query: '撤销', offset: 50 })
    expect(parseListProjectMemoriesInput({ projectId: 'project-1', kind: 'world', query: '  ' })).toEqual({ projectId: 'project-1', kind: 'world' })
    for (const extra of [{ kind: 'candidate' }, { offset: -1 }, { offset: 1.5 }, { query: 'x'.repeat(201) }, { bankId: 'df-memory-x' }]) {
      expect(() => parseListProjectMemoriesInput({ projectId: 'project-1', kind: 'observation', ...extra })).toThrow()
    }
    const target = { projectId: 'project-1', memoryId: 'o1', expectedRevision: 'e'.repeat(64) }
    for(const action of ['confirm','quarantine'])expect(parseReviewProjectMemoryInput({...target,action})).toEqual({...target,action})
    for(const extra of [{action:'promote'}, {expectedRevision:undefined}, {expiresAt:'never'}, {memoryId:'../bad'}])
      expect(()=>parseReviewProjectMemoryInput({...target,action:'confirm',...extra})).toThrow()
    expect(()=>parseForgetProjectMemoryInput({ projectId:'project-1',memoryId:'o1' })).toThrow()
    expect(parseUpdateProjectMemoryInput({ ...target, text: ' 撤销窗口 10 秒。 ' }))
      .toEqual({ ...target, text: '撤销窗口 10 秒。' })
    for (const extra of [{ text: '   ' }, { text: '记'.repeat(1_400) }, { memoryId: '../o1' }, { memoryId: 'pm-o1 x' }]) {
      expect(() => parseUpdateProjectMemoryInput({ ...target, text: 'x', ...extra })).toThrow()
    }
    expect(parseForgetProjectMemoryInput(target)).toEqual(target)
    expect(() => parseForgetProjectMemoryInput({ ...target, reason: 'x' })).toThrow()
    expect(parseForgetProjectMemorySourceInput({ projectId: 'project-1', documentId: 'doc-1' })).toEqual({ projectId: 'project-1', documentId: 'doc-1' })
    const clear = { projectId: 'project-1', bankId: 'df-memory-' + '1'.repeat(32), confirm: 'clear' }
    expect(parseClearProjectMemoryInput(clear)).toEqual(clear)
    expect(() => parseClearProjectMemoryInput({ projectId: 'project-1', confirm: 'clear' })).toThrow()
    for (const confirm of [undefined, true, 'yes']) expect(() => parseClearProjectMemoryInput({ ...clear, confirm })).toThrow()
  })
})

it('only accepts a project identity for the read-only test preview', () => {
  expect(parseTestEnvironmentInput({ projectId: 'local-1' })).toEqual({ projectId: 'local-1' })
  for (const fields of [{ cwd:'/tmp' },{ profileFile:'profile.json' },{ image:'other' },{ commit:'HEAD' },{ projectId:'' }])
    expect(() => parseTestEnvironmentInput({ projectId:'local-1', ...fields })).toThrow()
})
