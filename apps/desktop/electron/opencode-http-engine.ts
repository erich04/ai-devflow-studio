import {
  redactSecrets,
  validateCodingQuestionReply,
  type CodingQuestionRequest,
  sanitizeCodingDiffArtifact,
  type CodingAgentEvent,
  type CodingAgentRun,
  type CodingPermissionRequest,
} from '@ai-devflow/shared'
import { needsImplementation } from './harness/deliverables'
import { realpathSync, statSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve } from 'node:path'
import { CodingQuestionError } from './coding-question-error.js'
import type { CodingEngineQuestionResult } from './coding-engine.js'
import type { CodingEngineAdapter, CodingEngineStartInput, CodingPermissionPolicyReporter } from './coding-engine.js'
import {
  CodingEngineContinuationCleanupError,
  CodingEnginePermissionDiscoveryError,
  CodingEnginePermissionRevalidationError,
  CodingEngineStartupCleanupError,
} from './coding-engine-lifecycle.js'
import {
  createOpencodeSession,
  createDefaultOpencodePermissionRules,
  abortOpencodeSession,
  getOpencodeSessionStatus,
  listOpencodeDiff,
  listOpencodeMessages,
  listOpencodePermissions,
  listOpencodeQuestions,
  replyOpencodeQuestion,
  OpencodeHttpRequestError,
  type OpencodeQuestion,
  replyOpencodePermission,
  sendOpencodeMessage,
  OpencodeMessageResponseError,
  type Fetcher,
  type OpencodePermission,
  type OpencodeMessage,
  type OpencodePermissionRule,
} from './opencode-http-adapter.js'
import { captureWorktreeDiff, type CapturedWorktreeDiff } from './coding-runner.js'
import { createOpencodeProcessManager, type ManagedOpencodeServer } from './opencode-process.js'
import { OpencodeTaskScope } from './opencode-task-scope.js'
import { CodingEngineTaskLimitError } from './coding-engine-lifecycle.js'
import type { OpencodeTaskPolicy } from './opencode-task-guard.js'
import { buildOpenCodeManagedPrompt, classifyOpenCodePermission, isAutomaticOpenCodeRead, managedCorrection } from './opencode-permission-policy.js'
import {
  assertOpenCodeGitBoundary,
  captureOpenCodeGitBoundary,
  validateAuthoritativeOpenCodeDiff,
  type OpenCodeGitBoundarySnapshot,
} from './opencode-result-validation.js'

export type OpencodeHttpProcessManager = {
  ensure(input: {
    projectId: string
    profile?: 'coding'
    binaryPath: string
    env: NodeJS.ProcessEnv
    taskPolicy?: OpencodeTaskPolicy
    configurationFingerprint?: string
  }): Promise<Pick<ManagedOpencodeServer, 'baseUrl' | 'child' | 'projectId' | 'fetcher'>>
}

export type OpencodeHttpCodingEngineConfig = {
  binaryPath: string
  providerID: string
  modelID: string
  apiKeyEnvName?: string
  processManager?: OpencodeHttpProcessManager
  fetcher?: Fetcher
  runtimeEnv?: NodeJS.ProcessEnv
  configurationFingerprint?: string
  requireExecutionAuthorization?: boolean
  enableQuestions?: boolean
  /** Only for a saved Provider routed through the shared governed proxy. */
  enableTasks?: boolean
  /** Bind the host's cost attribution before the first model request; failure closes admission. */
  onSessionCreated?: (input: { codingRunId: string; workspaceId: string; sessionId: string }) => void
  questionTimeoutMs?: number
  permissionPollMs?: number
  permissionDiscoveryTimeoutMs?: number
  maxToolTurns?: number
  maxWallClockMs?: number
  nowMs?: () => number
  permissionRules?: OpencodePermissionRule[]
  startupCleanupTimeoutMs?: number
  resolveManagedDirectory?: (directory: string) => string
  captureWorktreeDiff?: (input: { worktreePath: string }) => Promise<CapturedWorktreeDiff>
}

type OpencodeMessagePromise = Promise<
  | { ok: true }
  | { ok: false; error: unknown }
>

type OpencodeRuntimeSession = {
  assertContextCurrent?: (() => Promise<void>) | undefined
  baseUrl: string
  fetcher?: Fetcher
  child: ManagedOpencodeServer['child']
  pendingQuestion?: { request: CodingQuestionRequest; sourceDigest: string; workspaceDigest: string; replying?: boolean }
  cleanupPromise?: Promise<void>
  directory: string
  deadlineAtMs: number
  handledPermissionIds: Set<string>
  gitBoundary?: OpenCodeGitBoundarySnapshot
  messagePromise: OpencodeMessagePromise
  nextEventSequence: number
  observedToolCallKeys: Set<string>
  projectPath: string
  sessionId: string
  taskScope?: OpencodeTaskScope
  policyRejections: number
  reportPermissionPolicyDecision?: CodingPermissionPolicyReporter | undefined
  awaitingApprovalSinceMs?: number
  pendingApproval?: { requestId: string; sessionId: string; permissionDigest: string; workspaceDigest?: string }
}

type PendingOpencodeSession = {
  cancelRequested: boolean
  promise: Promise<OpencodeRuntimeSession>
}

