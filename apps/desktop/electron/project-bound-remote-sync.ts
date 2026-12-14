import type { ModelBudgetContinuation, ConfirmModelBudgetContinuation } from '@ai-devflow/shared'
import {
  createRemoteAgentCoordinationSummary,
  createRemoteAgentRuntimeSummary,
  createRemoteAgentMemorySummary,
  createRemoteAgentReviewSummary,
  createRemoteCodingAgentSummary,
  createRemoteRunSummary,
  buildGateReviewSubjectSnapshot,
  createRemoteTestEvidenceSummary,
  resolveTeamProjectId,
  type AgentReviewResult,
  type CoordinationRendererSnapshot,
  type AgentRuntimeState,
  type CreateRemoteAgentMemorySummaryInput,
  type CodingAgentRun,
  type CodingDiffArtifact,
  type DesktopPairingCredential,
  type RemoteSyncUploadResult,
  type TestEvidence,
  type WorkflowRun,
} from '@ai-devflow/shared'
import { RemoteSyncHttpError, type RemoteSyncClient } from './remote-sync'

type PairingCredentialSource = {
  getDesktopPairingCredential(): Promise<DesktopPairingCredential | null>
  getAgentRuntime?(runtimeId: string): Promise<AgentRuntimeState | null>
  getAgentMemoryTeamProjectionInput?(
    memoryId: string,
  ): Promise<CreateRemoteAgentMemorySummaryInput | null>
  getAgentCoordinationTeamProjectionInput?(
    coordinationId: string,
  ): Promise<CoordinationRendererSnapshot | null>
  listRuns(): Promise<WorkflowRun[]>
  listArtifacts?(runId?: string): Promise<import('@ai-devflow/shared').Artifact[]>
  listTestEvidence(runId?: string): Promise<TestEvidence[]>
  listAgentTokenUsage?(runId?: string): Promise<import('@ai-devflow/shared').AgentTokenUsage[]>
  listAgentReviews(runId?: string): Promise<AgentReviewResult[]>
  listCodingAgentRuns(runId?: string): Promise<CodingAgentRun[]>
  listCodingDiffArtifacts(runId?: string): Promise<CodingDiffArtifact[]>
}

export type CanonicalRemoteSyncEntityErrorCode =
  | 'entity_missing'
  | 'scope_mismatch'
  | 'invalid_response'
  | 'remote_error'
export type CanonicalRemoteSyncEntityKind =
  | 'workflow_run'
  | 'test_evidence'
  | 'agent_review'
  | 'agent_runtime'
  | 'agent_memory'
  | 'agent_coordination'
  | 'coding_agent_run'
  | 'coding_diff'

export type ProjectBoundRemoteSyncScope = {
  localProjectId: string
  organizationId: string
  teamProjectId: string
}

export class CanonicalRemoteSyncEntityError extends Error {
  override readonly name = 'CanonicalRemoteSyncEntityError'

  constructor(
    readonly code: CanonicalRemoteSyncEntityErrorCode,
    readonly entityKind: CanonicalRemoteSyncEntityKind,
  ) {
    const messages: Record<CanonicalRemoteSyncEntityErrorCode, string> = {
      entity_missing: 'Canonical remote sync entity is missing.',
      scope_mismatch: 'Canonical remote sync entity scope does not match.',
      invalid_response: 'Canonical remote sync entity is invalid.',
      remote_error: 'Canonical remote sync summary was rejected.',
    }
    super(messages[code])
  }
}

export type ProjectBoundRemoteSync = Pick<
  RemoteSyncClient,
  | 'saveGateOverride'
  | 'getRuntimeBudgetPolicy'
  | 'saveRuntimeBudgetPolicy'
  | 'createRuntimeBudgetApproval'
  | 'evaluateRuntimeBudget'
  | 'importHistoricalModelCall'
  | 'reserveModelCall'
  | 'prepareModelBudgetContinuation'
  | 'confirmModelBudgetContinuation'
  | 'settleModelCall'
  | 'getModelCostRecovery'