export function createOpencodeHttpCodingEngineAdapter(
  config: OpencodeHttpCodingEngineConfig,
): CodingEngineAdapter {
  const processManager = config.processManager ?? createOpencodeProcessManager(fetcherOption(config.fetcher))
  const sessions = new Map<string, OpencodeRuntimeSession>()
  const pendingSessions = new Map<string, PendingOpencodeSession>()
  const authorizedRunIds = new Set<string>()
  const nowMs = config.nowMs ?? Date.now
  const maxToolTurns = positiveInteger(config.maxToolTurns, 24)
  const maxWallClockMs = positiveInteger(config.maxWallClockMs, 15 * 60_000)
  if (config.enableTasks && (!config.requireExecutionAuthorization || config.permissionRules)) {
    throw new Error('Bounded tasks require execution authorization and the managed permission policy')
  }
  const childRules = [...createDefaultOpencodePermissionRules({ question: config.enableQuestions === true }),
    ...(config.enableTasks ? [{ permission: 'devflow_document', pattern: '*', action: 'allow' as const }] : []),
  ]
  const taskPolicy: OpencodeTaskPolicy | undefined = config.enableTasks ? {
    owner: randomUUID(), providerID: config.providerID, modelID: config.modelID,
    maxTasks: 4, maxToolTurns, maxModelCalls: 32, publicDocuments: true, childRules,
    parentRules: [...childRules, { permission: 'task', pattern: 'devflow-worker', action: 'ask' }],
  } : undefined
  const permissionRules = taskPolicy?.parentRules ?? config.permissionRules ?? childRules
  const processConfigurationFingerprint = config.configurationFingerprint ?? createHash('sha256')
    .update(JSON.stringify({
      providerID: config.providerID,
      modelID: config.modelID,
      apiKeyEnvName: config.apiKeyEnvName ?? '',
      requireExecutionAuthorization: config.requireExecutionAuthorization ?? false,
      enableQuestions: config.enableQuestions === true,
      enableTasks: config.enableTasks === true,
      permissionRules: config.permissionRules ?? createDefaultOpencodePermissionRules({ question: config.enableQuestions === true }),
      maxToolTurns,
      maxWallClockMs,
    }))
    .digest('hex')

  function remainingSessionMs(session: OpencodeRuntimeSession): number {
    const remaining = session.deadlineAtMs - (session.awaitingApprovalSinceMs ?? nowMs())
    if (remaining <= 0) {
      throw new Error('opencode_wall_clock_limit_exceeded')
    }
    return remaining
  }

  function resumeApprovalClock(session: OpencodeRuntimeSession) {
    if (session.awaitingApprovalSinceMs !== undefined) {
      session.deadlineAtMs += Math.max(0, nowMs() - session.awaitingApprovalSinceMs)
      delete session.awaitingApprovalSinceMs
    }
  }

  async function workspaceDigest(session: OpencodeRuntimeSession): Promise<string> {
    const diff = await (config.captureWorktreeDiff ?? captureWorktreeDiff)({ worktreePath: session.directory })
    return createHash('sha256').update(JSON.stringify({ paths: [...diff.changedPaths].sort(), patch: diff.patch })).digest('hex')
  }

  function permissionDigest(permission: OpencodePermission): string {
    return createHash('sha256').update(JSON.stringify(permission, (_key, value: unknown) =>
      isRecord(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value,
    )).digest('hex')
  }

  async function rememberApproval(session: OpencodeRuntimeSession, permission: OpencodePermission) {
    const digest = config.requireExecutionAuthorization && (session.gitBoundary || config.captureWorktreeDiff)
      ? await workspaceDigest(session) : undefined
    session.pendingApproval = {
      requestId: permission.id, sessionId: permission.sessionID, permissionDigest: permissionDigest(permission),
      ...(digest ? { workspaceDigest: digest } : {}),
    }
    if (config.requireExecutionAuthorization) session.awaitingApprovalSinceMs = nowMs()
  }

  async function revalidateApproval(session: OpencodeRuntimeSession, expectedId: string) {
    const expected = session.pendingApproval
    if (!expected || expected.requestId !== expectedId || !expected.workspaceDigest) {
      throw new CodingEnginePermissionRevalidationError('OpenCode approval cannot be recovered without its original session and workspace snapshot.')
    }
    if (session.cleanupPromise) throw new Error('OpenCode session is being stopped.')
    session.taskScope?.assertActive()
    await session.taskScope?.refresh(AbortSignal.timeout(5_000))
    remainingSessionMs(session)
    if (session.gitBoundary) {
      await assertOpenCodeGitBoundary({ sourcePath: session.projectPath, worktreePath: session.directory, snapshot: session.gitBoundary })
    }
    const pending = (await listOpencodePermissions({
      baseUrl: session.baseUrl, directory: session.directory, ...fetcherOption(session.fetcher ?? config.fetcher),
    })).find((permission) => permission.id === expectedId && permission.sessionID === expected.sessionId && ownsSession(session, permission.sessionID))
    if (!pending || permissionDigest(pending) !== expected.permissionDigest || await workspaceDigest(session) !== expected.workspaceDigest) {
      throw new CodingEnginePermissionRevalidationError('OpenCode permission or managed workspace changed while paused; approval cannot resume.')
    }
    return pending
  }

  function permissionWaitTimeout(session: OpencodeRuntimeSession): number {
    return Math.min(config.permissionDiscoveryTimeoutMs ?? 60_000, remainingSessionMs(session))
  }

  function assertToolTurnLimit(session: OpencodeRuntimeSession): void {
    remainingSessionMs(session)
    if (session.observedToolCallKeys.size > maxToolTurns) {
      throw new CodingEngineTaskLimitError('tool_turn_limit')
    }
  }

  function registerPermissionToolTurn(
    session: OpencodeRuntimeSession,
    permission: OpencodePermission,
  ): void {
    const toolKey = permission.tool
      ? `${permission.sessionID}:${permission.tool.messageID}:${permission.tool.callID}`
      : `permission:${permission.id}`
    session.observedToolCallKeys.add(toolKey)
    assertToolTurnLimit(session)
  }

  async function refreshObservedToolTurns(
    session: OpencodeRuntimeSession,
    signal?: AbortSignal,
  ): Promise<void> {
    if (session.assertContextCurrent) await session.assertContextCurrent()
    await session.taskScope?.refresh(signal)
    for (const sessionId of session.taskScope?.sessionIds ?? [session.sessionId]) {
      const messages = await listOpencodeMessages({
        baseUrl: session.baseUrl,
        sessionId,
        directory: session.directory,
        ...fetcherOption(session.fetcher ?? config.fetcher),
        ...(signal ? { signal } : {}),
      })
      registerObservedToolTurns(session, messages, sessionId)
      if (taskPolicy && messages.some((message) => message.info.role === 'assistant' &&
        (message.info.providerID !== config.providerID || message.info.modelID !== config.modelID))) throw new Error('opencode_task_model_mismatch')
    }
    assertToolTurnLimit(session)
  }

  async function nextManagedOutcome(session: OpencodeRuntimeSession, codingRun: CodingAgentRun) {
    while (true) {
      if (session.cleanupPromise) await failForSessionCleanup(session.cleanupPromise)
      session.taskScope?.assertActive()
      if (session.assertContextCurrent) await session.assertContextCurrent()
      const outcome = await waitForNextPermissionOrMessage({
        baseUrl: session.baseUrl, directory: session.directory,
        handledPermissionIds: session.handledPermissionIds,
        messagePromise: session.messagePromise,
        observeToolTurns: (signal) => refreshObservedToolTurns(session, signal),
        pollMs: config.permissionPollMs ?? 1_000, sessionId: session.sessionId,
        discoverQuestions: config.enableQuestions === true,
        ownsSession: (id) => ownsSession(session, id),
        ...(session.taskScope ? { allSessionsIdle: (signal: AbortSignal) => session.taskScope!.idle(signal) } : {}),
        timeoutMs: permissionWaitTimeout(session), maxWaitMs: remainingSessionMs(session), requireIdle: true,
        ...fetcherOption(session.fetcher ?? config.fetcher),
      })
      if (outcome.kind !== 'permission') return outcome
      if (session.cleanupPromise) await failForSessionCleanup(session.cleanupPromise)
      registerPermissionToolTurn(session, outcome.permission)
      if (outcome.permission.permission === 'task') {
        if (!session.taskScope) throw new Error('opencode_task_not_enabled')
        const childSessionId = await session.taskScope.admit(outcome.permission, AbortSignal.timeout(5_000))
        await session.reportPermissionPolicyDecision?.({ requestId: outcome.permission.id, permission: 'task',
          executorSessionId: childSessionId, parentSessionId: session.sessionId, decision: 'approved', code: 'bounded_task',
          reason: 'Same run and managed workspace, explicit child permissions, depth 1 and foreground execution.', timestamp: new Date(nowMs()).toISOString() })
        if (session.cleanupPromise) await failForSessionCleanup(session.cleanupPromise)
        if (session.assertContextCurrent) await session.assertContextCurrent()
        const acknowledged = await replyOpencodePermission({ baseUrl: session.baseUrl, directory: session.directory,
          requestId: outcome.permission.id, reply: 'once', message: 'DevFlow admitted this bounded foreground child in the current run.',
          ...fetcherOption(session.fetcher ?? config.fetcher), signal: AbortSignal.timeout(5_000) })
        if (acknowledged !== true) throw new Error('opencode task admission was not acknowledged')
        session.handledPermissionIds.add(outcome.permission.id)
        continue
      }
      const request = toCodingPermissionRequest(
        codingRun, outcome.permission, new Date(nowMs()).toISOString(), session.directory, session.projectPath,
      )
      const policy = classifyOpenCodePermission(request)
      if (policy.status === 'allowed' && !isAutomaticOpenCodeRead(request)) return outcome
      const decision = policy.status === 'allowed' ? 'approved' : 'rejected'
      await session.reportPermissionPolicyDecision?.({
        requestId: request.id, permission: request.permission,
        ...(request.command ? { commandSummary: request.command } : {}),
        ...(request.filePath ? { filePath: request.filePath } : {}),
        decision, code: policy.code, reason: policy.reason, timestamp: request.requestedAt,
      })
      if (decision === 'rejected' && ++session.policyRejections > 3) {
        throw new Error('opencode_permission_correction_limit_exceeded')
      }
      if (session.cleanupPromise) await failForSessionCleanup(session.cleanupPromise)
      if (session.assertContextCurrent) await session.assertContextCurrent()
      const acknowledged = await replyOpencodePermission({
        baseUrl: session.baseUrl, directory: session.directory, requestId: outcome.permission.id,
        reply: decision === 'approved' ? 'once' : 'reject',
        message: policy.status === 'allowed'
          ? 'DevFlow permits this bounded read-only repository check under the execution authorization.'
          : managedCorrection(request, policy, session.policyRejections),
        ...fetcherOption(session.fetcher ?? config.fetcher),
      })
      if (acknowledged !== true) throw new Error('opencode policy reply was not acknowledged')
      session.handledPermissionIds.add(outcome.permission.id)
    }
  }

  async function questionResult(session: OpencodeRuntimeSession, run: CodingAgentRun, source: OpencodeQuestion): Promise<CodingEngineQuestionResult> {
    if (session.cleanupPromise || !run.managedWorkspaceId || !ownsSession(session, source.sessionID)) throw new CodingQuestionError('invalidated', '问题已失效。')
    if (source.tool) session.observedToolCallKeys.add(`${source.sessionID}:${source.tool.messageID}:${source.tool.callID}`)
    assertToolTurnLimit(session)
    const requestedAt = new Date(nowMs()).toISOString()
    const digest = createHash('sha256').update(JSON.stringify(source)).digest('hex')
    const request: CodingQuestionRequest = {
      version: 1, id: source.id, revision: digest, codingRunId: run.id, projectId: run.projectId,
      managedWorkspaceId: run.managedWorkspaceId, sessionId: source.sessionID, status: 'pending',
      questions: source.questions.map((question) => ({ ...question, header: redactSecrets(question.header).value, question: redactSecrets(question.question).value,
        options: question.options.map((option) => ({ label: redactSecrets(option.label).value, description: redactSecrets(option.description).value })) })),
      requestedAt, expiresAt: new Date(nowMs() + positiveInteger(config.questionTimeoutMs, 30 * 60_000)).toISOString(),
    }
    if (source.questions.some((question, index) => question.options.some((option, optionIndex) => option.label !== request.questions[index]!.options[optionIndex]!.label))) {
      throw new Error('OpenCode question contains sensitive option labels and cannot be answered safely')
    }
    session.pendingQuestion = { request, sourceDigest: digest, workspaceDigest: await workspaceDigest(session) }
    session.awaitingApprovalSinceMs = nowMs()
    return { codingRun: { ...run, status: 'waiting_input', question: request, summary: 'OpenCode 等待你补充需求。回答不会批准工具或最终变更。' },
      questionRequest: request, events: [{ id: `coding-question-${run.id}-${request.id}`, codingRunId: run.id, runId: run.runId, nodeId: run.nodeId,
        sequence: session.nextEventSequence++, kind: 'status', message: 'OpenCode 等待用户回答问题。', timestamp: requestedAt,
        metadata: { questionId: request.id, revision: request.revision }, redacted: true }] }
  }

  function cleanupRegisteredSession(
    codingRunId: string,
    session: OpencodeRuntimeSession,
    phase: 'startup' | 'continuation' | 'cancellation',
  ): Promise<void> {
    if (session.child.exitCode !== null) {
      // The manager owns process-tree teardown. A dead server cannot accept a reply;
      // retain the worktree and never contact a replacement process at the same URL.
      sessions.delete(codingRunId)
      return Promise.resolve()
    }
    if (!session.cleanupPromise) {
      const cleanupPromise = (async () => {
        if (session.taskScope) {
          await session.taskScope.stop(config.startupCleanupTimeoutMs ?? 5_000)
          await waitForSessionMessageCleanup(session.messagePromise, Date.now() + (config.startupCleanupTimeoutMs ?? 5_000), phase)
          delete session.pendingQuestion
          return
        }
        if (session.pendingQuestion) {
          const signal = AbortSignal.timeout(config.startupCleanupTimeoutMs ?? 5_000)
          await abortOpencodeSession({ baseUrl: session.baseUrl, directory: session.directory, sessionId: session.sessionId, ...fetcherOption(session.fetcher ?? config.fetcher), signal })
          try {
            await replyOpencodeQuestion({ baseUrl: session.baseUrl, directory: session.directory, requestId: session.pendingQuestion.request.id,
              reply: { kind: 'dismiss' }, ...fetcherOption(session.fetcher ?? config.fetcher), signal })
          } catch (error) {
            if (!(error instanceof OpencodeHttpRequestError && error.statusCode === 404)) throw error
          }
          delete session.pendingQuestion
        }
        return cleanupOpencodeSession({
          baseUrl: session.baseUrl,
          sessionId: session.sessionId,
          directory: session.directory,
          messagePromise: session.messagePromise,
          phase,
          cleanupTimeoutMs: config.startupCleanupTimeoutMs ?? 5_000,
          ...fetcherOption(session.fetcher ?? config.fetcher),
        })
      })().then(
        () => {
          if (sessions.get(codingRunId) === session) {
            sessions.delete(codingRunId)
          }
        },
        (error: unknown) => {
          if (session.cleanupPromise === cleanupPromise) {
            delete session.cleanupPromise
          }
          throw error
        },
      )
      session.cleanupPromise = cleanupPromise
    }
    return session.cleanupPromise
  }

  async function failForSessionCleanup(cleanupPromise: Promise<void>): Promise<never> {
    try {
      await cleanupPromise
    } catch (cleanupError) {
      throw new CodingEngineContinuationCleanupError([
        new Error('opencode session cancellation interrupted permission continuation'),
        cleanupError,
      ])
    }
    throw new Error('opencode session was cancelled during permission continuation')
  }

  async function finishSession(input: {
    session: OpencodeRuntimeSession
    codingRun: CodingAgentRun
    projectId: string
    now: string
    messageResult: Awaited<OpencodeMessagePromise>
    approvedRequest?: CodingPermissionRequest
  }) {
    remainingSessionMs(input.session)
    if (!input.messageResult.ok && input.messageResult.error instanceof OpencodeMessageResponseError) {
      // An owned guard may have stopped the stream after enforcing a budget.
      // Preserve that trusted cause instead of reporting its aborted body as a
      // provider parse failure. Unrelated protocol errors remain unchanged.
      await input.session.taskScope?.refresh(AbortSignal.timeout(5_000))
      throw input.messageResult.error
    }
    await refreshObservedToolTurns(input.session)
    if (input.session.taskScope && !await input.session.taskScope.idle(AbortSignal.timeout(5_000))) throw new Error('opencode_child_still_running')
    await input.session.taskScope?.stop(config.startupCleanupTimeoutMs ?? 5_000)
    if (input.session.gitBoundary) {
      await assertOpenCodeGitBoundary({
        sourcePath: input.session.projectPath,
        worktreePath: input.session.directory,
        snapshot: input.session.gitBoundary,
      })
    }
    const diffSource = await readOpencodeDiffSource({
      baseUrl: input.session.baseUrl,
      sessionId: input.session.sessionId,
      worktreePath: input.session.directory,
      captureDiff: config.captureWorktreeDiff ?? captureWorktreeDiff,
      ...fetcherOption(input.session.fetcher ?? config.fetcher),
    })
    remainingSessionMs(input.session)
    if (!diffSource.changedPaths.length && !diffSource.patch.trim()) {
      if (!input.messageResult.ok) throw input.messageResult.error
      if (needsImplementation([input.codingRun.userInstruction]))
        throw new Error('implementation_missing: OpenCode reported completion but the managed Git worktree has no changes for the requested implementation.')
    }
    const diff = sanitizeCodingDiffArtifact({
      id: `coding-diff-${input.codingRun.id}`,
      runId: input.codingRun.runId,
      nodeId: input.codingRun.nodeId,
      projectId: input.projectId,
      changedPaths: diffSource.changedPaths,
      patch: diffSource.patch,
      sourceDigest: createHash('sha256').update(diffSource.patch, 'utf8').digest('hex'),
      createdAt: input.now,
    })
    const codingRun: CodingAgentRun = {
      ...input.codingRun,
      status: 'completed',
      summary: 'opencode completed the managed coding run and DevFlow captured the authoritative Git diff.',
      changedPaths: diff.changedPaths,
      completedAt: input.now,
      diffArtifactId: diff.id,
      redacted: true,
    }
    const sequence = input.session.nextEventSequence
    const events: CodingAgentEvent[] = [
      ...(input.approvedRequest
        ? [createToolResultEvent({
            codingRun: input.codingRun,
            request: input.approvedRequest,
            now: input.now,
            sequence,
            status: 'completed',
            outputSummary: `DevFlow relay approved ${input.approvedRequest.permission} permission; opencode completed after the tool action.`,
          })]
        : [{
            id: `coding-event-${input.codingRun.id}-brief`,
            codingRunId: input.codingRun.id,
            runId: input.codingRun.runId,
            nodeId: input.codingRun.nodeId,
            sequence,
            kind: 'brief' as const,
            message: `DevFlow coding brief sent to opencode HTTP session ${input.session.sessionId}.`,
            timestamp: input.now,
            redacted: true,
          }]),
      {
        id: `coding-event-${input.codingRun.id}-diff`,
        codingRunId: codingRun.id,
        runId: codingRun.runId,
        nodeId: codingRun.nodeId,
        sequence: sequence + 1,
        kind: 'diff',
        message: 'opencode completed and DevFlow captured the managed-worktree Git diff.',
        timestamp: input.now,
        metadata: {
          diffArtifactId: diff.id,
          diffSource: 'managed_worktree_git',
          opencodeDiffStatus: diffSource.opencodeDiffStatus,
          ...(input.session.taskScope ? { childSessions: input.session.taskScope.childCount, totalToolCalls: input.session.observedToolCallKeys.size } : {}),
        },
        redacted: true,
      },
    ]
    const cleanupPromise = input.session.cleanupPromise
    if (cleanupPromise) await failForSessionCleanup(cleanupPromise)
    if (sessions.get(input.codingRun.id) !== input.session) {
      throw new Error('opencode session ownership changed while assembling the terminal result')
    }
    sessions.delete(input.codingRun.id)
    return { codingRun, events, diff }
  }

  const adapter: CodingEngineAdapter = {
    engine: 'opencode-http',
    providerId: config.providerID,
    modelId: config.modelID,

    async ensure(input) {
      if (!config.requireExecutionAuthorization) {
        await processManager.ensure({
          projectId: input.project.id,
          ...(config.enableQuestions || taskPolicy ? { profile: 'coding' as const } : {}),
          ...(taskPolicy ? { taskPolicy } : {}),
          binaryPath: config.binaryPath,
          env: config.runtimeEnv ?? process.env,
          configurationFingerprint: processConfigurationFingerprint,
        })
      }
      return {
        projectId: input.project.id,
        engine: 'opencode-http',
        status: 'ready',
      }
    },

    async start(input) {
      if (config.requireExecutionAuthorization && !authorizedRunIds.delete(input.id)) {
        return createExecutionAuthorizationResult(input)
      }
      const resolveManagedDirectory = config.resolveManagedDirectory ?? resolveManagedOpencodeDirectory
      const directory = resolveManagedDirectory(input.workspace.worktreePath)
      if (sessions.has(input.id) || pendingSessions.has(input.id)) {
        throw new Error('opencode session already exists for this coding run')
      }
      let resolvePendingSession: ((session: OpencodeRuntimeSession) => void) | undefined
      let rejectPendingSession: ((error: unknown) => void) | undefined
      const pendingSession = new Promise<OpencodeRuntimeSession>((resolve, reject) => {
        resolvePendingSession = resolve
        rejectPendingSession = reject
      })
      void pendingSession.catch(() => undefined)
      const pendingSessionState: PendingOpencodeSession = {
        cancelRequested: false,
        promise: pendingSession,
      }
      pendingSessions.set(input.id, pendingSessionState)
      let runtimeSession: OpencodeRuntimeSession | undefined
      try {
        const gitBoundary = input.workspace.baseCommitSha
          ? await captureOpenCodeGitBoundary({
              sourcePath: input.project.path,
              worktreePath: directory,
              baseCommitSha: input.workspace.baseCommitSha,
              branchName: input.workspace.branchName,
            })
          : undefined
        const server = await processManager.ensure({
          projectId: input.project.id,
          ...(config.enableQuestions || taskPolicy ? { profile: 'coding' as const } : {}),
          ...(taskPolicy ? { taskPolicy } : {}),
          binaryPath: config.binaryPath,
          env: config.runtimeEnv ?? process.env,
          configurationFingerprint: processConfigurationFingerprint,
        })
        if (pendingSessionState.cancelRequested) {
          throw new Error('opencode startup was cancelled before session creation')
        }
        const prompt = buildOpenCodeManagedPrompt(input.brief.prompt)
        if (input.assertContextCurrent) await input.assertContextCurrent()
        const session = await createOpencodeSession({
          baseUrl: server.baseUrl,
          directory,
          title: `DevFlow ${input.run.title}`,
          model: { providerID: config.providerID, id: config.modelID },
          permissionRules,
          ...(taskPolicy ? { agent: 'devflow-coding', metadata: { devflow: { owner: taskPolicy.owner, codingRunId: input.id, workspaceId: input.workspace.id } } } : {}),
          ...fetcherOption(server.fetcher ?? config.fetcher),
        })
        runtimeSession = {
          assertContextCurrent: input.assertContextCurrent,
          baseUrl: server.baseUrl,
          ...fetcherOption(server.fetcher ?? config.fetcher),
          child: server.child,
          deadlineAtMs: nowMs() + maxWallClockMs,
          directory,
          ...(gitBoundary ? { gitBoundary } : {}),
          handledPermissionIds: new Set(),
          messagePromise: Promise.resolve({ ok: true as const }),
          nextEventSequence: 1,
          observedToolCallKeys: new Set(),
          projectPath: input.project.path,
          sessionId: session.id,
          ...(taskPolicy ? { taskScope: new OpencodeTaskScope({ baseUrl: server.baseUrl, directory, sessionId: session.id,
            codingRunId: input.id, workspaceId: input.workspace.id, policy: taskPolicy, ...fetcherOption(server.fetcher ?? config.fetcher) }) } : {}),
          policyRejections: 0,
          reportPermissionPolicyDecision: input.reportPermissionPolicyDecision,
        }
        sessions.set(input.id, runtimeSession)
        resolvePendingSession?.(runtimeSession)
        await Promise.resolve()
        try {
          const preMessageCleanup = runtimeSession.cleanupPromise
          if (preMessageCleanup) {
            await failForSessionCleanup(preMessageCleanup)
          }
          if (sessions.get(input.id) !== runtimeSession) {
            throw new Error('opencode session ownership changed during startup')
          }
          assertManagedOpencodeSession(
            session,
            directory,
            resolveManagedDirectory,
            permissionRules,
          )
          await runtimeSession.taskScope?.refresh(AbortSignal.timeout(5_000))
          if (input.assertContextCurrent) await input.assertContextCurrent()
          config.onSessionCreated?.({ codingRunId: input.id, workspaceId: input.workspace.id, sessionId: session.id })
          const messagePromise = sendOpencodeMessage({
            baseUrl: server.baseUrl,
            sessionId: session.id,
            directory,
            model: { providerID: config.providerID, modelID: config.modelID },
            text: prompt,
            ...(taskPolicy ? { agent: 'devflow-coding' } : {}),
            ...fetcherOption(server.fetcher ?? config.fetcher),
          }).then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
          )
          runtimeSession.messagePromise = messagePromise
          const firstOutcome = config.requireExecutionAuthorization
            ? await nextManagedOutcome(runtimeSession, createRunningOpencodeRun(input, prompt))
            : undefined
          if (firstOutcome?.kind === 'question') return await questionResult(runtimeSession, createRunningOpencodeRun(input, prompt), firstOutcome.question)
          if (firstOutcome?.kind === 'message') {
            return await finishSession({
              session: runtimeSession,
              codingRun: createRunningOpencodeRun(input, prompt),
              projectId: input.project.id,
              now: input.now,
              messageResult: firstOutcome.result,
            })
          }
          const permission = firstOutcome?.kind === 'permission'
            ? firstOutcome.permission
            : await waitForPermission({
                baseUrl: server.baseUrl,
                directory,
                messagePromise,
                observeToolTurns: (signal) => refreshObservedToolTurns(runtimeSession!, signal),
                pollMs: config.permissionPollMs ?? 1_000,
                sessionId: session.id,
                timeoutMs: permissionWaitTimeout(runtimeSession),
                ...fetcherOption(server.fetcher ?? config.fetcher),
              })
          await rememberApproval(runtimeSession, permission)
          const result = createStartResult(
            input, prompt, session.id, permission, directory, new Date(nowMs()).toISOString(),
          )
          registerPermissionToolTurn(runtimeSession, permission)
          const cleanupPromise = runtimeSession.cleanupPromise
          if (cleanupPromise) {
            await failForSessionCleanup(cleanupPromise)
          }
          if (sessions.get(input.id) !== runtimeSession) {
            throw new Error('opencode session ownership changed during startup')
          }
          runtimeSession.handledPermissionIds.add(permission.id)
          runtimeSession.nextEventSequence = 4
          return result
        } catch (error) {
          try {
            await cleanupRegisteredSession(input.id, runtimeSession, 'startup')
          } catch (cleanupError) {
            throw new CodingEngineStartupCleanupError([error, cleanupError])
          }
          throw error
        }
      } catch (error) {
        if (!runtimeSession) {
          rejectPendingSession?.(error)
        }
        throw error
      } finally {
        if (pendingSessions.get(input.id) === pendingSessionState) {
          pendingSessions.delete(input.id)
        }
      }
    },

    async approvePermission(input) {
      if (input.assertContextCurrent) await input.assertContextCurrent()
      if (input.request.origin === 'execution_authorization') {
        if (!input.authorizedStart || input.authorizedStart.id !== input.codingRun.id) {
          throw new Error('OpenCode Execution Authorization cannot resume without its persisted run context')
        }
        authorizedRunIds.add(input.codingRun.id)
        try {
          return await adapter.start({
            ...input.authorizedStart,
            ...(input.reportPermissionPolicyDecision ? { reportPermissionPolicyDecision: input.reportPermissionPolicyDecision } : {}),
          })
        } catch (error) {
          authorizedRunIds.delete(input.codingRun.id)
          throw error
        }
      }
      const session = findSession(sessions, input.codingRun.id)
      try {
        remainingSessionMs(session)
      } catch (error) {
        try {
          await cleanupRegisteredSession(input.codingRun.id, session, 'continuation')
        } catch (cleanupError) {
          throw new CodingEngineContinuationCleanupError([error, cleanupError])
        }
        throw error
      }
      const policyDecision = classifyOpenCodePermission(input.request)
      if (policyDecision.status === 'denied') {
        const policyError = new Error(
          `OpenCode permission denied by DevFlow policy (${policyDecision.code}): ${policyDecision.reason}`,
        )
        try {
          await cleanupRegisteredSession(input.codingRun.id, session, 'continuation')
        } catch (cleanupError) {
          throw new CodingEngineContinuationCleanupError([policyError, cleanupError])
        }
        throw policyError
      }
      const executorRequestId = input.request.executorRequestId ?? input.request.id
      if (session.pendingApproval?.requestId !== executorRequestId) {
        throw new Error('OpenCode approval does not match the active executor permission.')
      }
      if (input.request.replacesRequestId || session.taskScope) {
        try {
          await revalidateApproval(session, executorRequestId)
        } catch (error) {
          try { await cleanupRegisteredSession(input.codingRun.id, session, 'continuation') }
          catch (cleanupError) { throw new CodingEngineContinuationCleanupError([error, cleanupError]) }
          throw error
        }
      }
      try {
        const assertContextCurrent = input.assertContextCurrent ?? session.assertContextCurrent
        if (assertContextCurrent) await assertContextCurrent()
      } catch (error) {
        try { await cleanupRegisteredSession(input.codingRun.id, session, 'continuation') }
        catch (cleanupError) { throw new CodingEngineContinuationCleanupError([error, cleanupError]) }
        throw error
      }
      resumeApprovalClock(session)
      const replied = await replyOpencodePermission({
        baseUrl: session.baseUrl,
        requestId: executorRequestId,
        directory: session.directory,
        reply: 'once',
        message: 'Approved by DevFlow.',
        ...fetcherOption(session.fetcher ?? config.fetcher),
      })
      if (replied !== true) {
        throw new Error('opencode permission reply was not acknowledged')
      }
      session.handledPermissionIds.add(executorRequestId)
      try {
        session.reportPermissionPolicyDecision = input.reportPermissionPolicyDecision ?? session.reportPermissionPolicyDecision
        const continuation = config.requireExecutionAuthorization
          ? await nextManagedOutcome(session, input.codingRun)
          : await waitForNextPermissionOrMessage({
          baseUrl: session.baseUrl,
          directory: session.directory,
          handledPermissionIds: session.handledPermissionIds,
          messagePromise: session.messagePromise,
          observeToolTurns: (signal) => refreshObservedToolTurns(session, signal),
          pollMs: config.permissionPollMs ?? 1_000,
          sessionId: session.sessionId,
          timeoutMs: permissionWaitTimeout(session),
          ...fetcherOption(session.fetcher ?? config.fetcher),
        })
        if (continuation.kind === 'question') return await questionResult(session, input.codingRun, continuation.question)
        if (continuation.kind === 'permission') {
          registerPermissionToolTurn(session, continuation.permission)
          await rememberApproval(session, continuation.permission)
          const eventSequence = session.nextEventSequence
          const result = createContinuationResult(
            input.codingRun,
            input.request,
            new Date(nowMs()).toISOString(),
            continuation.permission,
            eventSequence,
            session.directory,
            session.projectPath,
          )
          const cleanupPromise = session.cleanupPromise
          if (cleanupPromise) {
            await failForSessionCleanup(cleanupPromise)
          }
          session.handledPermissionIds.add(continuation.permission.id)
          session.nextEventSequence += 3
          return result
        }
        const messageResult = continuation.result
        return await finishSession({
          session,
          codingRun: input.codingRun,
          projectId: input.project.id,
          now: input.now,
          messageResult,
          approvedRequest: input.request,
        })
      } catch (error) {
        if (error instanceof CodingEngineContinuationCleanupError) {
          throw error
        }
        try {
          await cleanupRegisteredSession(input.codingRun.id, session, 'continuation')
        } catch (cleanupError) {
          throw new CodingEngineContinuationCleanupError([error, cleanupError])
        }
        throw error
      }
    },

    async replyQuestion(input) {
      const session = sessions.get(input.codingRun.id)
      const pending = session?.pendingQuestion
      if (!session || !pending || session.cleanupPromise || pending.replying || session.child.exitCode !== null || session.child.killed ||
        input.codingRun.engine !== 'opencode-http' || input.request.id !== pending.request.id || input.request.revision !== pending.request.revision ||
        input.request.codingRunId !== input.codingRun.id || input.request.projectId !== input.project.id || input.codingRun.projectId !== input.project.id ||
        input.workspace.id !== pending.request.managedWorkspaceId || input.codingRun.managedWorkspaceId !== input.workspace.id ||
        (config.resolveManagedDirectory ?? resolveManagedOpencodeDirectory)(input.workspace.worktreePath) !== session.directory ||
        nowMs() >= Date.parse(pending.request.expiresAt)) throw new CodingQuestionError('invalidated', '原问题或 OpenCode 会话已失效，不能发送回答。')
      const reply = validateCodingQuestionReply(pending.request.questions, input.reply)
      pending.replying = true
      try {
        session.taskScope?.assertActive()
        if (input.assertContextCurrent) await input.assertContextCurrent()
        await session.taskScope?.refresh(AbortSignal.timeout(5_000))
        if (session.gitBoundary) await assertOpenCodeGitBoundary({ sourcePath: session.projectPath, worktreePath: session.directory, snapshot: session.gitBoundary })
        const current = (await listOpencodeQuestions({ baseUrl: session.baseUrl, directory: session.directory, ...fetcherOption(session.fetcher ?? config.fetcher), signal: AbortSignal.timeout(5_000) }))
          .find((question) => question.id === pending.request.id && question.sessionID === pending.request.sessionId && ownsSession(session, question.sessionID))
        if (!current || createHash('sha256').update(JSON.stringify(current)).digest('hex') !== pending.sourceDigest ||
          await workspaceDigest(session) !== pending.workspaceDigest || session.cleanupPromise) throw new CodingQuestionError('invalidated', '问题或工作区已变化，请重新开始编码。')
        if (input.assertContextCurrent) await input.assertContextCurrent()
        if (session.cleanupPromise) throw new CodingQuestionError('invalidated', 'OpenCode 会话正在停止。')
        try {
          const acknowledged = await replyOpencodeQuestion({ baseUrl: session.baseUrl, directory: session.directory, requestId: pending.request.id,
            reply, ...fetcherOption(session.fetcher ?? config.fetcher), signal: AbortSignal.timeout(5_000) })
          if (acknowledged !== true) throw new Error('Reply was not acknowledged')
        } catch (error) {
          if (error instanceof OpencodeHttpRequestError && error.statusCode === 404) throw new CodingQuestionError('invalidated', 'OpenCode 已没有这个问题。')
          // Read-only reconciliation cannot prove this response was accepted. Do not resend
          // or label it answered; stop the owned session and retain the unknown receipt.
          await listOpencodeQuestions({ baseUrl: session.baseUrl, directory: session.directory, ...fetcherOption(session.fetcher ?? config.fetcher), signal: AbortSignal.timeout(5_000) }).catch(() => undefined)
          throw new CodingQuestionError('delivery_unknown', '无法确认回答是否送达；已停止继续执行，请查看记录后重新开始。')
        }
        await input.onDelivered?.(reply.kind === 'answer' ? 'answered' : 'dismissed')
        delete session.pendingQuestion
        resumeApprovalClock(session)
        const question: CodingQuestionRequest = { ...input.request, status: reply.kind === 'answer' ? 'answered' : 'dismissed', settledAt: input.now }
        const codingRun: CodingAgentRun = { ...input.codingRun, question, status: 'running' }
        const outcome = await nextManagedOutcome(session, codingRun)
        if (outcome.kind === 'question') return await questionResult(session, codingRun, outcome.question)
        if (outcome.kind === 'permission') {
          registerPermissionToolTurn(session, outcome.permission)
          await rememberApproval(session, outcome.permission)
          session.handledPermissionIds.add(outcome.permission.id)
          const request = toCodingPermissionRequest(codingRun, outcome.permission, new Date(nowMs()).toISOString(), session.directory, session.projectPath)
          return { codingRun: { ...codingRun, status: 'waiting_permission', summary: 'OpenCode 等待工具审批。' }, permissionRequest: request,
            events: [{ id: `coding-event-${codingRun.id}-${request.id}`, codingRunId: codingRun.id, runId: codingRun.runId, nodeId: codingRun.nodeId,
              sequence: session.nextEventSequence++, kind: 'permission', message: 'OpenCode 请求工具审批。', timestamp: request.requestedAt, metadata: { requestId: request.id }, redacted: true }] }
        }
        return await finishSession({ session, codingRun, projectId: input.project.id, now: new Date(nowMs()).toISOString(), messageResult: outcome.result })
      } catch (error) {
        try { await cleanupRegisteredSession(input.codingRun.id, session, 'continuation') }
        catch (cleanupError) {
          if (error instanceof CodingQuestionError) throw new CodingQuestionError(error.questionStatus, error.message, { cause: cleanupError })
          throw new CodingEngineContinuationCleanupError([error, cleanupError])
        }
        throw error
      }
    },

    async refreshPermission(input) {
      const session = sessions.get(input.codingRun.id)
      if (!session) throw new Error('原 OpenCode 会话已结束，无法续接；工作区保留，请先查看已有证据。')
      const expectedId = input.request.executorRequestId ?? input.request.id
      const pending = await revalidateApproval(session, expectedId)
      const timestamp = new Date(nowMs()).toISOString()
      const request = toCodingPermissionRequest(input.codingRun, pending, timestamp, session.directory, session.projectPath)
      if (classifyOpenCodePermission(request).status !== 'allowed') throw new Error('OpenCode permission is no longer allowed by current policy.')
      const { permissionPause: _paused, ...previousRun } = input.codingRun
      return {
        codingRun: { ...previousRun, status: 'waiting_permission', summary: 'OpenCode approval renewed after session and workspace revalidation.' },
        permissionRequest: { ...request, id: input.newRequestId, replacesRequestId: input.request.id, executorRequestId: expectedId },
        events: [{
          id: `coding-event-${input.newRequestId}-renewed`, codingRunId: input.codingRun.id,
          runId: input.codingRun.runId, nodeId: input.codingRun.nodeId,
          sequence: session.nextEventSequence++, kind: 'permission', timestamp,
          message: 'Expired OpenCode approval replaced by a fresh request after session and workspace revalidation.',
          metadata: { requestId: input.newRequestId, replacesRequestId: input.request.id }, redacted: true,
        }],
      }
    },

    async cancel(input) {
      authorizedRunIds.delete(input.codingRun.id)
      let session = sessions.get(input.codingRun.id)
      if (!session) {
        const pendingSessionState = pendingSessions.get(input.codingRun.id)
        if (!pendingSessionState) {
          return
        }
        pendingSessionState.cancelRequested = true
        try {
          session = await pendingSessionState.promise
        } catch {
          return
        }
      }
      if (!session) {
        return
      }
      await cleanupRegisteredSession(input.codingRun.id, session, 'cancellation')
    },
  }
  return adapter
}

function createExecutionAuthorizationResult(input: CodingEngineStartInput) {
  const expiresAt = new Date(Date.parse(input.now) + 5 * 60_000).toISOString()
  const codingRun: CodingAgentRun = {
    id: input.id,
    runId: input.run.id,
    nodeId: input.node.id,
    projectId: input.project.id,
    requestedBy: input.requestedBy,
    providerId: input.providerId,
    engine: 'opencode-http',
    status: 'waiting_permission',
    managedWorkspaceId: input.workspace.id,
    branchName: input.workspace.branchName,
    userInstruction: input.userInstruction,
    prompt: input.brief.prompt,
    summary: 'OpenCode is waiting for Execution Authorization in the disposable managed worktree.',
    changedPaths: [],
    startedAt: input.now,
    redacted: true,
  }
  const permissionRequest: CodingPermissionRequest = {
    id: `execution-authorization-${input.id}`,
    codingRunId: input.id,
    runId: input.run.id,
    nodeId: input.node.id,
    origin: 'execution_authorization',
    permission: 'write',
    title: '授权 OpenCode 在隔离工作区执行',
    risk: 'warn',
    reasons: [
      '仅允许 OpenCode 在本次 disposable managed worktree 中读取、搜索和修改文件。',
      '此授权不接受最终修改，也不允许 commit、push、发布、合并、fetch 或修改原始 checkout。',
      'Shell、安装、网络和范围扩大仍需单独审批或会被拒绝。',
      'OpenCode/Provider 的 token 与美元费用不可核对时会显示为 opaque/unknown，不会伪装成 $0。',
    ],
    status: 'pending',
    requestedAt: input.now,
    expiresAt,
  }
  return {
    codingRun,
    events: [
      {
        id: `coding-event-${input.id}-execution-authorization`,
        codingRunId: input.id,
        runId: input.run.id,
        nodeId: input.node.id,
        sequence: 1,
        kind: 'permission' as const,
        message: 'OpenCode requires Execution Authorization before its process or Provider is started.',
        timestamp: input.now,
        metadata: {
          requestId: permissionRequest.id,
          origin: permissionRequest.origin,
          managedWorkspaceId: input.workspace.id,
        },
        redacted: true,
      },
    ],
    permissionRequest,
  }
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : fallback
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function registerObservedToolTurns(
  session: OpencodeRuntimeSession,
  messages: OpencodeMessage[],
  sessionId = session.sessionId,
): void {
  if (!Array.isArray(messages)) {
    throw new Error('opencode_tool_history_invalid')
  }
  for (const message of messages) {
    if (!isRecord(message) || !isRecord(message.info) || !Array.isArray(message.parts)) {
      throw new Error('opencode_tool_history_invalid')
    }
    for (const part of message.parts) {
      if (!isRecord(part) || part.type !== 'tool') continue
      if (
        typeof part.messageID !== 'string' ||
        !part.messageID.trim() ||
        typeof part.callID !== 'string' ||
        !part.callID.trim()
      ) {
        throw new Error('opencode_tool_history_invalid')
      }
      session.observedToolCallKeys.add(`${sessionId}:${part.messageID}:${part.callID}`)
    }
  }
}

function ownsSession(session: OpencodeRuntimeSession, sessionId: string): boolean {
  return session.taskScope?.owns(sessionId) ?? sessionId === session.sessionId
}

function createRunningOpencodeRun(input: CodingEngineStartInput, prompt: string): CodingAgentRun {
  return {
    id: input.id,
    runId: input.run.id,
    nodeId: input.node.id,
    projectId: input.project.id,
    requestedBy: input.requestedBy,
    providerId: input.providerId,
    engine: 'opencode-http',
    status: 'running',
    managedWorkspaceId: input.workspace.id,
    branchName: input.workspace.branchName,
    userInstruction: input.userInstruction,
    prompt,
    summary: 'OpenCode is executing inside the authorized managed worktree.',
    changedPaths: [],
    startedAt: input.now,
    redacted: true,
  }
}

async function cleanupOpencodeSession(input: {
  baseUrl: string
  directory: string
  fetcher?: Fetcher
  messagePromise?: OpencodeMessagePromise
  phase: 'startup' | 'continuation' | 'cancellation'
  sessionId: string
  cleanupTimeoutMs: number
}): Promise<void> {
  const expiresAt = Date.now() + input.cleanupTimeoutMs
  const aborted = await runBeforeCleanupDeadline({
    expiresAt,
    phase: input.phase,
    operation: (signal) => abortOpencodeSession({
      baseUrl: input.baseUrl,
      sessionId: input.sessionId,
      directory: input.directory,
      ...fetcherOption(input.fetcher),
      signal,
    }),
  })
  if (aborted !== true) {
    throw new Error('opencode session abort was not acknowledged')
  }

  await rejectSessionPermissions({ ...input, expiresAt })
  if (input.messagePromise) {
    await waitForSessionMessageCleanup(input.messagePromise, expiresAt, input.phase)
    await rejectSessionPermissions({ ...input, expiresAt })
  }

  const remainingPermissions = await runBeforeCleanupDeadline({
    expiresAt,
    phase: input.phase,
    operation: (signal) => listOpencodePermissions({
      baseUrl: input.baseUrl,
      directory: input.directory,
      ...fetcherOption(input.fetcher),
      signal,
    }),
  })
  if (remainingPermissions.some((candidate) => candidate.sessionID === input.sessionId)) {
    throw new Error(`opencode ${input.phase} permission cleanup did not complete`)
  }
}

async function rejectSessionPermissions(input: {
  baseUrl: string
  directory: string
  fetcher?: Fetcher
  sessionId: string
  expiresAt: number
  phase: 'startup' | 'continuation' | 'cancellation'
}): Promise<void> {
  const permissions = await runBeforeCleanupDeadline({
    expiresAt: input.expiresAt,
    phase: input.phase,
    operation: (signal) => listOpencodePermissions({
      baseUrl: input.baseUrl,
      directory: input.directory,
      ...fetcherOption(input.fetcher),
      signal,
    }),
  })
  for (const permission of permissions.filter((candidate) => candidate.sessionID === input.sessionId)) {
    const rejected = await runBeforeCleanupDeadline({
      expiresAt: input.expiresAt,
      phase: input.phase,
      operation: (signal) => replyOpencodePermission({
        baseUrl: input.baseUrl,
        requestId: permission.id,
        directory: input.directory,
        reply: 'reject',
        message: 'Rejected during DevFlow session cleanup.',
        ...fetcherOption(input.fetcher),
        signal,
      }),
    })
    if (rejected !== true) {
      throw new Error('opencode session permission rejection was not acknowledged')
    }
  }
}

async function waitForSessionMessageCleanup(
  messagePromise: OpencodeMessagePromise,
  expiresAt: number,
  phase: 'startup' | 'continuation' | 'cancellation',
): Promise<void> {
  const remaining = expiresAt - Date.now()
  if (remaining <= 0) {
    throw new Error(`opencode ${phase} cleanup timed out`)
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`opencode ${phase} cleanup timed out`))
    }, remaining)
    void messagePromise.then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      () => {
        clearTimeout(timer)
        resolve()
      },
    )
  })
}