> & {
  uploadCanonicalRunSummary(runId: string): Promise<RemoteSyncUploadResult>
  uploadCanonicalTestEvidenceSummary(evidenceId: string): Promise<RemoteSyncUploadResult>
  uploadCanonicalAgentReviewSummary(reviewId: string): Promise<RemoteSyncUploadResult>
  uploadCanonicalCodingAgentSummary(codingRunId: string): Promise<RemoteSyncUploadResult>
  uploadCanonicalAgentRuntimeSummary(runtimeId: string): Promise<RemoteSyncUploadResult>
  uploadCanonicalAgentMemorySummary(memoryId: string): Promise<RemoteSyncUploadResult>
  uploadCanonicalAgentCoordinationSummary(
    coordinationId: string,
  ): Promise<RemoteSyncUploadResult>
}

async function bindProjectId<T extends { projectId: string }>(
  payload: T,
  credentialSource: PairingCredentialSource,
): Promise<T> {
  const credential = await credentialSource.getDesktopPairingCredential()
  const projectId = resolveTeamProjectId({ localProjectId: payload.projectId, credential })

  return { ...payload, projectId }
}

function bindCanonicalProjectId<T extends { projectId: string }>(
  payload: T,
  scope: ProjectBoundRemoteSyncScope,
  entityKind: CanonicalRemoteSyncEntityKind,
): T {
  if (payload.projectId !== scope.localProjectId) {
    throw new CanonicalRemoteSyncEntityError('scope_mismatch', entityKind)
  }
  return { ...payload, projectId: scope.teamProjectId }
}

// A queued summary keeps the run version it started under. Its own entity version
// orders uploads even if the workflow has since advanced to another node.
function isSummaryRunVersion(source: number, current: number): boolean {
  return Number.isSafeInteger(source) && source > 0 && Number.isSafeInteger(current) && source <= current
}

/** The scope of one canonical operation, plus the user whose credential authenticates it. */
type FrozenCanonicalScope = ProjectBoundRemoteSyncScope & { uploaderUserId?: string }