async function runBeforeCleanupDeadline<T>(input: {
  expiresAt: number
  operation: (signal: AbortSignal) => Promise<T>
  phase: 'startup' | 'continuation' | 'cancellation'
}): Promise<T> {
  const remaining = input.expiresAt - Date.now()
  if (remaining <= 0) {
    throw new Error(`opencode ${input.phase} cleanup timed out`)
  }
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error(`opencode ${input.phase} cleanup timed out`))
    }, remaining)
  })
  try {
    return await Promise.race([input.operation(controller.signal), deadline])
  } finally {
    if (timer) {
      clearTimeout(timer)
    }
    controller.abort()
  }
}

function assertManagedOpencodeSession(
  session: Awaited<ReturnType<typeof createOpencodeSession>>,
  directory: string,
  resolveManagedDirectory: (directory: string) => string,
  expectedRules: OpencodePermissionRule[],
): void {
  let sessionDirectory: string
  try {
    sessionDirectory = resolveManagedDirectory(session.directory)
  } catch {
    throw new Error('opencode session directory did not match the managed worktree')
  }
  if (sessionDirectory !== directory) {
    throw new Error('opencode session directory did not match the managed worktree')
  }

  const actualRules = session.permission ?? []
  const preservedRelayRules =
    actualRules.length === expectedRules.length &&
    actualRules.every((actual, index) => {
      const expected = expectedRules[index]
      return Boolean(
        expected &&
        actual.permission === expected.permission &&
        actual.pattern === expected.pattern &&
        actual.action === expected.action,
      )
    })
  if (!preservedRelayRules) {
    throw new Error('opencode session did not preserve DevFlow permission relay rules')
  }
}

export function resolveManagedOpencodeDirectory(directory: string): string {
  try {
    const canonical = realpathSync.native(resolve(directory))
    if (!statSync(canonical).isDirectory()) {
      throw new Error('not a directory')
    }
    return canonical
  } catch {
    throw new Error('managed opencode worktree directory could not be resolved')
  }
}

async function waitForNextPermissionOrMessage(input: {
  baseUrl: string
  directory: string
  fetcher?: Fetcher
  handledPermissionIds: Set<string>
  messagePromise: OpencodeRuntimeSession['messagePromise']
  observeToolTurns: (signal: AbortSignal) => Promise<void>
  pollMs: number
  sessionId: string
  timeoutMs: number
  maxWaitMs?: number
  requireIdle?: boolean
  discoverQuestions?: boolean
  ownsSession?: (sessionId: string) => boolean
  allSessionsIdle?: (signal: AbortSignal) => Promise<boolean>
}): Promise<
  | { kind: 'message'; result: Awaited<OpencodeRuntimeSession['messagePromise']> }
  | { kind: 'permission'; permission: OpencodePermission }
  | { kind: 'question'; question: OpencodeQuestion }
> {
  const startedAt = Date.now()
  const absoluteExpiresAt = startedAt + (input.maxWaitMs ?? input.timeoutMs)
  let expiresAt = Math.min(absoluteExpiresAt, startedAt + input.timeoutMs)
  let settledMessage: Awaited<OpencodeRuntimeSession['messagePromise']> | undefined
  void input.messagePromise.then((result) => {
    settledMessage = result
  })

  while (Date.now() <= expiresAt) {
    await runBeforePermissionDeadline({
      expiresAt,
      operation: input.observeToolTurns,
    })
    const firstPermission = await runBeforePermissionDeadline({
      expiresAt,
      operation: (signal) => findUnhandledPermission({ ...input, signal }),
    })
    await Promise.race([
      input.messagePromise.then(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 0)),
    ])
    if (settledMessage && (!input.requireIdle || (!settledMessage.ok && settledMessage.error instanceof OpencodeMessageResponseError))) {
      return { kind: 'message', result: settledMessage }
    }
    if (firstPermission) {
      await runBeforePermissionDeadline({
        expiresAt,
        operation: input.observeToolTurns,
      })
      return { kind: 'permission', permission: firstPermission }
    }

    if (input.discoverQuestions) {
      const questions = await runBeforePermissionDeadline({ expiresAt,
        operation: (signal) => listOpencodeQuestions({ baseUrl: input.baseUrl, directory: input.directory, ...fetcherOption(input.fetcher), signal }) })
      const own = questions.filter((question) => input.ownsSession?.(question.sessionID) ?? question.sessionID === input.sessionId)
      if (own.length > 1) throw new Error('Concurrent questions are unsupported for a managed coding run')
      if (own[0]) return { kind: 'question', question: own[0] }
    }

    const status = await runBeforePermissionDeadline({
      expiresAt,
      operation: (signal) => getOpencodeSessionStatus({
        baseUrl: input.baseUrl,
        directory: input.directory,
        sessionId: input.sessionId,
        ...fetcherOption(input.fetcher),
        signal,
      }),
    })
    await Promise.race([
      input.messagePromise.then(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 0)),
    ])
    const allIdle = input.allSessionsIdle ? await runBeforePermissionDeadline({ expiresAt, operation: input.allSessionsIdle }) : true
    if (settledMessage && allIdle && (!input.requireIdle || status?.type === 'idle' || status === undefined)) {
      return { kind: 'message', result: settledMessage }
    }
    if (status?.type === 'retry') {
      throw new CodingEnginePermissionDiscoveryError('provider_retry_observed')
    }
    if (status?.type === 'busy' || !allIdle) {
      // A healthy authorized Provider may spend longer than one discovery window
      // generating code. Its total execution deadline never moves.
      expiresAt = Math.min(absoluteExpiresAt, Date.now() + input.timeoutMs)
    }

    const waitMs = Math.max(0, Math.min(input.pollMs, expiresAt - Date.now()))
    if (input.requireIdle) {
      // A settled transport is not proof that the OpenCode session has stopped
      // writing. Recheck permissions and status before capturing its final diff.
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
      continue
    }
    const result = await Promise.race([
      input.messagePromise.then((messageResult) => ({ kind: 'message' as const, result: messageResult })),
      new Promise<{ kind: 'tick' }>((resolve) => setTimeout(() => resolve({ kind: 'tick' }), waitMs)),
    ])
    if (result.kind === 'message') {
      return result
    }
  }

  throw new CodingEnginePermissionDiscoveryError('permission_discovery_timed_out')
}