export function createProjectBoundRemoteSync(input: {
  remoteSync: RemoteSyncClient
  credentialSource: PairingCredentialSource
  expectedScope?: ProjectBoundRemoteSyncScope
  /** User of the credential that authenticates uploads; frozen together with `expectedScope`. */
  expectedUploaderUserId?: string
}): ProjectBoundRemoteSync {
  const configuredScope: FrozenCanonicalScope | undefined = input.expectedScope
    ? { ...input.expectedScope, ...(input.expectedUploaderUserId ? { uploaderUserId: input.expectedUploaderUserId } : {}) }
    : undefined

  async function freezeCanonicalScope(): Promise<FrozenCanonicalScope> {
    if (configuredScope) {
      return configuredScope
    }
    const credential = await input.credentialSource.getDesktopPairingCredential()
    const localProjectId = credential?.localProjectId ?? ''
    return {
      localProjectId,
      organizationId: credential?.organizationId ?? '',
      teamProjectId: resolveTeamProjectId({ localProjectId, credential }),
      ...(credential?.userId ? { uploaderUserId: credential.userId } : {}),
    }
  }

  function isCanonicalRunRequiredError(error: unknown): boolean {
    return (
      error instanceof RemoteSyncHttpError &&
      error.status === 409 &&
      error.code === 'canonical_run_required'
    )
  }

  function requireAccepted(
    result: RemoteSyncUploadResult,
    entityKind: CanonicalRemoteSyncEntityKind,
  ): RemoteSyncUploadResult {
    if (!result.accepted) {
      throw new CanonicalRemoteSyncEntityError('remote_error', entityKind)
    }
    return result
  }

  function buildCanonicalSummary<T>(
    entityKind: CanonicalRemoteSyncEntityKind,
    build: () => T,
  ): T {
    try {
      return build()
    } catch (error) {
      if (error instanceof CanonicalRemoteSyncEntityError) {
        throw error
      }
      throw new CanonicalRemoteSyncEntityError('invalid_response', entityKind)
    }
  }

  async function uploadCanonicalRun(
    runId: string,
    scope: FrozenCanonicalScope,
  ): Promise<RemoteSyncUploadResult> {
    const run = (await input.credentialSource.listRuns()).find(
      (candidate) => candidate.id === runId,
    )
    if (!run) {
      throw new CanonicalRemoteSyncEntityError('entity_missing', 'workflow_run')
    }

    // Stage consumption recorded before pairing (or while this project was not the bound one)
    // carries the run creator, usually the 'local-user' placeholder. The desktop is single-user,
    // so it belongs to the user whose credential uploads it; the API still accepts only that
    // user's consumption (X1). The uploader is frozen with the scope, never re-read here.
    const owner = scope.uploaderUserId
    const usage = (await input.credentialSource.listAgentTokenUsage?.(run.id) ?? [])
      .filter((row) => row.runId === run.id && row.projectId === run.projectId && row.executorKind)
      .map((row) => ({ ...row, projectId: scope.teamProjectId, ...(owner ? { userId: owner } : {}) }))
    const summary = bindCanonicalProjectId(
      buildCanonicalSummary('workflow_run', () => createRemoteRunSummary(run, 'run')),
      scope,
      'workflow_run',
    )
    // Missing/incomplete subjects must not block usage sync. Cloud approval will
    // still require a current independent snapshot for a manifest-bearing Review.
    const gateReviewSubject = input.credentialSource.listArtifacts
      ? await buildGateReviewSubjectSnapshot({ run, artifacts: await input.credentialSource.listArtifacts(run.id) }).catch(() => undefined)
      : undefined
    const result = await input.remoteSync.uploadRunSummary({
      ...(gateReviewSubject ? { gateReviewSubject } : {}),
      ...summary, ...(usage.length ? { stageAgentUsage: usage } : {}),
    })
    return requireAccepted(result, 'workflow_run')
  }

  async function uploadDependentSummary(
    runId: string,
    scope: FrozenCanonicalScope,
    entityKind: CanonicalRemoteSyncEntityKind,
    upload: () => Promise<RemoteSyncUploadResult>,
  ): Promise<RemoteSyncUploadResult> {
    try {
      return requireAccepted(await upload(), entityKind)
    } catch (error) {
      if (!isCanonicalRunRequiredError(error)) {
        throw error
      }
      await uploadCanonicalRun(runId, scope)
      return requireAccepted(await upload(), entityKind)
    }
  }

  async function uploadCanonicalCodingAgent(codingRunId: string, scope: FrozenCanonicalScope) {
    const codingRun = (await input.credentialSource.listCodingAgentRuns()).find(
      (candidate) => candidate.id === codingRunId,
    )
    if (!codingRun) {
      throw new CanonicalRemoteSyncEntityError('entity_missing', 'coding_agent_run')
    }
    const canonicalRun = (await input.credentialSource.listRuns()).find(
      (candidate) => candidate.id === codingRun.runId,
    )
    if (!canonicalRun) {
      throw new CanonicalRemoteSyncEntityError('entity_missing', 'workflow_run')
    }
    if (
      codingRun.projectId !== canonicalRun.projectId ||
      !canonicalRun.nodes.some((node) => node.id === codingRun.nodeId)
    ) {
      throw new CanonicalRemoteSyncEntityError('scope_mismatch', 'coding_agent_run')
    }
    const runtimeCost = codingRun.runtimeCostSummary
    if (
      runtimeCost &&
      (runtimeCost.runId !== codingRun.runId ||
        runtimeCost.nodeId !== codingRun.nodeId ||
        runtimeCost.userId !== codingRun.requestedBy ||
        runtimeCost.projectId !== codingRun.projectId ||
        runtimeCost.providerId !== codingRun.providerId)
    ) {
      throw new CanonicalRemoteSyncEntityError('scope_mismatch', 'coding_agent_run')
    }
    const diff = codingRun.diffArtifactId
      ? (await input.credentialSource.listCodingDiffArtifacts()).find(
          (candidate) => candidate.id === codingRun.diffArtifactId,
        )
      : undefined
    if (codingRun.diffArtifactId && !diff) {
      throw new CanonicalRemoteSyncEntityError('entity_missing', 'coding_diff')
    }
    if (
      diff &&
      (diff.runId !== codingRun.runId ||
        diff.nodeId !== codingRun.nodeId ||
        diff.projectId !== codingRun.projectId)
    ) {
      throw new CanonicalRemoteSyncEntityError('scope_mismatch', 'coding_diff')
    }
    const boundSummary = bindCanonicalProjectId(
      buildCanonicalSummary('coding_agent_run', () =>
        createRemoteCodingAgentSummary(codingRun, diff),
      ),
      scope,
      'coding_agent_run',
    )
    const summary = boundSummary.costSummary
      ? {
          ...boundSummary,
          costSummary: {
            ...boundSummary.costSummary,
            projectId: scope.teamProjectId,
          },
        }
      : boundSummary
    return uploadDependentSummary(codingRun.runId, scope, 'coding_agent_run', () =>
      input.remoteSync.uploadCodingAgentSummary(summary),
    )
  }

  return {
    async uploadCanonicalRunSummary(runId) {
      return uploadCanonicalRun(runId, await freezeCanonicalScope())
    },
    async uploadCanonicalTestEvidenceSummary(evidenceId) {
      const scope = await freezeCanonicalScope()
      const evidence = (await input.credentialSource.listTestEvidence()).find(
        (candidate) => candidate.id === evidenceId,
      )
      if (!evidence) {
        throw new CanonicalRemoteSyncEntityError('entity_missing', 'test_evidence')
      }
      const canonicalRun = (await input.credentialSource.listRuns()).find(
        (candidate) => candidate.id === evidence.runId,
      )
      if (!canonicalRun) {
        throw new CanonicalRemoteSyncEntityError('entity_missing', 'workflow_run')
      }
      if (
        evidence.runId !== canonicalRun.id ||
        evidence.projectId !== canonicalRun.projectId ||
        !canonicalRun.nodes.some((node) => node.id === evidence.nodeId)
      ) {
        throw new CanonicalRemoteSyncEntityError('scope_mismatch', 'test_evidence')
      }
      const summary = bindCanonicalProjectId(
        buildCanonicalSummary('test_evidence', () => createRemoteTestEvidenceSummary(evidence)),
        scope,
        'test_evidence',
      )
      return uploadDependentSummary(evidence.runId, scope, 'test_evidence', () =>
        input.remoteSync.uploadTestEvidenceSummary(summary),
      )
    },
    async uploadCanonicalAgentReviewSummary(reviewId) {
      const scope = await freezeCanonicalScope()
      const review = (await input.credentialSource.listAgentReviews()).find(
        (candidate) => candidate.id === reviewId,
      )
      if (!review) {
        throw new CanonicalRemoteSyncEntityError('entity_missing', 'agent_review')
      }
      const canonicalRun = (await input.credentialSource.listRuns()).find(
        (candidate) => candidate.id === review.runId,
      )
      if (!canonicalRun) {
        throw new CanonicalRemoteSyncEntityError('entity_missing', 'workflow_run')
      }
      if (
        review.projectId !== canonicalRun.projectId ||
        !canonicalRun.nodes.some((node) => node.id === review.nodeId) ||
        review.gateAdvisory.runId !== review.runId ||
        review.gateAdvisory.nodeId !== review.nodeId ||
        review.policyFindings.some(
          (finding) =>
            finding.reviewId !== review.id ||
            finding.runId !== review.runId ||
            finding.nodeId !== review.nodeId,
        )
      ) {
        throw new CanonicalRemoteSyncEntityError('scope_mismatch', 'agent_review')
      }
      const summary = bindCanonicalProjectId(
        buildCanonicalSummary('agent_review', () => createRemoteAgentReviewSummary(review)),
        scope,
        'agent_review',
      )
      return uploadDependentSummary(review.runId, scope, 'agent_review', () =>
        input.remoteSync.uploadAgentReviewSummary(summary),
      )
    },
    async uploadCanonicalCodingAgentSummary(codingRunId) {
      return uploadCanonicalCodingAgent(codingRunId, await freezeCanonicalScope())
    },
    async uploadCanonicalAgentRuntimeSummary(runtimeId) {
      const scope = await freezeCanonicalScope()
      const runtime = await input.credentialSource.getAgentRuntime?.(runtimeId)
      if (!runtime) {
        throw new CanonicalRemoteSyncEntityError('entity_missing', 'agent_runtime')
      }
      const canonicalRun = (await input.credentialSource.listRuns()).find(
        (candidate) => candidate.id === runtime.authority.runId,
      )
      if (!canonicalRun) {
        throw new CanonicalRemoteSyncEntityError('entity_missing', 'workflow_run')
      }
      if (
        runtime.scope.kind !== 'team' ||
        runtime.scope.organizationId !== scope.organizationId ||
        runtime.scope.projectId !== scope.teamProjectId ||
        runtime.scope.localProjectId !== scope.localProjectId ||
        canonicalRun.projectId !== scope.localProjectId ||
        !isSummaryRunVersion(runtime.authority.runVersion, canonicalRun.version) ||
        !canonicalRun.nodes.some((node) => node.id === runtime.authority.nodeId)
      ) {
        throw new CanonicalRemoteSyncEntityError('scope_mismatch', 'agent_runtime')
      }
      const summary = buildCanonicalSummary('agent_runtime', () =>
        createRemoteAgentRuntimeSummary(runtime),
      )
      return uploadDependentSummary(runtime.authority.runId, scope, 'agent_runtime', () =>
        input.remoteSync.uploadAgentRuntimeSummary(summary),
      )
    },
    async uploadCanonicalAgentMemorySummary(memoryId) {
      const scope = await freezeCanonicalScope()
      const source = await input.credentialSource.getAgentMemoryTeamProjectionInput?.(memoryId)
      if (!source || source.memory.memoryId !== memoryId) {
        throw new CanonicalRemoteSyncEntityError('entity_missing', 'agent_memory')
      }
      const canonicalRun = (await input.credentialSource.listRuns()).find(
        (candidate) => candidate.id === source.runId,
      )
      if (!canonicalRun) {
        throw new CanonicalRemoteSyncEntityError('entity_missing', 'workflow_run')
      }
      if (
        source.memory.scope.kind !== 'team' ||
        source.memory.scope.organizationId !== scope.organizationId ||
        source.memory.scope.projectId !== scope.teamProjectId ||
        source.memory.scope.localProjectId !== scope.localProjectId ||
        canonicalRun.projectId !== scope.localProjectId ||
        !canonicalRun.nodes.some((node) => node.id === source.nodeId)
      ) {
        throw new CanonicalRemoteSyncEntityError('scope_mismatch', 'agent_memory')
      }
      const summary = buildCanonicalSummary('agent_memory', () =>
        createRemoteAgentMemorySummary(source),
      )
      return uploadDependentSummary(source.runId, scope, 'agent_memory', () =>
        input.remoteSync.uploadAgentMemorySummary(summary),
      )
    },
    async uploadCanonicalAgentCoordinationSummary(coordinationId) {
      const scope = await freezeCanonicalScope()
      const source = await input.credentialSource.getAgentCoordinationTeamProjectionInput?.(
        coordinationId,
      )
      if (!source || source.session.coordinationId !== coordinationId) {
        throw new CanonicalRemoteSyncEntityError('entity_missing', 'agent_coordination')
      }
      const canonicalRun = (await input.credentialSource.listRuns()).find(
        (candidate) => candidate.id === source.session.runId,
      )
      if (!canonicalRun) {
        throw new CanonicalRemoteSyncEntityError('entity_missing', 'workflow_run')
      }
      if (
        source.session.localProjectId !== scope.localProjectId ||
        canonicalRun.projectId !== scope.localProjectId ||
        !isSummaryRunVersion(source.session.runVersion, canonicalRun.version) ||
        !canonicalRun.nodes.some((node) => node.id === source.session.nodeId)
      ) {
        throw new CanonicalRemoteSyncEntityError('scope_mismatch', 'agent_coordination')
      }
      const summary = bindCanonicalProjectId(
        buildCanonicalSummary('agent_coordination', () =>
          createRemoteAgentCoordinationSummary(source),
        ),
        scope,
        'agent_coordination',
      )
      return uploadDependentSummary(source.session.runId, scope, 'agent_coordination', () =>
        input.remoteSync.uploadAgentCoordinationSummary(summary),
      )
    },
    async saveGateOverride(override) {
      return input.remoteSync.saveGateOverride(
        await bindProjectId(override, input.credentialSource),
      )
    },
    async getRuntimeBudgetPolicy(projectId) {
      const bound = await bindProjectId({ projectId }, input.credentialSource)
      return input.remoteSync.getRuntimeBudgetPolicy(bound.projectId)
    },
    async saveRuntimeBudgetPolicy(policy) {
      return input.remoteSync.saveRuntimeBudgetPolicy(
        await bindProjectId(policy, input.credentialSource),
      )
    },
    async createRuntimeBudgetApproval(approval) {
      return input.remoteSync.createRuntimeBudgetApproval(
        await bindProjectId(approval, input.credentialSource),
      )
    },
    async importHistoricalModelCall(request) {await input.remoteSync.importHistoricalModelCall({quote:await bindProjectId(request.quote,input.credentialSource),settlement:await bindProjectId(request.settlement,input.credentialSource)})},
    async prepareModelBudgetContinuation(request) {
      const scope = await freezeCanonicalScope()
      if (scope.localProjectId !== request.projectId) throw new Error('Paired Team Project is bound to a different local project.')
      return input.remoteSync.prepareModelBudgetContinuation({ ...request, projectId: scope.teamProjectId })
    },
    async confirmModelBudgetContinuation(request) {
      const scope = await freezeCanonicalScope()
      if (scope.localProjectId !== request.projectId) throw new Error('Paired Team Project is bound to a different local project.')
      return input.remoteSync.confirmModelBudgetContinuation({ ...request, projectId: scope.teamProjectId })
    },
    async reserveModelCall(request) {
      const scope=await freezeCanonicalScope()
      if (scope.localProjectId!==request.projectId) throw new Error('Paired Team Project is bound to a different local project.')
      return input.remoteSync.reserveModelCall({...request,projectId:scope.teamProjectId})
    },
    async settleModelCall(request) {
      return input.remoteSync.settleModelCall(await bindProjectId(request,input.credentialSource))
    },
    async getModelCostRecovery(projectId) {
      const scope = await freezeCanonicalScope()
      if (scope.localProjectId !== projectId) throw new Error('Paired Team Project is bound to a different local project.')
      return input.remoteSync.getModelCostRecovery(scope.teamProjectId)
    },
    async evaluateRuntimeBudget(request) {
      const scope = await freezeCanonicalScope()
      if (scope.localProjectId !== request.projectId) throw new Error('Paired Team Project is bound to a different local project.')
      const usage = await input.credentialSource.listAgentTokenUsage?.() ?? []
      const runIds = new Set(usage.filter((row) => row.projectId === request.projectId && row.executorKind).map((row) => row.runId))
      // An asynchronous outbox must not let the next call outrun the previous call's consumption.
      // Failed uploads make the existing runtime guard unavailable, never grant extra budget.
      for (const runId of runIds) await uploadCanonicalRun(runId, scope)
      const codingRuns = await input.credentialSource.listCodingAgentRuns()
      for (const codingRun of codingRuns) {
        if (codingRun.projectId === scope.localProjectId && codingRun.runtimeCostSummary?.phase === 'provider_settlement') {
          await uploadCanonicalCodingAgent(codingRun.id, scope)
        }
      }
      return input.remoteSync.evaluateRuntimeBudget({ ...request, projectId: scope.teamProjectId })
    },
  }
}