async function findUnhandledPermission(input: {
  baseUrl: string
  directory: string
  fetcher?: Fetcher
  handledPermissionIds: Set<string>
  sessionId: string
  ownsSession?: (sessionId: string) => boolean
  signal?: AbortSignal
}): Promise<OpencodePermission | undefined> {
  const permissions = await listOpencodePermissions({
    baseUrl: input.baseUrl,
    directory: input.directory,
    ...fetcherOption(input.fetcher),
    ...(input.signal ? { signal: input.signal } : {}),
  })
  return permissions.find(
    (candidate) => (input.ownsSession?.(candidate.sessionID) ?? candidate.sessionID === input.sessionId) && !input.handledPermissionIds.has(candidate.id),
  )
}

async function readOpencodeDiffSource(input: {
  baseUrl: string
  captureDiff: (input: { worktreePath: string }) => Promise<CapturedWorktreeDiff>
  fetcher?: Fetcher
  sessionId: string
  worktreePath: string
}): Promise<CapturedWorktreeDiff & {
  opencodeDiffStatus: 'matched' | 'mismatch' | 'unavailable'
}> {
  const authoritative = await validateAuthoritativeOpenCodeDiff({
    worktreePath: input.worktreePath,
    canonicalWorktreePath: input.worktreePath,
    diff: await input.captureDiff({ worktreePath: input.worktreePath }),
  })
  try {
    const opencodeDiff = await listOpencodeDiff({
      baseUrl: input.baseUrl,
      sessionId: input.sessionId,
      directory: input.worktreePath,
      ...fetcherOption(input.fetcher),
    })
    const reportedPaths = [...new Set(opencodeDiff.map((file) => file.file))]
      .sort((left, right) => left.localeCompare(right))
    const reportedPatch = opencodeDiff.map((file) => file.patch).join('\n')
    const matched =
      reportedPaths.length === authoritative.changedPaths.length &&
      reportedPaths.every((changedPath, index) => changedPath === authoritative.changedPaths[index]) &&
      reportedPatch === authoritative.patch
    return {
      ...authoritative,
      opencodeDiffStatus: matched ? 'matched' : 'mismatch',
    }
  } catch {
    // opencode 1.17.x may close the HTTP session before diff retrieval.
    // The managed worktree remains DevFlow's durable source of truth.
    return { ...authoritative, opencodeDiffStatus: 'unavailable' }
  }
}

async function waitForPermission(input: {
  baseUrl: string
  directory: string
  fetcher?: Fetcher
  messagePromise: OpencodeRuntimeSession['messagePromise']
  observeToolTurns: (signal: AbortSignal) => Promise<void>
  pollMs: number
  sessionId: string
  timeoutMs: number
}): Promise<OpencodePermission> {
  const expiresAt = Date.now() + input.timeoutMs
  let settledMessage:
    | { kind: 'message-completed' }
    | { kind: 'message-error'; error: unknown }
    | undefined
  const messageSettlement = input.messagePromise.then((result) => {
    const settlement = result.ok
      ? { kind: 'message-completed' as const }
      : { kind: 'message-error' as const, error: result.error }
    settledMessage = settlement
    return settlement
  })
  while (Date.now() <= expiresAt) {
    await runBeforePermissionDeadline({
      expiresAt,
      operation: input.observeToolTurns,
    })
    const permissions = await runBeforePermissionDeadline({
      expiresAt,
      operation: (signal) => listOpencodePermissions({
        baseUrl: input.baseUrl,
        directory: input.directory,
        ...fetcherOption(input.fetcher),
        signal,
      }),
    })
    await Promise.resolve()
    throwIfMessageSettled(settledMessage)
    const permission = permissions.find((candidate) => candidate.sessionID === input.sessionId)
    if (permission) {
      await runBeforePermissionDeadline({
        expiresAt,
        operation: input.observeToolTurns,
      })
      return permission
    }

    const status = await runBeforePermissionDeadline({
      expiresAt,
      operation: (signal) => getOpencodeSessionStatus({
        baseUrl: input.baseUrl,
        directory: input.directory,
        sessionId: input.sessionId,
        ...fetcherOption(input.fetcher),
        signal,
      }),
    })
    await Promise.resolve()
    throwIfMessageSettled(settledMessage)
    if (status?.type === 'retry') {
      throw new CodingEnginePermissionDiscoveryError('provider_retry_observed')
    }

    const waitMs = Math.max(0, Math.min(input.pollMs, expiresAt - Date.now()))
    const next = await Promise.race([
      messageSettlement,
      new Promise<{ kind: 'tick' }>((resolve) => setTimeout(() => resolve({ kind: 'tick' }), waitMs)),
    ])
    if (next.kind === 'message-error') {
      throw next.error
    }
    if (next.kind === 'message-completed') {
      throw new CodingEnginePermissionDiscoveryError('message_completed_without_permission')
    }
  }

  throw new CodingEnginePermissionDiscoveryError('permission_discovery_timed_out')
}

function throwIfMessageSettled(
  settlement:
    | { kind: 'message-completed' }
    | { kind: 'message-error'; error: unknown }
    | undefined,
): void {
  if (!settlement) {
    return
  }
  if (settlement.kind === 'message-error') {
    throw settlement.error
  }
  throw new CodingEnginePermissionDiscoveryError('message_completed_without_permission')
}

async function runBeforePermissionDeadline<T>(input: {
  expiresAt: number
  operation: (signal: AbortSignal) => Promise<T>
}): Promise<T> {
  const remaining = input.expiresAt - Date.now()
  if (remaining <= 0) {
    throw new CodingEnginePermissionDiscoveryError('permission_discovery_timed_out')
  }
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new CodingEnginePermissionDiscoveryError('permission_discovery_timed_out'))
    }, remaining)
  })
  try {
    return await Promise.race([input.operation(controller.signal), deadline])
  } finally {
    if (timer) {
      clearTimeout(timer)
    }
    controller.abort()
  }
}

function createStartResult(
  input: CodingEngineStartInput,
  prompt: string,
  sessionId: string,
  permission: OpencodePermission,
  directory: string,
  discoveredAt: string,
) {
  const codingRun: CodingAgentRun = {
    id: input.id,
    runId: input.run.id,
    nodeId: input.node.id,
    projectId: input.project.id,
    requestedBy: input.requestedBy,
    providerId: input.providerId,
    engine: 'opencode-http',
    status: 'waiting_permission',
    managedWorkspaceId: input.workspace.id,
    branchName: input.workspace.branchName,
    userInstruction: input.userInstruction,
    prompt,
    summary: 'opencode is waiting for DevFlow permission relay.',
    changedPaths: [],
    startedAt: input.now,
    redacted: true,
  }
  const events: CodingAgentEvent[] = [
    {
      id: `coding-event-${input.id}-brief`,
      codingRunId: codingRun.id,
      runId: codingRun.runId,
      nodeId: codingRun.nodeId,
      sequence: 1,
      kind: 'brief',
      message: `DevFlow coding brief sent to opencode HTTP session ${sessionId}.`,
      timestamp: input.now,
      metadata: { sessionId },
      redacted: true,
    },
    {
      id: `coding-event-${input.id}-permission`,
      codingRunId: codingRun.id,
      runId: codingRun.runId,
      nodeId: codingRun.nodeId,
      sequence: 2,
      kind: 'permission',
      message: `opencode requested ${permission.permission} permission.`,
      timestamp: discoveredAt,
      metadata: { requestId: permission.id },
      redacted: true,
    },
    createToolCallEvent({
      codingRun,
      permission,
      worktreePath: directory,
      projectPath: input.project.path,
      sequence: 3,
      now: discoveredAt,
    }),
  ]
  const filePath = metadataString(permission.metadata, 'filepath') ?? metadataString(permission.metadata, 'path')
  const command = metadataString(permission.metadata, 'command')
  const safePath = filePath ? safeRelativePath(filePath, directory) : undefined
  const safeCommand = command
    ? redactToolText(command, [
        { label: 'worktree_path', value: directory },
        { label: 'project_path', value: input.project.path },
      ])
    : undefined
  const permissionRequest: CodingPermissionRequest = {
    id: permission.id,
    codingRunId: codingRun.id,
    runId: codingRun.runId,
    nodeId: codingRun.nodeId,
    permission: normalizePermission(permission.permission),
    title: `opencode requested ${permission.permission} permission`,
    ...(safePath ? { filePath: safePath } : {}),
    ...(safeCommand ? { command: safeCommand.value } : {}),
    risk: 'warn',
    reasons: ['opencode requested a tool permission through the managed adapter.'],
    status: 'pending',
    requestedAt: discoveredAt,
    expiresAt: new Date(Date.parse(discoveredAt) + 60_000).toISOString(),
  }

  return {
    codingRun,
    events,
    permissionRequest,
  }
}

function createContinuationResult(
  codingRun: CodingAgentRun,
  approvedRequest: CodingPermissionRequest,
  now: string,
  permission: OpencodePermission,
  sequence: number,
  worktreePath: string,
  projectPath: string,
) {
  const continuedRun: CodingAgentRun = {
    ...codingRun,
    status: 'waiting_permission',
    summary: 'opencode is waiting for another DevFlow permission relay.',
  }
  const event: CodingAgentEvent = {
    id: `coding-event-${codingRun.id}-permission-${permission.id}`,
    codingRunId: codingRun.id,
    runId: codingRun.runId,
    nodeId: codingRun.nodeId,
    sequence,
    kind: 'permission',
    message: `opencode requested ${permission.permission} permission.`,
    timestamp: now,
    metadata: { requestId: permission.id },
    redacted: true,
  }

  return {
    codingRun: continuedRun,
    events: [
      createToolResultEvent({
        codingRun,
        request: approvedRequest,
        now,
        sequence,
        status: 'continued',
        outputSummary: `DevFlow relay approved ${approvedRequest.permission} permission; opencode requested another permission.`,
      }),
      event,
      createToolCallEvent({
        codingRun: continuedRun,
        permission,
        worktreePath,
        projectPath,
        sequence: sequence + 2,
        now,
      }),
    ],
    permissionRequest: toCodingPermissionRequest(continuedRun, permission, now, worktreePath, projectPath),
  }
}

function toCodingPermissionRequest(
  codingRun: CodingAgentRun,
  permission: OpencodePermission,
  now: string,
  worktreePath: string,
  projectPath: string,
): CodingPermissionRequest {
  const filePath = metadataString(permission.metadata, 'filepath') ?? metadataString(permission.metadata, 'path')
  const command = metadataString(permission.metadata, 'command')
  const safePath = filePath ? safeRelativePath(filePath, worktreePath) : undefined
  const safeCommand = command
    ? redactToolText(command, [
        { label: 'worktree_path', value: worktreePath },
        { label: 'project_path', value: projectPath },
      ])
    : undefined

  return {
    id: permission.id,
    codingRunId: codingRun.id,
    runId: codingRun.runId,
    nodeId: codingRun.nodeId,
    permission: normalizePermission(permission.permission),
    title: `opencode requested ${permission.permission} permission`,
    ...(safePath ? { filePath: safePath } : {}),
    ...(safeCommand ? { command: safeCommand.value } : {}),
    risk: 'warn',
    reasons: ['opencode requested a tool permission through the managed adapter.'],
    status: 'pending',
    requestedAt: now,
    expiresAt: new Date(Date.parse(now) + 60_000).toISOString(),
  }
}

function metadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key]
  return typeof value === 'string' && value.trim() ? value : undefined
}

function createToolCallEvent(input: {
  codingRun: CodingAgentRun
  permission: OpencodePermission
  worktreePath: string
  projectPath: string
  sequence: number
  now: string
}): CodingAgentEvent {
  const metadata = buildPermissionToolMetadata({
    permissionId: input.permission.id,
    permission: input.permission.permission,
    metadata: input.permission.metadata,
    worktreePath: input.worktreePath,
    projectPath: input.projectPath,
  })
  return {
    id: `coding-event-${input.codingRun.id}-tool-call-${input.permission.id}`,
    codingRunId: input.codingRun.id,
    runId: input.codingRun.runId,
    nodeId: input.codingRun.nodeId,
    sequence: input.sequence,
    kind: 'tool_call',
    message: `opencode requested ${input.permission.permission} via ${metadata.toolName}.`,
    timestamp: input.now,
    metadata,
    redacted: true,
  }
}

function createToolResultEvent(input: {
  codingRun: CodingAgentRun
  request: CodingPermissionRequest
  now: string
  sequence: number
  status: 'completed' | 'continued' | 'rejected' | 'expired'
  outputSummary: string
}): CodingAgentEvent {
  const redactedOutput = redactSecrets(input.outputSummary)
  return {
    id: `coding-event-${input.codingRun.id}-tool-result-${input.request.id}`,
    codingRunId: input.codingRun.id,
    runId: input.codingRun.runId,
    nodeId: input.codingRun.nodeId,
    sequence: input.sequence,
    kind: 'tool_result',
    message: `DevFlow approved opencode ${input.request.permission} permission.`,
    timestamp: input.now,
    metadata: {
      source: input.request.command || input.request.filePath ? 'opencode_metadata' : 'inferred',
      permissionRequestId: input.request.id,
      permission: input.request.permission,
      toolName: input.request.permission,
      ...(input.request.command ? { commandSummary: redactSecrets(input.request.command).value } : {}),
      ...(input.request.filePath ? { filePath: input.request.filePath } : {}),
      decision: input.status === 'expired' ? 'expired' : input.status === 'rejected' ? 'rejected' : 'approved',
      status: input.status,
      outputSummary: redactedOutput.value,
      redactionApplied: redactedOutput.redacted || Boolean(input.request.command && redactSecrets(input.request.command).redacted),
    },
    redacted: true,
  }
}

function buildPermissionToolMetadata(input: {
  permissionId: string
  permission: string
  metadata: Record<string, unknown> | undefined
  worktreePath: string
  projectPath: string
}): Record<string, unknown> {
  const skillName = metadataString(input.metadata, 'skillName') ?? metadataString(input.metadata, 'skill')
  const toolName = metadataString(input.metadata, 'tool') ?? input.permission
  const command = metadataString(input.metadata, 'command')
  const rawPath = metadataString(input.metadata, 'filepath') ?? metadataString(input.metadata, 'path')
  const safeCommand = command
    ? redactToolText(command, [
        { label: 'worktree_path', value: input.worktreePath },
        { label: 'project_path', value: input.projectPath },
      ])
    : undefined
  const safePath = rawPath ? safeRelativePath(rawPath, input.worktreePath) : undefined
  const hasMetadata = Boolean(skillName || metadataString(input.metadata, 'tool') || command || rawPath)
  const redactionApplied = Boolean(safeCommand?.redacted || (rawPath && rawPath !== safePath))
  const commandSummary = safeCommand?.value
  const inputSummary = commandSummary ? `${toolName}: ${commandSummary}` : `${input.permission} permission requested`

  return {
    source: hasMetadata ? 'opencode_metadata' : 'inferred',
    permissionRequestId: input.permissionId,
    permission: input.permission,
    toolName,
    ...(skillName ? { skillName } : {}),
    ...(commandSummary ? { commandSummary } : {}),
    ...(safePath ? { filePath: safePath } : {}),
    inputSummary,
    redactionApplied,
  }
}

function safeRelativePath(value: string, worktreePath: string): string | undefined {
  if (!isAbsolute(value)) {
    return toPortablePath(value)
  }
  if (!worktreePath) {
    return undefined
  }
  const relativePath = relative(worktreePath, value)
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
    return undefined
  }
  return toPortablePath(relativePath)
}

function toPortablePath(value: string): string {
  return value.replace(/\\/g, '/')
}

function redactToolText(
  value: string,
  localPaths: Array<{ label: string; value: string | undefined }>,
): { value: string; redacted: boolean } {
  const secretRedaction = redactSecrets(value)
  let output = secretRedaction.value
  let redacted = secretRedaction.redacted
  const patterns = localPaths
    .filter((item): item is { label: string; value: string } => Boolean(item.value))
    .flatMap((item) => {
      const portable = toPortablePath(item.value)
      return [
        { label: item.label, value: item.value },
        ...(portable !== item.value ? [{ label: item.label, value: portable }] : []),
      ]
    })
    .sort((left, right) => right.value.length - left.value.length)

  for (const pattern of patterns) {
    if (!output.includes(pattern.value)) {
      continue
    }
    output = output.split(pattern.value).join(`[REDACTED:${pattern.label}]`)
    redacted = true
  }

  return { value: output, redacted }
}

function normalizePermission(permission: string): CodingPermissionRequest['permission'] {
  if (
    permission === 'bash' ||
    permission === 'edit' ||
    permission === 'write' ||
    permission === 'patch' ||
    permission === 'install' ||
    permission === 'external_directory'
  ) {
    return permission
  }

  return 'bash'
}

function fetcherOption(fetcher: Fetcher | undefined): { fetcher: Fetcher } | Record<string, never> {
  return fetcher ? { fetcher } : {}
}

function findSession(
  sessions: Map<string, OpencodeRuntimeSession>,
  codingRunId: string,
): OpencodeRuntimeSession {
  const session = sessions.get(codingRunId)
  if (!session) {
    throw new Error(`opencode session not found for ${codingRunId}`)
  }

  return session
}
