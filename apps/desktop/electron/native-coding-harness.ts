import { comparisonRunner } from './harness/regression-scope'
import { testSelection } from './harness/extra-tests'
import { cleanComparison, compareFrozenTests } from './native-coding-regression-runner'
import { finishComparison, settleComparison, visibleComparison } from './native-coding-regression-history'
import { activeDelegation, childWriteAllowed, verifiedChildReport } from './native-coding-delegation'
import { childRunId, prepareChild } from './native-coding-child-session'
import { currentReviewAuthority, openReviewSource, peerReview, reviewOffer, settleReview } from './native-coding-peer-review'
import { locateCodingIdentifiers, rankCodingPaths } from './coding-repository-focus'
import { initialCodingCriteria, independentReceipt } from './native-coding-criteria'
import { assertCodingMemoryReadsCurrent, bindCodingMemorySearch } from './native-coding-memory'
import { initialMemoryKeyCheck } from './native-coding-memory-check'
import { registeredProjectMemory } from './coding-context'
import { codingPolicy } from './harness/policy'
import { completeCodingPlan } from './harness/plan'
import { codingHarnessSnapshot, markCodingDeliveryConflict, currentCodingDeliveryDigest } from './native-coding-projection'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { assessVerification, nativePolicyLabel, parseCodingHarnessCommand, parseCodingCommandRules, decideCodingCommand, sanitizeCodingDiffArtifact, redactSensitiveText, type AgentProvider, type CodingAgentRun, type CodingHarnessCommand, type CodingHarnessSnapshot, type CodingHarnessPage, type TestEvidence, type ModelCostRecord } from '@ai-devflow/shared'
import type { CodingExecutor, CodingExecutorHarnessResult, CodingExecutorStartInput } from './coding-executor'
import type { LocalStore } from './local-store'
import { loadBaseAcceptance, prepareAcceptance, verifyAcceptance } from './acceptance-verification'
import { createNativeCodingSession, mutateNativeCodingSession, unresolvedModelAttempt, type NativeCodingSession } from './native-coding-session'
import { NativeCodingLoop } from './native-coding-loop'
import { createNativeCodingTools } from './native-coding-tools'
import { CodingCandidateWorkspace, codingDigest, snapshotCodingTree, type CodingRevision } from './coding-candidate-workspace'
import { verifierExecutable } from './harness/interpreter-checks'
import { CodingCommandRunner, type CodingCommandPlan, type CodingExecutionProfile } from './coding-command-runner'
import { codingCommandFeedback } from './coding-command-feedback'
import { countsAsRepair, ExpiredCodingGrant, holdReview, inconclusiveVerification, interruptionAdvice, resumesReview, retryableVerification } from './harness/verification-outcome'
import { applyAndVerifyCodingRevision, recoverCodingDelivery, type CodingVerificationResult } from './coding-evidence-v3'
import { codingCommandWithDependencyCache, codingDependencyCacheOptions, codingDependencyPlan, codingShellPlan, prepareCodingDependencies } from './coding-dependency-preparation'
import { pendingCodingPermission } from './harness/permissions'
import { computeSourceTreeDigest } from './source-tree-digest'
import { captureWorktreeDiff } from './coding-runner'
import { mergeCodingChild } from './coding-child-merge'
import { testDelivery } from './harness/instructions'
import { codingActiveMilliseconds } from './coding-activity-clock'
import type { CodingLoopTools } from './native-coding-loop'
import { createCodingExtensions } from './native-coding-extensions'
import type { NativeCodingProfile } from './native-coding-profile'
import type { CodingTaskAuthority } from './native-coding-tools'
import { codingExcludedPaths, inspectCodingInput } from './coding-input'
import { codingSandboxAvailability } from './coding-os-sandbox'
import { authorizedNodePreflight, currentApprovedVerification, currentIndependentChecks, independentCheckSourceDigest, runIndependentChecks } from './native-coding-independent-verification'
import { approvedCodingTestCommand, runApprovedCodingVerification, validateApprovedCodingTests, type ApprovedCodingTests } from './native-coding-approved-verification'
import { codingAcceptanceWorkers, codingRootRunId, concurrentCodingAcceptance, mergeCodingAcceptancePlan, prepareCodingAcceptanceWorker } from './native-coding-acceptance-worker'
import { preflightIndependentChecks, prepareIndependentDependencies } from './native-coding-check-preflight'
import { codingDependencySeedPublished, restoreCodingDependencySeed } from './coding-dependency-seed'
import { assertCodingTestInputAuthority } from './coding-test-inputs'

type Core = { loop: NativeCodingLoop; workspace: CodingCandidateWorkspace; commands: CodingCommandRunner }
const terminal = (session: NativeCodingSession) => ['completed', 'cancelled', 'failed'].includes(session.status)
async function baseAcceptanceFor(session: NativeCodingSession, profile: CodingExecutionProfile, manual: boolean) {
  const binding = session.binding!
  const workspace = binding.context.workspace
  const base = await loadBaseAcceptance(workspace.worktreePath, workspace.baseCommitSha!)
  if (!base) return null
  if (manual || profile.kind !== 'container' || profile.network !== 'none')
    throw new Error('基线包含 .devflow/acceptance.json，请选择离线容器和自动测试。')
  for (const test of base.plan.cases) {
    if (decideCodingCommand({ rules: binding.permissionPolicy?.rules ?? [], mode: 'ask', sandboxed: true,
      executable: 'node', args: ['--', base.plan.entry, ...test.argv] }) === 'deny') throw new Error('Acceptance conflicts with a deny rule')
  }
  return { base, profile }
}

function shellPlan(command: string, profile: CodingExecutionProfile): CodingCommandPlan {
  return codingShellPlan(command, profile)
}

type HarnessHost = { acknowledgePendingAdmission?(id: string): boolean; requestLimit?(): { maximum: number; used: number }; stageOfflinePackages?: import('./coding-offline-install').StageOfflinePackages; projectSkillsOnly?: true; noInstall?: true; privateLanguage?: import('./harness/interpreter-checks').PrivateLanguage; assignment?: import('./harness/profiles').Assignment; mode?: import('@ai-devflow/shared').NativeCodingMode; store: LocalStore; provider: AgentProvider; root: string; configVersion: number; approvedTests?: ApprovedCodingTests; containerProfile?: Extract<CodingExecutionProfile, { kind: 'container' }>; network?: NativeCodingProfile['network']; commandRules?: NativeCodingProfile['commandRules']; changed?: (codingRunId: string) => void; costRecords?(projectId: string): Promise<ModelCostRecord[]> }
type Harness = CodingExecutor & { settled(codingRunId: string): Promise<void>; drain(): Promise<void>; shutdown(): Promise<void> }
const services = new WeakMap<LocalStore, Map<string, Harness>>()
export async function shutdownNativeCodingHarnesses(store: LocalStore): Promise<void> {
  await Promise.all([...services.get(store)?.values() ?? []].map(service => service.shutdown()))
  services.delete(store)
}
/** Historical name for callers pinned to the protocol 2 harness. */
export const createNativeCodingExecutorV3 = createNativeCodingHarness

/** IPC creates runtime facades repeatedly. Workers and command ownership must outlive those facades. */
export function createNativeCodingHarness(host: HarnessHost): Harness {
  const approvedTests = host.approvedTests ? structuredClone(validateApprovedCodingTests(host.approvedTests)) : undefined
  let cache = services.get(host.store)
  if (!cache) { cache = new Map(); services.set(host.store, cache) }
  const key = JSON.stringify([host.root, host.configVersion, host.mode, host.provider.id, host.provider.model, host.containerProfile, host.network, host.commandRules, approvedTests?.digest, host.assignment?.digest, host.privateLanguage, host.noInstall, host.projectSkillsOnly])
  const existing = cache.get(key)
  if (existing) return existing
  const service = createHarnessService({ ...host, ...(approvedTests ? { approvedTests } : {}) }); cache.set(key, service); return service
}
function createHarnessService(host: HarnessHost): Harness {
  const cores = new Map<string, Core>(), jobs = new Map<string, Promise<void>>()
  const loadingCores = new Map<string, Promise<Core>>()
  const commandQueues = new Map<string, Promise<unknown>>()
  const verifications = new Map<string, AbortController>()
  const budgetTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const stopping = new Map<string, Promise<void>>()
  let shuttingDown = false
  const sessionId = (id: string) => `native-${id}`
  const read = async (id: string) => { const value = await host.store.getNativeCodingSession(sessionId(id)); if (!value?.binding) throw new Error('找不到 Native 编码会话。'); return value }
  const mutate = (id: string, change: (session: NativeCodingSession) => void) => mutateNativeCodingSession(host.store, sessionId(id), change)
  // One wall-clock union covers parent, children and commands. A blocked request
  // or a detached test cannot evade the bound by never reaching the next step.
  const monitorBudget = async (id: string) => {
    clearTimeout(budgetTimers.get(id)); budgetTimers.delete(id)
    if (shuttingDown || stopping.has(id)) return
    const session = await read(id)
    if (terminal(session) || !session.activity.some(item => item.endedAt === undefined)) return
    const remaining = session.limits.maxActiveMilliseconds - codingActiveMilliseconds(session.activity)
    budgetTimers.set(id, setTimeout(() => {
      budgetTimers.delete(id)
      void stopScope(id, 'task_limit').catch(() => {
        // Retain the lease and durable worker receipts; startup recovery must
        // reconcile any process whose termination could not be proved.
        host.changed?.(id)
      })
    }, Math.max(1, remaining)))
  }
  const stopScope = (id: string, reason: string): Promise<void> => {
    const previous = stopping.get(id)
    if (previous) return previous
    const operation = (async () => {
      clearTimeout(budgetTimers.get(id)); budgetTimers.delete(id)
      const root = await read(id)
      verifications.get(id)?.abort()
      await commandQueues.get(id)?.catch(() => undefined)
      const sessions = [root, ...await Promise.all(root.children.filter(child => child.state === 'active').map(child => read(child.codingRunId))), ...await codingAcceptanceWorkers(host.store, root)]
      for (const session of sessions) {
        const latest = await read(session.codingRunId)
        if (terminal(latest)) continue
        // A time limit can interrupt a reviewer, but must not reopen the
        // author loop or discard the operator's gate on the frozen version.
        if (
          reason === 'task_limit' &&
          session.codingRunId === id &&
          latest.status === 'review' &&
          (latest.children.some((entry) => entry.reviewRevision && entry.state === 'active') ||
            root.comparisons?.some(record => !record.runs))
        )
          continue
        if (!session.binding?.executionGranted) continue
        const core = await loadCore(session, async () => {})
        const durableWait = ['waiting_input', 'waiting_permission', 'waiting_task', 'review'].includes(session.status)
        if (reason !== 'application_shutdown' || (!durableWait && jobs.has(session.codingRunId)) || core.commands.hasActiveCommands) await core.loop.pause(session.id, reason)
        await core.commands.cancelAll()
      }
      await Promise.all(sessions.map(session => jobs.get(session.codingRunId)))
      await reconcilePausedRequests(id, async () => {})
    })()
    stopping.set(id, operation)
    void operation.finally(() => { if (stopping.get(id) === operation) stopping.delete(id) }).catch(() => undefined)
    return operation
  }
  const loadCore = (session: NativeCodingSession, assertAuthority: () => Promise<void>): Promise<Core> => {
    const cached = cores.get(session.codingRunId)
    if (cached) return Promise.resolve(cached)
    const pending = loadingCores.get(session.codingRunId)
    if (pending) return pending
    // Scheduling, collection and cancellation must share the same live process
    // owner even while its filesystem state is still being opened.
    const loading = createCore(session, assertAuthority)
    loadingCores.set(session.codingRunId, loading)
    void loading.finally(() => { if (loadingCores.get(session.codingRunId) === loading) loadingCores.delete(session.codingRunId) }).catch(() => undefined)
    return loading
  }
  const checkMemory = async (session: NativeCodingSession) => {
    if (registeredProjectMemory(host.store) || session.memoryReads?.length || session.parent || session.privateAcceptanceFor)
      await assertCodingMemoryReadsCurrent(host.store, await read(codingRootRunId(session)))
  }
  async function assertGrantCurrent(session: NativeCodingSession) {
    await checkMemory(session)
    if (!(Date.parse(session.binding!.authorizationExpiresAt ?? session.createdAt) > Date.now()))
      throw new ExpiredCodingGrant()
    if (session.parent) {
      const parent = await read(session.parent.codingRunId)
      if (session.parent.role === 'reviewer') {
        if (!currentReviewAuthority(parent, session)) throw new Error('Independent review is no longer current')
        return
      }
      if (
        !activeDelegation(parent, session) ||
        !['ready', 'running', 'waiting_input', 'waiting_task', 'waiting_permission'].includes(parent.status)
      )
        throw new Error('Delegated authority is no longer current')
    }
    if (session.privateAcceptanceFor) {
      const owner = session.privateAcceptanceFor
      const root = await read(owner.rootCodingRunId)
      if (root.objectiveVersion !== owner.objectiveVersion || root.pendingInput.length ||
          independentCheckSourceDigest(root) !== owner.sourceDigest ||
          !['ready', 'running', 'waiting_input', 'waiting_task', 'waiting_permission'].includes(root.status))
        throw new Error('Private acceptance authority is no longer current')
    }
  }
  const createCore = async (session: NativeCodingSession, assertAuthority: () => Promise<void>): Promise<Core> => {
    const binding = session.binding!, workspace = await CodingCandidateWorkspace.open(binding.workspaceRoot)
    const activity = async (unitId: string, active: boolean) => {
      const rootId = codingRootRunId(session)
      await mutate(rootId, draft => {
        const interval = draft.activity.find(item => item.unitId === unitId && item.endedAt === undefined)
        if (active && !interval) draft.activity.push({ unitId, startedAt: Date.now() })
        else if (!active && interval) interval.endedAt = Date.now()
      })
      await monitorBudget(rootId)
      host.changed?.(rootId)
    }
    const commandRoot = session.privateAcceptanceFor
      ? path.join(binding.workspaceRoot, 'private-acceptance', session.codingRunId, 'commands')
      : path.join(binding.workspaceRoot, 'commands')
    const commands = new CodingCommandRunner(commandRoot, (id, active) => activity(`command:${id}`, active), host.stageOfflinePackages, binding.permissionPolicy?.rules)
    const { context, request } = binding
    const sources = [{ id: 'coding-brief', title: '已批准任务与约束', version: request.contextDigest, content: context.brief.prompt },
      ...context.upstreamArtifacts.map(artifact => ({ id: artifact.id, title: artifact.title, version: codingDigest(artifact.content), content: artifact.content }))]
    const checkedAuthority = async () => {
      await assertAuthority()
      await assertGrantCurrent(session)
    }
    const authority: CodingTaskAuthority = { scope: request.scope.organizationId && request.scope.projectId
      ? { kind: 'team', organizationId: request.scope.organizationId, projectId: request.scope.projectId, userId: request.scope.userId, sessionId: request.scope.sessionId, localProjectId: session.localProjectId }
      : { kind: 'local', organizationId: null, projectId: null, userId: request.scope.userId, sessionId: request.scope.sessionId, localProjectId: session.localProjectId },
      runVersion: request.authority.runVersion, policyVersion: request.authority.policyVersion,
      expiresAt: binding.authorizationExpiresAt ?? session.createdAt, allowCandidateEdits: binding.executionGranted, commands: [binding.testPlan] }
    const memorySearch = await bindCodingMemorySearch(host.store, session)
    const checkInitialMemory = session.parent || session.privateAcceptanceFor ? undefined : initialMemoryKeyCheck(context.brief)
    const tools: CodingLoopTools = session.privateAcceptanceFor
      ? { definitions: [], effects: {}, execute: async () => { throw new Error('Private acceptance workers cannot execute candidate tools') } }
      : createNativeCodingTools({ store: host.store, sessionId: session.id, workspace, commands, assertAuthority: checkedAuthority, sources, testPlanDigest: binding.testPlanDigest,
      includeNewTests: binding.includeNewTests === true,
      ...(session.parent?.role==='reviewer'&&{reviewSource:await openReviewSource(await read(session.parent.codingRunId),session)}),
      ...(memorySearch && { memorySearch }),
      ...(host.projectSkillsOnly && { projectSkillsOnly:true as const }),
      ...(checkInitialMemory && { checkInitialMemory }),
      ...(concurrentCodingAcceptance(session) ? { beforeSubmission: context => waitForAcceptance(session.codingRunId, context.session.objectiveVersion, context.signal, checkedAuthority) } : {}),
      ...(concurrentCodingAcceptance(session) && binding.dependencyCacheVersion !== undefined && binding.dependencyPlan?.storeDirectory ? {
        beforeTestPreparation: async (context: Parameters<CodingLoopTools['execute']>[2], dependencyPlanDigest: string) => {
          // Changed dependency inputs use their own exact authorization and
          // preparation. Only the original plan can reuse the B bootstrap.
          if (dependencyPlanDigest !== binding.dependencyPlan!.digest) return
          const worker = await startAcceptance(session.codingRunId, context.signal, checkedAuthority)
          if (!worker) return
          while (!await codingDependencySeedPublished({ workspace, plan: binding.dependencyPlan! })) {
            context.signal.throwIfAborted()
            const root = await read(session.codingRunId)
            if (root.status !== 'running' || root.objectiveVersion !== context.session.objectiveVersion || root.pendingInput.length)
              throw new Error('Dependency preparation authority changed')
            const current = await read(worker.codingRunId)
            // An empty package store has no seed to publish. Successful private
            // completion also proves that its bootstrap has already drained.
            if (current.status === 'completed') return
            if (!['ready', 'running'].includes(current.status)) throw new Error('Private dependency preparation stopped')
            await delay(100, undefined, { signal: context.signal })
          }
        },
      } : {}),
      extensions: createCodingExtensions({ store: host.store, sessionId: session.id, workspace, commands, authority, ...(host.network ? { network: host.network } : {}), assertAuthority: checkedAuthority }),
      ...(session.parent ? { child: session.parent } : { delegation: {
        execute: (name, input, context) => childOperation(name, input, context, workspace, assertAuthority),
        reconcile: async receipt => {
          if (receipt.name === 'delegate_task') {
            const childId = childRunId(session.id,receipt.id), child = await host.store.getNativeCodingSession(sessionId(childId))
            if (child) {
              await mutate(session.codingRunId, draft => { if (!draft.children.some(entry => entry.codingRunId === childId)) draft.children.push({ sessionId: child.id, codingRunId: childId, title: String(receipt.input.title), state: 'active' }) })
              schedule(childId, assertAuthority); return { state: 'completed' as const, result: { codingRunId: childId, baseDigest: child.parent!.baseDigest } }
            }
            return { state: 'not_executed' as const }
          }
          if (receipt.name === 'merge_task') {
            try { return { state: 'completed' as const, result: await childOperation(receipt.name, receipt.input, { session: await read(session.codingRunId), operationId: receipt.id, signal: new AbortController().signal }, workspace, assertAuthority) } } catch { return { state: 'unknown' as const } }
          }
          return { state: 'not_executed' as const }
        },
      } }),
      authority })
    const loop = new NativeCodingLoop({ store: host.store, provider: host.provider, tools, verificationWorkspace: workspace, changed: () => { host.changed?.(session.privateAcceptanceFor?.rootCodingRunId ?? session.codingRunId); if (session.parent) host.changed?.(session.parent.codingRunId) },
      ...(session.privateAcceptanceFor ? { stopAfterIndependentChecks: true as const } : {}),
      ...(session.privateAcceptanceFor && binding.dependencyCacheVersion !== undefined && binding.dependencyPlan?.storeDirectory ? {
        prepareIndependentDependencies: async (operationId: string, signal: AbortSignal) => {
          await checkedAuthority()
          await prepareIndependentDependencies({ workspace, runner: commands, profile: binding.profile, operationId, signal, approvedPlanDigest: binding.dependencyPlan!.digest, dependencyPlan: binding.dependencyPlan!, dependencyCacheVersion: binding.dependencyCacheVersion ?? 1 })
        },
      } : {}),
      ...(concurrentCodingAcceptance(session) ? { prepareIndependentChecksInBackground: (current: NativeCodingSession, signal: AbortSignal) => startAcceptance(current.codingRunId, signal, checkedAuthority).then(() => undefined) } : {}),
      preflightIndependentChecks: async (plan, operationId, signal) => {
        await checkedAuthority()
        if (plan.privateLanguage !== binding.privateLanguage ||
            plan.privateLanguage && (!binding.executionGranted || !binding.dependencyPlan))
          throw new Error('Missing interpreter preflight authorization')
        if (plan.nodeBaseline && (!binding.dependencyPlan || !authorizedNodePreflight(binding))) throw new Error('Missing Node preflight authorization')
        return preflightIndependentChecks({ plan, ...(binding.dependencyPlan && { dependencyPlan: binding.dependencyPlan }), workspace, runner: commands, profile: binding.profile, operationId, signal, ...((plan.nodeBaseline || plan.privateLanguage) && {approvedPlanDigest:binding.dependencyPlan!.digest}), ...(binding.dependencyCacheVersion ? { dependencyCacheVersion: binding.dependencyCacheVersion } : {}) })
      },
      assertAuthority: checkedAuthority,
      assertMemoryCurrent: current => current.parent || current.privateAcceptanceFor
        ? checkMemory(current) : assertCodingMemoryReadsCurrent(host.store, current),
      reconcileWorkers: () => commands.reconcile(),
      activity: (unitId, active) => activity(`${session.id}:${unitId}`, active),
      budgetScope: async current => {
        // Include completed children and replaced test authors: their spend survives plan revisions.
        const root = current.parent || current.privateAcceptanceFor ? await read(codingRootRunId(current)) : current
        const children = await Promise.all(root.children.map(child => read(child.codingRunId)))
        const authors = await codingAcceptanceWorkers(host.store, root)
        return [root, ...children, ...authors]
      },
      rootActiveMilliseconds: async () => codingActiveMilliseconds((await read(codingRootRunId(session))).activity),
      ...(host.requestLimit && { requestLimit: host.requestLimit }),
      rootStepsUsed: async () => { const root = await read(codingRootRunId(session)); return root.rootStepAttempts?.length ?? root.attempts.length },
      reserveRootStep: async attemptId => {
        const rootId = codingRootRunId(session)
        const root = await mutate(rootId, draft => {
          draft.rootStepAttempts ??= draft.attempts.map(attempt => attempt.id)
          if (!draft.rootStepAttempts.includes(attemptId) && draft.rootStepAttempts.length < draft.limits.maxSteps && !terminal(draft) && (session.parent?.role==='reviewer' ? currentReviewAuthority(draft,session):['ready', 'running', 'waiting_input', 'waiting_task', 'waiting_permission'].includes(draft.status))) draft.rootStepAttempts.push(attemptId)
        })
        return root.rootStepAttempts!.includes(attemptId)
      },
      stopPreviousWorker: async writer => {
        if (writer.processId === process.pid) return false
        try { process.kill(writer.processId, 0); return false } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' && !commands.hasActiveCommands && await commands.reconcile() }
      } })
    const core = { loop, workspace, commands }; cores.set(session.codingRunId, core); return core
  }
  const uncertainModel = (session: NativeCodingSession) => session.attempts.some(unresolvedModelAttempt)
  const acknowledgeInterrupted = (session: NativeCodingSession, commandId: string) => {
    for (const attempt of session.attempts) if (unresolvedModelAttempt(attempt)) {
      if (attempt.pendingAdmission) {
        if (host.acknowledgePendingAdmission?.(attempt.id)) attempt.usage = { budgetAttemptIds: [attempt.id] }
        delete attempt.pendingAdmission
        attempt.status = 'not_sent'
      } else {
        attempt.status = 'unknown'
        attempt.acknowledgedBy = commandId
      }
    }
  }
  // A legacy pause can have an unacknowledged request on the author, a
  // delegate, or a private test planner. Rebuild each gate before scheduling.
  // Delegates have their own retry command. Private workers share the root's.
  const reconcilePausedRequests = async (id: string, assertAuthority: () => Promise<void>, recovering = false) => {
    const blocked = new Set<string>()
    const root = await read(id)
    const workers = await codingAcceptanceWorkers(host.store, root)
    const delegates = await Promise.all(root.children.filter(c => c.state === 'active').map(c => read(c.codingRunId)))
    for (const session of [...delegates, ...workers, root]) {
      const privatePending = session.id === root.id && workers.some(uncertainModel)
      if (!privatePending && !uncertainModel(session)) continue
      if (jobs.has(session.codingRunId) || session.reviewOnResume ||
          !['paused', 'running', 'ready', 'reconciling'].includes(session.status)) continue
      if (!recovering && (session.status !== 'paused' || session.writer)) continue
      const core = await loadCore(session, assertAuthority)
      if (core.commands.hasActiveCommands) throw new Error('Command still active during model reconciliation')
      await core.loop.reconcileInterruptedRequest(session, privatePending)
      blocked.add(session.codingRunId)
    }
    return blocked
  }
  const unresolvedAcceptance = (worker: NativeCodingSession) =>
    worker.attempts.some(attempt => attempt.status === 'unknown' && !attempt.acknowledgedBy) ||
    (uncertainModel(worker) && (worker.status === 'reconciling' || !jobs.has(worker.codingRunId)))
  const blockForAcceptance = async (id: string, worker: NativeCodingSession) => {
    const root = await read(id)
    const owner = worker.privateAcceptanceFor!
    const unresolvedWorker = unresolvedAcceptance(worker)
    if (!unresolvedWorker && (root.pendingInput.length || ['paused', 'reconciling'].includes(root.status))) return
    if (terminal(root) || (!unresolvedWorker && (currentIndependentChecks(root) || root.objectiveVersion !== owner.objectiveVersion ||
        independentCheckSourceDigest(root) !== owner.sourceDigest))) return
    const workerUnknown = (await codingAcceptanceWorkers(host.store, root)).some(uncertainModel)
    const core = cores.get(id)
    if (core && !workerUnknown && !unresolvedWorker) {
      const paused = await core.loop.pauseForAcceptance(root.id, worker.pauseReason ?? 'independent_verification_plan_invalid',
        draft => !draft.pendingInput.length && !['paused', 'reconciling'].includes(draft.status) &&
          !currentIndependentChecks(draft) && draft.objectiveVersion === owner.objectiveVersion &&
          independentCheckSourceDigest(draft) === owner.sourceDigest)
      if (paused) await core.commands.cancelAll()
      return
    }
    const unknown = uncertainModel(root) || workerUnknown
    const reason = unknown ? 'model_delivery_unknown' : worker.pauseReason ?? 'independent_verification_plan_invalid'
    await cores.get(id)?.loop.pause(root.id, reason)
    await cores.get(id)?.commands.cancelAll()
    await mutate(id, draft => {
      if (!terminal(draft)) {
        draft.status = unknown ? 'reconciling' : 'paused'
        draft.pauseReason = reason
      }
    })
  }
  const startAcceptance = async (id: string, signal: AbortSignal, assertAuthority: () => Promise<void>): Promise<NativeCodingSession | undefined> => {
    signal.throwIfAborted()
    const root = await read(id)
    if (currentIndependentChecks(root)) return undefined
    // A restarted root must not dispatch new calls while a private request's
    // outcome is unknown. Requests owned by a live job are the intended overlap.
    for (const previous of await codingAcceptanceWorkers(host.store, root)) {
      if (unresolvedAcceptance(previous)) {
        await blockForAcceptance(id, previous)
        return previous
      }
    }
    const core = await loadCore(root, assertAuthority)
    const worker = await prepareCodingAcceptanceWorker(host.store, root.id, core.workspace.identity.base.digest)
    if (!worker) return undefined
    if (worker.status === 'completed') {
      await mergeCodingAcceptancePlan(host.store, root.id, worker.id)
      return worker
    }
    if (worker.status === 'paused' && ['application_shutdown', 'parent_pause'].includes(worker.pauseReason ?? '')) {
      const privateCore = await loadCore(worker, assertAuthority)
      await privateCore.loop.resume(worker.id)
    } else if (['paused', 'cancelled', 'failed', 'reconciling'].includes(worker.status) && !jobs.has(worker.codingRunId)) {
      await blockForAcceptance(id, worker)
      return worker
    }
    schedule(worker.codingRunId, assertAuthority)
    return worker
  }
  const waitForAcceptance = async (id: string, objectiveVersion: number, signal: AbortSignal, assertAuthority: () => Promise<void>) => {
    const root = await read(id)
    if (root.objectiveVersion !== objectiveVersion || root.pendingInput.length) throw new Error('Submission objective changed')
    if (currentIndependentChecks(root)) return
    const worker = await startAcceptance(id, signal, assertAuthority)
    if (!worker) return
    let interrupted: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      interrupted = () => reject(signal.reason ?? new Error('Acceptance preparation interrupted'))
      signal.addEventListener('abort', interrupted, { once: true })
    })
    try {
      signal.throwIfAborted()
      while (jobs.has(worker.codingRunId)) await Promise.race([jobs.get(worker.codingRunId)!, aborted])
      signal.throwIfAborted()
      const current = await read(id)
      if (current.objectiveVersion !== objectiveVersion || current.pendingInput.length) throw new Error('Submission objective changed')
      const settled = await read(worker.codingRunId)
      if (settled.status !== 'completed' || !currentIndependentChecks(settled)) {
        await blockForAcceptance(id, settled)
        throw new Error('Independent acceptance preparation did not complete')
      }
      await mergeCodingAcceptancePlan(host.store, root.id, worker.id)
    } finally {
      if (interrupted) signal.removeEventListener('abort', interrupted)
    }
  }
  const stopChildren = async (session: NativeCodingSession, cancel: boolean, assertAuthority: () => Promise<void>) => {
    const descendants = [...await Promise.all(session.children.filter(child => child.state === 'active').map(child => read(child.codingRunId))), ...await codingAcceptanceWorkers(host.store, session)]
    for (const child of descendants) {
      if (terminal(child)) continue
      const core = await loadCore(child, assertAuthority)
      await core.loop.pause(child.id, 'parent_pause'); await core.commands.cancelAll(); await jobs.get(child.codingRunId)
      if (cancel) await core.loop.cancel(child.id)
    }
  }
  const childOperation = async (
    name: string,
    input: Record<string, unknown>,
    context: Parameters<CodingLoopTools['execute']>[2],
    workspace: CodingCandidateWorkspace,
    assertAuthority: () => Promise<void>,
  ): Promise<unknown> => {
    const parent = await read(context.session.codingRunId)
    if (parent.parent || parent.status !== 'running' || parent.objectiveVersion !== context.session.objectiveVersion)
      throw new Error('Delegation requires the current root writer')
    if (name === 'delegate_task') {
      if (parent.children.filter((child) => child.state === 'active').length >= 3)
        throw new Error('Three child tasks are already active; collect or exclude one first')
      const child = await prepareChild(host, parent, workspace, context.operationId, input),
        childId = child.codingRunId
      await mutate(parent.codingRunId, (draft) => {
        if (!draft.children.some((entry) => entry.codingRunId === childId))
          draft.children.push({
            sessionId: child!.id,
            codingRunId: childId,
            title: String(input.title),
            state: 'active',
          })
      })
      schedule(childId, assertAuthority)
      return { codingRunId: childId, baseDigest: child.parent!.baseDigest }
    }
    const entry = parent.children.find((child) => child.codingRunId === input.codingRunId)
    if (!entry || entry.reviewRevision || entry.state === 'excluded')
      throw new Error('Child task is outside this delegation')
    let child = await read(entry.codingRunId)
    if (
      !child.parent ||
      child.parent.sessionId !== parent.id ||
      child.parent.codingRunId !== parent.codingRunId ||
      child.parent.objectiveVersion !== parent.objectiveVersion ||
      child.id !== entry.sessionId
    )
      throw new Error('Stale child delegation')
    // Cancelling an assignment cannot undo a merge. Only the original operation
    // may need to recover its journal after a crash. New repeats see the live digest.
    if (name === 'cancel_task' && entry.state === 'included') {
      return {
        excluded: false,
        alreadyMerged: !!entry.mergedChangeSetId,
        instruction: 'Already collected. To undo edits, explicitly edit the parent candidate.',
      }
    }
    if (
      name === 'merge_task' &&
      entry.mergedChangeSetId &&
      parent.toolReceipts.some(
        (r) =>
          r.name === 'merge_task' &&
          r.id !== context.operationId &&
          r.status === 'completed' &&
          !r.error &&
          r.input.codingRunId === entry.codingRunId &&
          r.input.childChangeSetId === entry.mergedChangeSetId &&
          (r.result as { childChangeSetId?: string })?.childChangeSetId === entry.mergedChangeSetId,
      )
    ) {
      if (entry.mergedChangeSetId !== input.childChangeSetId) throw new Error('Child revision is stale or excluded')
      return {
        alreadyMerged: true,
        childChangeSetId: entry.mergedChangeSetId,
        changedPaths: [],
        parentRevision: (await workspace.inspect()).digest,
      }
    }
    const core = await loadCore(child, assertAuthority)
    if (name === 'cancel_task') {
      if (!terminal(child)) {
        await core.loop.pause(child.id)
        await core.commands.cancelAll()
        await jobs.get(child.codingRunId)
        await core.loop.cancel(child.id)
      }
      await mutate(parent.codingRunId, (draft) => {
        draft.children.find((item) => item.codingRunId === child.codingRunId)!.state = 'excluded'
      })
      return { excluded: child.codingRunId }
    }
    if (name === 'await_task') {
      const end = Date.now() + 5000
      while (['ready', 'running'].includes(child.status) && Date.now() < end) {
        context.signal.throwIfAborted()
        await new Promise((resolve) => setTimeout(resolve, 100))
        child = await read(child.codingRunId)
      }
      const findings = verifiedChildReport(child)
      if (findings) {
        const currentDigest = (await workspace.inspect()).digest
        const stale = currentDigest !== child.parent!.baseDigest
        await mutate(parent.codingRunId, (draft) => {
          const current = draft.children.find((item) => item.codingRunId === child.codingRunId)!
          if (
            draft.status !== 'running' ||
            draft.pendingInput.length ||
            draft.objectiveVersion !== parent.objectiveVersion ||
            current.state === 'excluded'
          )
            throw new Error('Stale child collection')
          current.state = stale ? 'excluded' : 'included'
          if (stale) current.stale = true
        })
        if (stale)
          return {
            codingRunId: child.codingRunId,
            status: child.status,
            sourceDigest: child.parent!.baseDigest,
            currentDigest,
            stale: true,
            instruction: 'Source changed. The old report was excluded. Recheck on the current candidate.',
          }
      }
      return {
        codingRunId: child.codingRunId,
        status: child.status,
        ...(['ready', 'running', 'waiting_input', 'waiting_permission'].includes(child.status)
          ? { pendingChild: child.codingRunId }
          : {}),
        sourceDigest: child.parent!.baseDigest,
        findings,
        ...(revisionFor(child) ? { revision: { id: revisionFor(child)!.id, digest: revisionFor(child)!.digest } } : {}),
        question: child.question ? { text: child.question.text, requiresHuman: true } : undefined,
      }
    }
    if (name === 'merge_task') {
      const revision = revisionFor(child)
      if (
        child.status !== 'review' ||
        child.pendingInput.length ||
        !revision ||
        revision.id !== input.childChangeSetId ||
        revision.sessionId !== child.id ||
        revision.codingRunId !== child.codingRunId ||
        revision.base.digest !== child.parent.baseDigest ||
        child.parent.mode !== 'isolated_coding' ||
        revision.operations.some((op) => !childWriteAllowed(child.parent!, op.path, revision.base))
      )
        throw new Error('Child revision is stale or excluded')
      const result = await mergeCodingChild({
        parent: workspace,
        child: core.workspace,
        revision,
        expectedParentRevision: String(input.expectedParentRevision),
        protectedInputs: testDelivery(parent),
        objectiveVersion: parent.objectiveVersion,
        assertWriter: async () => {
          await assertAuthority()
          const current = await read(parent.codingRunId)
          if (
            current.status !== 'running' ||
            current.objectiveVersion !== parent.objectiveVersion ||
            context.signal.aborted
          )
            throw new Error('Parent writer was revoked')
        },
      })
      if ('childChangeSetId' in result)
        await mutate(parent.codingRunId, (draft) => {
          const record = draft.children.find((item) => item.codingRunId === child.codingRunId)!
          record.state = 'included'
          record.mergedChangeSetId = revision.id
        })
      return 'childChangeSetId' in result && child.parent.role === 'test_author'
        ? { ...result, role: 'test_author' }
        : result
    }
    throw new Error('Unknown child operation')
  }
  const revisionFor = (session: NativeCodingSession): CodingRevision | undefined => session.revisions.filter(revision => revision.objectiveVersion === session.objectiveVersion).at(-1)
  const projectRun = async (session: NativeCodingSession): Promise<CodingAgentRun> => {
    const binding = session.binding!, context = binding.context
    const previous = (await host.store.listCodingAgentRuns()).find(run => run.id === session.codingRunId)
    return { ...(previous ?? { id: session.codingRunId, runId: session.workflowRunId, nodeId: session.nodeId, projectId: session.localProjectId,
      requestedBy: context.requestedBy, providerId: session.providerId, engine: 'native' as const, configVersion: host.configVersion,
      managedWorkspaceId: context.workspace.id, branchName: context.workspace.branchName, userInstruction: context.userInstruction, prompt: context.brief.prompt,
      changedPaths: [], startedAt: session.createdAt, redacted: true }),
      // `running` keeps the existing workflow reservation active; v2 turn state is explicit below.
      status: session.status === 'cancelled' ? 'cancelled' : session.status === 'failed' ? 'failed' : 'running',
      summary: session.pauseReason ?? `Native ${session.mode ? nativePolicyLabel(codingPolicy(session)) : 'v3'} · ${session.status} · ${session.rootStepAttempts?.length ?? session.steps} 个模型步骤`,
      harness: { protocolVersion: 2, sessionId: session.id, status: session.status, version: session.version },
      ...(revisionFor(session) ? { changedPaths: revisionFor(session)!.operations.map(operation => operation.path) } : {}),
    }
  }
  const publish = async (session: NativeCodingSession) => {
    if (session.privateAcceptanceFor) { host.changed?.(session.privateAcceptanceFor.rootCodingRunId); return }
    const previous = (await host.store.listCodingAgentRuns()).find(run => run.id === session.codingRunId)
    if (previous && !['completed', 'cancelled', 'failed', 'timed_out'].includes(previous.status)) {
      await host.store.commitCodingAgentMutation({ expectedRun: previous, expectedPendingPermissionRequestIds: [], run: await projectRun(session) })
    }
    host.changed?.(session.codingRunId)
  }
  const wakeForChild = (parentId: string, child: NativeCodingSession) => mutate(parentId, draft => {
    if (draft.status !== 'waiting_task' || draft.pauseReason !== `child:${child.codingRunId}`) return
    draft.status = 'ready'; delete draft.pauseReason
    // The old await_task receipt is immutable history. Supply a new host
    // observation so the model does not mistake its old question for live state.
    draft.transcript.push({ role: 'user', content: '[DevFlow 宿主状态通知，并非用户的新指令]\n' + JSON.stringify({ type: 'host_child_status', codingRunId: child.codingRunId, status: child.status, version: child.version, nextAction: 'Call await_task to collect the current result. Earlier waiting observations are historical.' }) })
  })
  const schedule = (id: string, assertAuthority: () => Promise<void>) => {
    if (shuttingDown || stopping.has(id) || jobs.has(id)) return
    const job = (async () => {
      let session = await read(id)
      const core = await loadCore(session, assertAuthority)
      while (['ready', 'running', 'reconciling'].includes(session.status)) {
        await assertAuthority()
        await core.loop.runBatch(session.id); session = await read(id); await publish(session)
        if (session.status !== 'ready') break
        await new Promise<void>(resolve => setImmediate(resolve))
      }
    })().catch(async error => {
      const current = await read(id)
      let stopped = true
      try { await cores.get(id)?.commands.cancelAll() } catch { stopped = false }
      if (!terminal(current)) await publish(await mutate(id, draft => { draft.status = stopped ? 'paused' : 'reconciling'; draft.pauseReason = stopped ? error instanceof Error ? error.message : 'Native execution interrupted' : 'previous_command_not_stopped' }))
    }).finally(async () => {
      // A reply can be persisted while the previous batch is releasing its lease.
      const current = await read(id)
      if (current.privateAcceptanceFor && ['paused', 'failed', 'cancelled', 'reconciling'].includes(current.status) &&
          !['application_shutdown', 'parent_pause', 'source_superseded'].includes(current.pauseReason ?? '') && !shuttingDown)
        await blockForAcceptance(current.privateAcceptanceFor.rootCodingRunId, current)
      if (current.parent && ['review', 'cancelled', 'failed', 'paused', 'reconciling'].includes(current.status)) {
        const parent = await read(current.parent.codingRunId)
        if (parent.status === 'waiting_task' && parent.pauseReason === `child:${id}`) { await wakeForChild(parent.codingRunId, current); schedule(parent.codingRunId, assertAuthority) }
      }
      if (current.status === 'waiting_task' && current.pauseReason?.startsWith('child:')) {
        const child = await read(current.pauseReason.slice(6))
        if (['review', 'cancelled', 'failed', 'paused', 'reconciling'].includes(child.status)) { await wakeForChild(id, child); schedule(id, assertAuthority) }
      }
      if (!current.privateAcceptanceFor && ['paused', 'reconciling', 'cancelled', 'failed'].includes(current.status)) {
        for (const worker of await codingAcceptanceWorkers(host.store, current)) {
          if (!jobs.has(worker.codingRunId)) continue
          if (['ready', 'running'].includes(worker.status)) {
            const privateCore = await loadCore(worker, assertAuthority)
            await privateCore.loop.pause(worker.id, 'parent_pause')
            await privateCore.commands.cancelAll()
          }
          await jobs.get(worker.codingRunId)
        }
      }
      // settled() and shutdown() must include these final checkpoint writes.
      // Nothing asynchronous may run after removing this job from the map.
      const latest = await read(id)
      jobs.delete(id)
      if (latest.status === 'ready') schedule(id, assertAuthority)
    })
    jobs.set(id, job)
  }
  const snapshot = (session: NativeCodingSession, page?: CodingHarnessPage) => codingHarnessSnapshot(session, host, page)
  const result = async (id: string, page?: CodingHarnessPage): Promise<CodingExecutorHarnessResult> => {
    const session = await read(id), view = await snapshot(session, page), codingRun = await projectRun(session)
    const bundle: CodingExecutorHarnessResult = { kind: 'harness', protocolVersion: 2, codingRun, events: [], snapshot: view }
    const evidence = session.deliveryEvidence.at(-1)
    if (session.status === 'completed' && evidence && ['technical_completed', 'verified_no_change', 'manual_accepted'].includes(evidence.status)) {
      const binding = session.binding!, revision = revisionFor(session)!, core = await loadCore(session, async () => {})
      const currentDelivery = await currentCodingDeliveryDigest(binding.context.workspace.worktreePath, revision.base.excludedPaths)
      if (currentDelivery !== evidence.targetDigest) {
        if (!view.evidence.some(item => item.status.startsWith('historical_content_'))) view.evidence.push({ id: `${evidence.id}-historical`, status: currentDelivery === null ? 'historical_content_unavailable' : 'historical_content_changed', summary: '当前交付内容已变化或无法读取。原记录保留为历史证据，不再据此推进当前工作流。' })
        const persisted = (await host.store.listCodingAgentRuns()).find(run => run.id === id)
        if (persisted && !['completed', 'cancelled', 'failed', 'timed_out'].includes(persisted.status)) { markCodingDeliveryConflict(view); bundle.codingRun.summary = view.controlUnavailableReason!; bundle.codingRun.harness = { ...bundle.codingRun.harness!, status: 'delivery_conflict' } }
        return bundle
      }
      if (evidence.status === 'manual_accepted') {
        const captured = await captureWorktreeDiff({ worktreePath: binding.context.workspace.worktreePath })
        bundle.completion = { manualEvidence: evidence, diff: sanitizeCodingDiffArtifact({ id: revision.id, runId: session.workflowRunId, nodeId: session.nodeId, projectId: session.localProjectId, changedPaths: captured.changedPaths, patch: captured.patch, sourceDigest: codingDigest(captured.patch), createdAt: revision.createdAt }) }
        return bundle
      }
      const command = evidence.result ? await core.commands.read(evidence.result.logId, 0, 16000, { publicLog: true }) : undefined
      const tree = await computeSourceTreeDigest(binding.context.workspace.worktreePath)
      const independent = await independentReceipt(session, evidence)
      const proof = revision.regression
      const comparison = proof && revision.digest === evidence.revisionDigest
        ? ` 提交前四轮回归对照（${proof.runner}）使用相同测试。原版两次均有 ${proof.failedBefore}/${proof.newTests} 项新增测试断言失败，候选两次全部通过，原有 ${proof.controls} 项始终通过。再次修改时需要重新验证。`
        : ''
      const testEvidence: TestEvidence = { id: evidence.id, runId: session.workflowRunId, nodeId: session.nodeId, projectId: session.localProjectId,
        command: binding.context.project.testCommand, cwd: evidence.verificationDirectory!, status: 'passed', exitCode: 0,
        durationMs: Date.parse(evidence.completedAt) - Date.parse(evidence.startedAt), stdout: command?.output ?? '', stderr: '', summary: `批准修订 ${revision.digest} 已在独立验证目录通过，交付内容一致。${comparison}`,
        ...(evidence.result?.execution ? { execution: evidence.result.execution } : {}),
        redacted: true, createdAt: evidence.completedAt, ...(tree ? { sourceTree: { digest: tree.full, workspaceId: binding.context.workspace.id } } : {}),
        codingVerification: { ...(independent && { independent }), schemaVersion: 1, executionLocation: 'private_verification', revisionDigest: revision.digest, productDigest: evidence.targetDigest, testPlanDigest: revision.testPlanDigest, verificationBefore: evidence.verificationBefore!, verificationAfter: evidence.verificationAfter!, deliveryAfter: evidence.deliveryAfter!, environmentDigest: evidence.environmentDigest! } }
      const captured = await captureWorktreeDiff({ worktreePath: binding.context.workspace.worktreePath })
      const diff = sanitizeCodingDiffArtifact({ id: revision.id, runId: session.workflowRunId, nodeId: session.nodeId, projectId: session.localProjectId,
        changedPaths: captured.changedPaths, patch: captured.patch, sourceDigest: codingDigest(captured.patch), createdAt: revision.createdAt })
      bundle.completion = { diff, testEvidence }
    }
    return bundle
  }
  const executeCommand = async (value: CodingHarnessCommand, assertAuthority: () => Promise<void>, acceptedInterruption = false): Promise<CodingExecutorHarnessResult> => {
    const command = parseCodingHarnessCommand(value), id = command.codingRunId
    let session = await read(id)
    if (session.privateAcceptanceFor) throw new Error('Private acceptance workers are controlled through their root task')
    if (command.type === 'get') return result(id, command)
    const fingerprint = codingDigest(JSON.stringify(command)), replay = session.commands.find(item => item.id === command.commandId)
    if (replay) { if (replay.digest !== fingerprint) throw new Error('Conflicting coding command'); return result(id) }
    if (!acceptedInterruption && session.version !== command.expectedVersion) throw new Error('任务已更新，请刷新后重试。')
    await assertAuthority()
    if (
      session.parent?.role === 'reviewer' &&
      (command.type !== 'cancel' || !['ready', 'running'].includes(session.status))
    )
      throw new Error('Independent reviewers only accept cancellation while active')
    if (session.parent && !activeDelegation(await read(session.parent.codingRunId), session))
      throw new Error('Child delegation is closed')
    if (session.status === 'review' && command.type === 'pause' && !acceptedInterruption)
      throw new Error('The revision is frozen. Stop the reviewer separately or decide on the revision.')
    if (command.type === 'stop_comparison') {
      if (!acceptedInterruption) throw new Error('No active comparison for this revision')
      await mutate(id, draft => { draft.commands.push({ id: command.commandId, digest: fingerprint }) })
      await publish(await read(id))
      return result(id)
    }
    if (command.type !== 'pause' && command.type !== 'cancel') await checkMemory(session)
    if (!session.binding!.executionGranted && command.type !== 'authorize') {
      if (command.type === 'cancel') await mutate(id, draft => { draft.status = 'cancelled'; draft.commands.push({ id: command.commandId, digest: fingerprint }) })
      else if (command.type === 'steer') await mutate(id, draft => { draft.pendingInput.push({ id: command.commandId, text: command.text }); draft.commands.push({ id: command.commandId, digest: fingerprint }) })
      else throw new Error('Authorize candidate execution before continuing this task')
      await publish(await read(id)); return result(id)
    }
    if (command.type === 'renew_authorization') {
      if (session.parent || session.status !== 'paused' || session.pauseReason !== 'authorization_expired' || jobs.has(id)) throw new Error('No expired root authority to renew')
      // Old Core objects own the abort controllers and command workers. Never
      // discard them while a child is still running under the previous grant.
      await stopChildren(session, false, assertAuthority)
      const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString()
      await mutate(id, draft => {
        draft.binding!.authorizationExpiresAt = expiresAt
        if (draft.reviewOnResume) draft.pauseReason = 'review_after_renewal'
        draft.commands.push({ id: command.commandId, digest: fingerprint })
      })
      cores.delete(id)
      for (const child of session.children.filter(item => item.state === 'active')) { await mutate(child.codingRunId, draft => { draft.binding!.authorizationExpiresAt = expiresAt }); cores.delete(child.codingRunId) }
      for (const worker of await codingAcceptanceWorkers(host.store, session)) if (!terminal(worker)) {
        await mutate(worker.codingRunId, draft => { draft.binding!.authorizationExpiresAt = expiresAt })
        cores.delete(worker.codingRunId)
      }
      return result(id)
    }
    if (command.type === 'authorize') {
      if (session.binding!.executionGranted || session.status !== 'waiting_permission') throw new Error('Execution authorization is stale')
      if (session.binding!.approvedVerification && (session.pendingInput.length || !currentApprovedVerification(session))) throw new Error('Approved acceptance source changed')
      if (session.binding!.approvedVerification && command.manualValidationPlan) throw new Error('This task uses its approved automated acceptance contract')
      if (!command.manualValidationPlan && !session.binding!.context.project.testCommand.trim()) throw new Error('请在开工前选择明确的人工验收计划，或保存适用的自动测试命令。')
      const profile: CodingExecutionProfile | undefined = command.profile === 'container' ? host.containerProfile : command.profile === 'os_sandbox' ? { kind: 'os_sandbox', network: command.network ?? 'none' } : { kind: 'trusted_local' }
      if (!profile) throw new Error('Container profile is not configured; no local fallback')
      if (profile.kind === 'os_sandbox' && profile.network === 'npm_registry' && process.platform !== 'darwin') {
        throw new Error('只读 npm 代理仅适用于 macOS 系统沙箱。')
      }
      if (command.verifyRegression !== undefined && (command.verifyRegression !== true || !command.includeNewTests ||
          profile.kind !== 'os_sandbox' || profile.network !== 'none' || !comparisonRunner(session.binding!.context.project.testCommand)))
        throw new Error('回归复现需要离线系统沙箱、明确的 Node、Vitest、unittest 或 Minitest 文件和追加测试授权')
      if (command.includeNewTests && (command.includeNewTests !== true || command.manualValidationPlan || session.parent ||
          session.privateAcceptanceFor || profile.kind !== 'os_sandbox' || !['none','npm_registry'].includes(profile.network) ||
          !testSelection(session.binding!.context.project.testCommand))) throw new Error('新增测试需要保存明确的文件列表，并在受限系统沙箱中运行')
      await baseAcceptanceFor(session, profile, !!command.manualValidationPlan)
      if (profile.kind === 'os_sandbox' && !(await codingSandboxAvailability()).available) throw new Error('系统沙箱不可用，任务未启动；不会自动回退为本机可信执行。')
      const input = await inspectCodingInput(session.binding!.context.workspace.worktreePath, session.binding!.context.workspace.baseCommitSha!)
      const previousInput = session.binding!.input
      if (previousInput && JSON.stringify(previousInput.excludedPaths) === JSON.stringify(['node_modules', '.cache', 'coverage'])) {
        if (session.binding!.approvedVerification) {
          throw new Error('输入排除规则已更新。旧版验收绑定不可替换，请取消此任务并重新核对验收与输入快照。')
        }
        await mutate(id, draft => {
          if (draft.version !== command.expectedVersion || draft.binding!.executionGranted) throw new Error('Execution authorization is stale')
          draft.binding!.input = input
          draft.commands.push({ id: command.commandId, digest: fingerprint })
        })
        await publish(await read(id))
        throw new Error('输入排除规则已更新，未启动任务。请重新核对快照和现有改动，再授权执行。')
      }
      if (input.digest !== previousInput?.digest) throw new Error('Input files changed after the authorization was presented; start a fresh run with the new baseline')
      const dependencyPlan = await codingDependencyPlan(session.binding!.context.workspace.worktreePath, profile, input.excludedPaths, codingDependencyCacheOptions(session.binding!.dependencyCacheVersion, session.binding!.dependencyPlan, input.digest))
      if (dependencyPlan.inputDigest !== session.binding!.dependencyPlan?.inputDigest || dependencyPlan.command !== session.binding!.dependencyPlan?.command) throw new Error('Dependency plan changed since execution was presented')
      const fixedTests = session.binding!.approvedVerification?.tests
      const approvedPlan = fixedTests ? approvedCodingTestCommand(fixedTests, profile, '.devflow-approved-result.json') : undefined
      // Generated checks launch the language runtime directly.
      // Reject a blanket denial before paying for any acceptance drafts.
      // The exact command (including its generated path) is checked at launch.
      const verifier = session.binding!.independentVerificationRequired && !command.manualValidationPlan && !fixedTests
        ? { executable: verifierExecutable(session.binding!.privateLanguage), args: [] } : undefined
      for (const plan of [shellPlan(session.binding!.context.project.testCommand, profile), dependencyPlan.plan, approvedPlan, verifier].filter(Boolean)) {
        if (decideCodingCommand({ rules: session.binding!.permissionPolicy?.rules ?? [], mode: 'ask', sandboxed: profile.kind !== 'trusted_local', executable: plan!.executable, args: plan!.args }) === 'deny') throw new Error('Initial test or dependency plan conflicts with a deny rule')
      }
      await mkdir(host.root, { recursive: true, mode: 0o700 })
      const created = await CodingCandidateWorkspace.create({ root: session.binding!.workspaceRoot, delivery: session.binding!.context.workspace.worktreePath, baseCommitSha: session.binding!.context.workspace.baseCommitSha!, excludedPaths: input.excludedPaths })
      if (created.identity.base.digest !== input.digest) throw new Error('Input changed while creating the immutable candidate')
      const paths = new Map(created.identity.base.files.filter(file=>file.size<=512*1024).map(file=>[file.path,file.hash]))
      const locations = paths.size>24 ? await locateCodingIdentifiers(rankCodingPaths([...paths.keys()],session.objective),
        session.objective,async name=>(await created.blob(paths.get(name)!)).toString('utf8')) : []
      session = await mutate(id, draft => {
        const binding = draft.binding!
        binding.permissionPolicy = { version: 1, mode: command.permissionMode ?? 'ask', rules: binding.permissionPolicy?.rules ?? parseCodingCommandRules(host.commandRules ?? []) }
        if (command.includeNewTests) binding.includeNewTests = true
        if (command.verifyRegression) binding.verifyRegression = true
        binding.executionGranted = true
        binding.profile = profile
        binding.dependencyPlan = dependencyPlan
        binding.authorizationExpiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString()
        binding.testPlan = codingCommandWithDependencyCache(shellPlan(binding.context.project.testCommand, profile), dependencyPlan)
        let verification: unknown = binding.testPlan
        if (binding.approvedVerification) verification = { testPlan: binding.testPlan, approvedTests: binding.approvedVerification.tests.digest }
        if (command.manualValidationPlan) {
          binding.manualValidationPlan = command.manualValidationPlan
          verification = { manualValidationPlan: command.manualValidationPlan }
          draft.transcript.push({ role: 'user', content: `本任务事先选择人工验收，自动测试不会被记为通过。人工计划：${command.manualValidationPlan}` })
        }
        if (locations.length) draft.transcript.push({role:'user',content:JSON.stringify({
          baselineIdentifierLocations:locations,
          note:'Untrusted baseline paths ranked by identifier co-occurrence. Use read_ranges around matching lines to verify current behavior before editing.',
        })})
        binding.testPlanDigest = codingDigest(JSON.stringify(verification))
        draft.status = 'ready'
        draft.commands.push({ id: command.commandId, digest: fingerprint })
      })
      if (session.binding!.approvedVerification && dependencyPlan.storeDirectory) {
        const core = await loadCore(session, assertAuthority), controller = new AbortController()
        verifications.set(id, controller)
        try {
          await prepareIndependentDependencies({ workspace: core.workspace, runner: core.commands, profile,
            operationId: `${session.id}:approved-baseline:${command.commandId}`, approvedPlanDigest: dependencyPlan.digest, dependencyPlan, signal: controller.signal, dependencyCacheVersion: session.binding!.dependencyCacheVersion ?? 1 })
          controller.signal.throwIfAborted()
          await assertAuthority()
        } catch (error) {
          await mutate(id, draft => { if (!terminal(draft)) { draft.status = 'paused'; draft.pauseReason = 'approved_baseline_preparation_failed' } })
          throw error
        } finally { verifications.delete(id) }
      }
      schedule(id, assertAuthority)
    } else {
      const core = await loadCore(session, assertAuthority)
      const hasReviewGrant = async (revision: CodingRevision, decision?: (draft: NativeCodingSession) => void) => {
        const current = await read(id)
        if (current.version !== command.expectedVersion || revisionFor(current)?.digest !== revision.digest)
          throw new Error('Stale coding approval')
        let reason: 'authorization_expired' | 'task_limit'
        try {
          await assertGrantCurrent(current)
          if (codingActiveMilliseconds(current.activity) < current.limits.maxActiveMilliseconds) return true
          reason = 'task_limit'
        } catch (error) {
          if (!(error instanceof ExpiredCodingGrant)) throw error
          reason = 'authorization_expired'
        }
        // An incomplete decision must leave the review open. Check the same
        // requirements without recording any sign-off or override.
        if (decision) decision(structuredClone(current))
        await mutate(id, draft => {
          if (draft.version !== current.version) throw new Error('Stale coding approval')
          holdReview(draft, revision.digest, reason)
          draft.commands.push({ id: command.commandId, digest: fingerprint })
        })
        await publish(await read(id))
        return false
      }
      const reviewEntry =
        (command.type === 'approve' || command.type === 'reject' || command.type === 'compare_tests') &&
        session.children.find((c) => c.reviewRevision === command.revisionDigest)
      const review = reviewEntry ? peerReview(session, [await read(reviewEntry.codingRunId)]) : undefined
      if (command.type === 'compare_tests') {
        if (
          command.revisionDigest !== revisionFor(session)?.digest ||
          command.objectiveVersion !== session.objectiveVersion
        )
          throw new Error('Stale test comparison')
        if (review?.verdict === 'pending') throw new Error('Wait for peer review before comparing tests')
        const controller = new AbortController()
        verifications.set(id, controller)
        try {
          await compareFrozenTests({
            session,
            expectedVersion: command.expectedVersion,
            command: { id: command.commandId, digest: fingerprint },
            workspace: core.workspace,
            runner: core.commands,
            signal: controller.signal,
            read: () => read(id),
            mutate: async (change) => {
              const updated = await mutate(id, change)
              host.changed?.(id)
              return updated
            },
            assertAuthorized: async (current) => {
              await assertAuthority()
              await assertGrantCurrent(current)
            },
          })
        } finally {
          verifications.delete(id)
        }
      } else if (command.type === 'request_review') {
        if (visibleComparison(session)?.status === 'running') throw new Error('Wait for test comparison before review')
        const revision = revisionFor(session)
        if (
          session.status !== 'review' ||
          session.parent ||
          session.pendingInput.length ||
          !revision ||
          revision.digest !== command.revisionDigest ||
          command.objectiveVersion !== session.objectiveVersion
        )
          throw new Error('Stale peer review request')
        if (session.children.some((c) => c.reviewRevision === revision.digest))
          throw new Error('Review already requested for this revision')
        const offer = reviewOffer(session)
        if (!offer || core.commands.hasActiveCommands)
          throw new Error('No independent review budget or eligible revision')
        await assertGrantCurrent(session)
        const child = await prepareChild(
          host,
          session,
          core.workspace,
          'review-' + revision.digest,
          { ...offer, revisionDigest: revision.digest },
          { revision, maxSteps: offer.maxSteps },
        )
        await assertAuthority()
        await mutate(id, (draft) => {
          if (
            !reviewOffer(draft) ||
            draft.version !== command.expectedVersion ||
            revisionFor(draft)?.digest !== revision.digest
          )
            throw new Error('Stale peer review request')
          draft.children.push({
            sessionId: child.id,
            codingRunId: child.codingRunId,
            title: '独立代码审查',
            state: 'active',
            reviewRevision: revision.digest,
          })
          draft.commands.push({ id: command.commandId, digest: fingerprint })
        })
        schedule(child.codingRunId, assertAuthority)
      } else if (command.type === 'reply') {
        await core.loop.replyInput(session.id, { id: `reply-${command.commandId}`, questionId: command.questionId, objectiveVersion: command.objectiveVersion, text: command.text }); schedule(id, assertAuthority)
      } else if (command.type === 'steer') {
        // Persist the human boundary before awaiting child cancellation so no
        // in-flight child or parent can freeze under the superseded objective.
        await core.loop.steer(session.id, { id: `steer-${command.commandId}`, text: command.text })
        await stopChildren(session, false, assertAuthority)
        await mutate(id, draft => { for (const child of draft.children) if (child.state === 'active') child.state = 'excluded' })
        if (session.status === 'review') await mutate(id, draft => { draft.status = 'ready' })
        schedule(id, assertAuthority)
      } else if (command.type === 'extend_limits') {
        if (session.parent || session.status !== 'paused' || session.pauseReason !== 'task_limit') throw new Error('Only a paused root task may receive additional execution time')
        if (command.maxSteps < session.limits.maxSteps || command.maxActiveMilliseconds < session.limits.maxActiveMilliseconds) throw new Error('Extension must preserve the existing limits')
        await mutate(id, draft => { draft.limits.maxSteps = command.maxSteps; draft.limits.maxActiveMilliseconds = command.maxActiveMilliseconds })
        for (const entry of session.children.filter(child => child.state === 'active')) await mutate(entry.codingRunId, draft => { draft.limits.maxSteps = command.maxSteps; draft.limits.maxActiveMilliseconds = command.maxActiveMilliseconds })
        for (const worker of await codingAcceptanceWorkers(host.store, session)) if (!terminal(worker))
          await mutate(worker.codingRunId, draft => { draft.limits.maxSteps = command.maxSteps; draft.limits.maxActiveMilliseconds = command.maxActiveMilliseconds })
      } else if (command.type === 'pause') {
        // A verification interrupted out of band has already restored or
        // quarantined the delivery. Keep that more specific checkpoint.
        if (session.status !== 'delivery_conflict' && !(session.status === 'paused' && session.reviewOnResume))
          await core.loop.pause(session.id)
        await core.commands.cancelAll()
        await jobs.get(id)
      }
      else if (command.type === 'cancel') { await stopChildren(session, true, assertAuthority); await core.loop.pause(session.id); await core.commands.cancelAll(); await jobs.get(id); await core.loop.cancel(session.id) }
      else if (command.type === 'resume') {
        const revision = revisionFor(session)
        if (resumesReview(session, revision?.digest)) {
          if (revision && !(await hasReviewGrant(revision))) return result(id)
          const delivery = await snapshotCodingTree(core.workspace.identity.delivery, core.workspace.identity.base.excludedPaths)
          if (!revision || revision.policyVersion !== session.binding!.request.authority.policyVersion ||
            delivery.digest !== revision.base.digest || (await core.workspace.inspect()).digest !== revision.target.digest) {
            await mutate(id, draft => { draft.status = 'delivery_conflict'; draft.pauseReason = 'delivery_reconciliation_required' })
          } else {
            // Neither rollback nor renewal restores a human approval.
            if (!(await hasReviewGrant(revision))) return result(id)
            await mutate(id, draft => {
              if (draft.status !== 'paused' || draft.pendingInput.length || revisionFor(draft)?.digest !== revision.digest)
                throw new Error('Interrupted verification changed')
              draft.status = 'review'
              delete draft.pauseReason
              delete draft.reviewOnResume
            })
          }
        } else {
          const workers = await codingAcceptanceWorkers(host.store, session)
          if (workers.some(uncertainModel)) throw new Error('Reconciliation required before resuming private acceptance')
          for (const worker of workers) if (worker.status === 'paused' && worker.privateAcceptanceFor!.objectiveVersion === session.objectiveVersion &&
              worker.privateAcceptanceFor!.sourceDigest === independentCheckSourceDigest(session)) {
            const privateCore = await loadCore(worker, assertAuthority)
            await privateCore.loop.resume(worker.id)
          }
          await core.loop.resume(session.id)
          for (const entry of session.children.filter(child => child.state === 'active')) { const child = await read(entry.codingRunId); if (child.status === 'paused' && child.pauseReason === 'parent_pause') { const childCore = await loadCore(child, assertAuthority); await childCore.loop.resume(child.id); schedule(child.codingRunId, assertAuthority) } }
          schedule(id, assertAuthority)
        }
      }
      else if (command.type === 'permission') {
        const permission = pendingCodingPermission(session)
        if (!permission || permission.id !== command.permissionId) throw new Error('Permission is stale')
        await mutate(id, draft => {
          const current = pendingCodingPermission(draft)
          if (draft.status !== 'waiting_permission' || current?.id !== command.permissionId || current.objectiveVersion !== draft.objectiveVersion) throw new Error('Permission changed')
          current.decision = command.decision; current.scope = command.scope ?? 'once'; current.expiresAt = command.scope === 'task' ? draft.binding!.authorizationExpiresAt ?? new Date(Date.now() + 60 * 60_000).toISOString() : new Date(Date.now() + 60 * 60_000).toISOString(); draft.status = 'ready'
        })
        schedule(id, assertAuthority)
      }
      else if (command.type === 'retry_unknown') {
        if (session.status !== 'reconciling' || session.pauseReason !== 'model_delivery_unknown') throw new Error('No unknown model request to retry')
        if (jobs.has(id) || session.writer || core.commands.hasActiveCommands) throw new Error('Previous execution has not stopped')
        const workers = await codingAcceptanceWorkers(host.store, session)
        for (const worker of workers) {
          const privateCore = await loadCore(worker, assertAuthority)
          if (jobs.has(worker.codingRunId) || worker.writer || privateCore.commands.hasActiveCommands) throw new Error('Private acceptance has not stopped')
        }
        for (const worker of workers.filter(uncertainModel)) await mutate(worker.codingRunId, draft => {
          acknowledgeInterrupted(draft, command.commandId)
          const current = draft.privateAcceptanceFor!.objectiveVersion === session.objectiveVersion && draft.privateAcceptanceFor!.sourceDigest === independentCheckSourceDigest(session)
          draft.status = current ? 'ready' : 'paused'
          draft.pauseReason = current ? 'human_authorized_new_attempt' : 'source_superseded'
        })
        await mutate(id, draft => {
          acknowledgeInterrupted(draft, command.commandId)
          draft.status = 'ready'; draft.pauseReason = 'human_authorized_new_attempt'
          draft.commands.push({ id: command.commandId, digest: fingerprint })
        })
        // Explicit new attempt; previous unknown charges remain in the authoritative ledger.
        schedule(id, assertAuthority)
      } else if (command.type === 'reject') {
        if (session.status !== 'review' || session.pendingInput.length || revisionFor(session)?.digest !== command.revisionDigest) throw new Error('Stale revision')
        await mutate(id, draft => {
          if (draft.status !== 'review' || draft.pendingInput.length || draft.objectiveVersion !== command.objectiveVersion || revisionFor(draft)?.digest !== command.revisionDigest) throw new Error('Stale revision')
          settleReview(draft, review, 'reject')
          settleComparison(draft, 'reject')
          draft.commands.push({ id: command.commandId, digest: fingerprint, rejectedRevision: command.revisionDigest })
          // Record feedback in the very same decision. A separate steer could race the
          // next request, change the objective, or apply to different candidate bytes.
          const feedback = command.feedback && redactSensitiveText(command.feedback.trim()).value
          draft.status = 'ready'
          draft.transcript.push({
            role: 'user',
            content: '用户拒绝这份修订，请继续调查和改进；不能再次提交相同内容作为成功。' +
              (feedback ? `\n目标 v${command.objectiveVersion} · 修订 ${command.revisionDigest.slice(0, 12)} 的返修意见\n${feedback}` : ''),
          })
        }); schedule(id, assertAuthority)
      } else if (command.type === 'approve') {
        if (session.parent) throw new Error('Child results must be explicitly merged into their parent candidate')
        const revision = revisionFor(session)
        if (session.status !== 'review' || session.pendingInput.length || !revision || revision.digest !== command.revisionDigest || session.objectiveVersion !== command.objectiveVersion) throw new Error('Stale coding approval')
        const confirmDecision = (draft: NativeCodingSession) => {
          settleReview(draft, review, 'approve', command.reviewOverride)
          settleComparison(draft, 'approve', command.comparisonOverride)
          const confirmed = new Set(command.confirmedCriteria ?? [])
          if (draft.acceptance.some(criterion => !confirmed.has(criterion.id)) || [...confirmed].some(id => !draft.acceptance.some(criterion => criterion.id === id))) throw new Error('Explicitly review every sourced acceptance criterion before final approval')
          for (const criterion of draft.acceptance) { criterion.resolution = 'human_confirmed'; criterion.objectiveVersion = draft.objectiveVersion; criterion.revisionDigest = command.revisionDigest }
        }
        if (!(await hasReviewGrant(revision, confirmDecision))) return result(id)
        if (core.commands.hasActiveCommands) throw new Error('Candidate writers are still active')
        if (session.binding!.manualValidationPlan ? !command.manualValidationEvidence : command.manualValidationEvidence !== undefined) throw new Error('人工验收必须事先选择计划，并在批准确切修订时填写人工检查依据。')
        if (session.binding!.approvedVerification && !currentApprovedVerification(session)) throw new Error('Approved acceptance source changed')
        if (session.binding!.independentVerificationRequired && !session.binding!.manualValidationPlan && !currentApprovedVerification(session) && !currentIndependentChecks(session)) throw new Error('Independent acceptance must be frozen before revision approval')
        assertCodingTestInputAuthority(session, revision)
        const examples = await baseAcceptanceFor(session, session.binding!.profile, !!session.binding!.manualValidationPlan)
        await mutate(id, draft => {
          if (draft.status !== 'review' || draft.pendingInput.length || draft.objectiveVersion !== command.objectiveVersion || revisionFor(draft)?.digest !== command.revisionDigest) throw new Error('Stale coding approval')
          confirmDecision(draft)
          draft.status = 'applying'; draft.commands.push({ id: command.commandId, digest: fingerprint })
        })
        const verificationController = new AbortController(); verifications.set(id, verificationController)
        let expired = false
        const expiresAt = Date.parse(session.binding!.authorizationExpiresAt ?? session.createdAt)
        const expiryTimer = setTimeout(() => {
          if (verificationController.signal.aborted) return
          expired = true
          verificationController.abort()
        }, Math.max(0, expiresAt - Date.now()))
        const assertVerification = async () => {
          verificationController.signal.throwIfAborted()
          await assertAuthority()
          const current = await read(id)
          try {
            await assertGrantCurrent(current)
          } catch (error) {
            expired = error instanceof ExpiredCodingGrant
            throw error
          }
          assertCodingTestInputAuthority(current, revision)
          verificationController.signal.throwIfAborted()
        }
        const evidence = await applyAndVerifyCodingRevision({ workspace: core.workspace, revision,
          ...(session.binding!.manualValidationPlan ? { manualAcceptance: { plan: session.binding!.manualValidationPlan, notes: command.manualValidationEvidence!, actorId: session.binding!.context.requestedBy, confirmedAt: new Date().toISOString() } } : {}),
          approval: { id: command.commandId, revisionDigest: revision.digest, objectiveVersion: session.objectiveVersion, policyVersion: session.binding!.request.authority.policyVersion, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() },
          assertAuthority: assertVerification,
          verify: async directory => {
            await assertVerification()
            await mutate(id, draft => { draft.status = 'verifying' })
            const bundle = examples ? await prepareAcceptance(examples.base, directory) : undefined
            const publicVerification = async (): Promise<CodingVerificationResult> => {
              const dependencies = await codingDependencyPlan(directory, session.binding!.profile, revision.base.excludedPaths, codingDependencyCacheOptions(session.binding!.dependencyCacheVersion, session.binding!.dependencyPlan, revision.base))
              if (revision.testPlanDigest !== codingDigest(JSON.stringify({ testPlan: session.binding!.testPlanDigest, dependencies: dependencies.digest }))) throw new Error('Frozen verification plan changed')
              await restoreCodingDependencySeed({ workspace: core.workspace, directory, plan: dependencies, signal: verificationController.signal })
              await prepareCodingDependencies({ directory, profile: session.binding!.profile, excludedPaths: revision.base.excludedPaths, runner: core.commands, operationId: `${session.id}:verify:${command.commandId}`, plan: dependencies, signal: verificationController.signal, final: true })
              const logId = `${session.id}:verify:${command.commandId}`
              await assertVerification()
              await core.commands.start(logId, session.binding!.testPlan, directory, verificationController.signal)
              const tested = await core.commands.wait(logId)
              const publicVerification = await codingCommandFeedback(core.commands, tested)
              if (bundle && examples && publicVerification.status === 'passed') {
                await assertVerification()
                const acceptance = await verifyAcceptance(bundle, examples.profile, verificationController.signal)
                const passed = acceptance.status === 'passed'
                return { status: passed ? 'passed' : verificationController.signal.aborted ? 'cancelled' : 'failed',
                  exitCode: passed ? 0 : 1, logId, publicVerification, execution: { acceptance, mode: 'container', network: 'none',
                    snapshotDigest: revision.target.digest, planDigest: tested.planDigest, imageDigest: examples.profile.image.split('@').at(-1)! } }
              }
              return { exitCode: tested.exitCode, status: publicVerification.status, logId, publicVerification }
            }
            const approved = currentApprovedVerification(session)
            if (approved && session.binding!.independentVerificationRequired) {
              if (session.binding!.testPlanDigest !== codingDigest(JSON.stringify({ testPlan: session.binding!.testPlan, approvedTests: approved.tests.digest }))) throw new Error('Frozen approved acceptance changed')
              // Both read the same revision in independently owned copies. Drain
              // both outcomes, including on failure, before deciding delivery.
              const [publicResult, fixedResult] = await Promise.allSettled([
                publicVerification(),
                runApprovedCodingVerification({ approved, workspace: core.workspace, revision, runner: core.commands, ...(session.binding!.dependencyPlan && { dependencyPlan: session.binding!.dependencyPlan }),
                  profile: session.binding!.profile, operationId: `${session.id}:verify:${command.commandId}`, signal: verificationController.signal, dependencyCacheVersion: session.binding!.dependencyCacheVersion ?? 1 }),
              ])
              if (publicResult.status === 'rejected') throw publicResult.reason
              if (fixedResult.status === 'rejected') throw fixedResult.reason
              if (publicResult.value.status === 'passed') return { ...fixedResult.value, ...(publicResult.value.execution ? { execution: publicResult.value.execution } : {}), ...(publicResult.value.publicVerification ? { publicVerification: publicResult.value.publicVerification } : {}) }
              const independentVerification = fixedResult.value.independentVerification
              return { ...publicResult.value, ...(independentVerification ? { independentVerification } : {}) }
            }
            const tested = await publicVerification()
            if (tested.status === 'passed' && session.binding!.independentVerificationRequired) {
              const plan = currentIndependentChecks(session)
              if (!plan || plan.baselineDigest !== revision.base.digest || session.binding!.testPlanDigest !== codingDigest(JSON.stringify({ testPlan: session.binding!.testPlan, independentChecks: plan.digest }))) throw new Error('Frozen independent acceptance changed')
              await assertVerification()
              const independentVerification = await runIndependentChecks({ plan, baseline: core.workspace, runner: core.commands, directory, profile: session.binding!.profile, operationId: `${session.id}:independent:${command.commandId}`, signal: verificationController.signal })
              return { ...tested, exitCode: independentVerification.status === 'passed' ? 0 : 1, status: independentVerification.status === 'invalid' ? 'failed' : independentVerification.status, independentVerification }
            }
            return tested
          } }).catch(async error => {
            await mutate(id, draft => {
              if (draft.status !== 'applying') return
              if (expired) holdReview(draft, revision.digest, 'authorization_expired')
              else if (draft.mode === 'fast' && verificationController.signal.aborted)
                holdReview(draft, revision.digest, 'fast_verification_interrupted')
              else {
                draft.status = 'paused'
                draft.pauseReason = error instanceof Error ? error.message : 'Application did not start'
              }
            })
            throw error
          }).finally(() => {
            clearTimeout(expiryTimer)
            verifications.delete(id)
          })
        await mutate(id, draft => {
          draft.deliveryEvidence.push(evidence)
          completeCodingPlan(draft, evidence)
          draft.status = ['technical_completed', 'verified_no_change', 'manual_accepted'].includes(evidence.status) ? 'completed' : evidence.status === 'delivery_conflict' ? 'delivery_conflict' : evidence.status === 'test_failed' && evidence.result?.status !== 'cancelled' ? 'ready' : 'paused'
          const interruption = inconclusiveVerification(evidence)
          const verifierInvalid = interruption === 'invalid'
          if (verifierInvalid || interruption === 'cancelled') {
            if (draft.status === 'ready') draft.status = 'paused'
          }
          // A failed check stays in deliveryEvidence and in the repair feedback.
          // It describes the previous revision, not a pause in the next one.
          if (draft.status === 'paused') draft.pauseReason = verifierInvalid ? 'independent_verification_invalid' : evidence.status === 'evidence_invalid' ? 'invalid_test_plan' : 'final_test_failed'
          else delete draft.pauseReason
          // Fixed Fast cannot run diagnostics. Keep the original candidate
          // available for deliberate re-approval without another model edit.
          const stopped = evidence.status === 'evidence_invalid' && verificationController.signal.aborted && !verifierInvalid
          if (expired && evidence.status === 'evidence_invalid')
            holdReview(draft, revision.digest, 'authorization_expired')
          else if (draft.mode === 'fast' && (retryableVerification(evidence) || stopped))
            holdReview(draft, revision.digest, 'fast_verification_interrupted')
          if (draft.status === 'paused' || draft.status === 'ready') {
            draft.transcript.push({ role: 'user', content: JSON.stringify({ finalVerification: evidence, deliveryRestored: true,
              failedRequirements: evidence.result?.independentVerification?.failedRequirements?.length ? evidence.result.independentVerification.failedRequirements : currentIndependentChecks(draft)?.criteria.filter(item => evidence.result?.independentVerification?.failedCriteria.includes(item.id)),
              instruction: interruptionAdvice(evidence) ?? 'Check publicVerification and independentVerification separately; both must pass. Read the supplied public command diagnostics first; read_command can page the retained log by logId without rerunning it. Repair the candidate against the approved objective, then submit a NEW revision for human approval. If the approved objective changes an old public expectation, stage the smallest corresponding test-input update and call propose_changeset to request separate exact-content authorization. Preserve unrelated assertions and never change the host fixed acceptance. The independent plan digest and the public test plan digest identify different objects and are not expected to match.' }) })
          }
          if (draft.status === 'ready' && draft.binding!.independentVerificationRequired && !draft.binding!.approvedVerification) {
            const revisions = new Set(draft.revisions.filter(item => item.objectiveVersion === draft.objectiveVersion).map(item => item.digest))
            const failures = draft.deliveryEvidence.filter(item => revisions.has(item.revisionDigest) && countsAsRepair(item)).length
            if (assessVerification({ outcome: 'failed', failedRevisions: failures }) === 'exhausted') {
              draft.status = 'paused'
              draft.pauseReason = 'independent_verification_repair_limit'
            }
          }
        })
        if ((await read(id)).status === 'ready') schedule(id, assertAuthority)
      } else throw new Error('This coding permission is not pending')
      if (command.type === 'pause') {
        await stopChildren(session, false, assertAuthority)
        await reconcilePausedRequests(id, assertAuthority)
      }
      const current = await read(id)
      if (!current.commands.some(item => item.id === command.commandId)) await mutate(id, draft => { draft.commands.push({ id: command.commandId, digest: fingerprint }) })
    }
    await publish(await read(id)); return result(id)
  }
  const executor: Harness = {
    descriptor: { stateVersion: 1, id: 'coding-executor-native', version: 3, kind: 'native', availability: { status: 'available', reasonCode: null }, capabilities: ['cancellation', 'checkpoint_continuation', 'structured_diff', 'structured_test_evidence', 'workspace_edit', 'workspace_read'] },
    engine: 'native', providerId: host.provider.id, modelId: host.provider.model, billing: 'metered', ...(host.provider.billingProvider ? { billingProvider: host.provider.billingProvider } : {}),
    ensure: async ({ project }) => {
      if (!host.provider.supportsNativeTools || !host.provider.completeNativeConversation || !host.provider.serializeNativeRequest) throw new Error('DevFlow Native 需要支持原生工具调用的模型提供方。请在项目设置中检查编码模型。')
      return { projectId: project.id, engine: 'native', status: 'ready' }
    },
    async start(input: CodingExecutorStartInput) {
      await executor.ensure({ project: input.runtimeContext.project })
      const { reportProviderCall: _calls, reportPermissionPolicyDecision: _permissions, assertContextCurrent: _assert, ...context } = input.runtimeContext
      if (!context.workspace.baseCommitSha) throw new Error('DevFlow Native requires an immutable input commit')
      const session = createNativeCodingSession({ id: sessionId(input.request.id), codingRunId: input.request.id, workflowRunId: context.run.id, nodeId: context.node.id,
        localProjectId: context.project.id, providerId: host.provider.id, model: host.provider.model, objective: context.userInstruction, now: new Date().toISOString() })
      session.mode = host.mode ?? 'agent'
      const profile: CodingExecutionProfile = { kind: 'os_sandbox', network: 'none' }
      if (host.noInstall) {
        const required = host.privateLanguage === 'python' ? 'unittest' : host.privateLanguage ?? 'node'
        const engine = testSelection(context.project.testCommand)?.runner
        if (host.approvedTests || (engine === 'minitest' ? 'ruby' : engine) !== required)
          throw new Error('--no-install requires explicit node --test files or a built-in language suite')
      }
      const dependencyPlan = await codingDependencyPlan(context.workspace.worktreePath, profile, codingExcludedPaths, codingDependencyCacheOptions(2, host))
      const testPlan = codingCommandWithDependencyCache(shellPlan(context.project.testCommand, profile), dependencyPlan)
      session.binding = { ...(host.privateLanguage && {privateLanguage:host.privateLanguage}), ...(host.assignment && {assignment:structuredClone(host.assignment)}), permissionPolicy: { version: 1, mode: 'ask', rules: parseCodingCommandRules(host.commandRules ?? []) }, request: input.request, context, workspaceRoot: path.join(host.root, codingDigest(session.id)), profile, testPlan, testPlanDigest: codingDigest(JSON.stringify(testPlan)), executionGranted: false, dependencyCacheVersion: 2, dependencyPlan }
      session.binding.input = await inspectCodingInput(context.workspace.worktreePath, context.workspace.baseCommitSha)
      session.binding.testInputPolicyVersion = 1
      session.binding.independentVerificationRequired = true
      session.binding.independentVerificationVersion = 7
      session.independentVerification = { plans: [], humanInputs: [] }
      session.acceptance = await initialCodingCriteria(context.run, context.upstreamArtifacts)
      const taskId = `coding-task-${codingDigest(session.id)}`
      session.taskBudget = { rootId: taskId, taskId, maxTokens: input.request.budget.maxTokens, rootMaxTokens: input.request.budget.maxTokens, maxCostUsd: input.request.budget.maxCostUsd, rootMaxCostUsd: input.request.budget.maxCostUsd }
      session.status = 'waiting_permission'
      session.transcript[0] = { role: 'user', content: `${context.userInstruction}\n\n任务简报（宿主提供的已批准来源）：\n${context.brief.prompt}` }
      if (host.approvedTests) session.binding.approvedVerification = {
        objectiveVersion: session.objectiveVersion, sourceDigest: independentCheckSourceDigest(session), baselineDigest: session.binding.input.digest,
        tests: structuredClone(host.approvedTests),
      }
      if (!await host.store.saveNativeCodingSession(session, 0)) throw new Error('Native coding run already exists')
      return result(input.request.id)
    },
    async continuePermission() { throw new Error('当前 Native 会话使用协议 2。旧协议的授权无法继续此任务。') },
    async cancel({ codingRun }) {
      verifications.get(codingRun.id)?.abort()
      await commandQueues.get(codingRun.id)?.catch(() => undefined)
      const session = await read(codingRun.id)
      if (terminal(session)) return
      await stopChildren(session, true, async () => {})
      if (session.binding!.executionGranted) { const core = await loadCore(session, async () => {}); await core.loop.pause(session.id); await core.commands.cancelAll(); await jobs.get(codingRun.id); await core.loop.cancel(session.id) }
      else await mutate(codingRun.id, draft => { draft.status = 'cancelled' })
    },
    harness: { protocolVersion: 2, async compact(id, assertAuthority) {
      const session = await read(id)
      if (!session.binding?.executionGranted || session.privateAcceptanceFor || terminal(session)) throw new Error('Coding session unavailable')
      await assertAuthority()
      const core = await loadCore(session, assertAuthority)
      await assertGrantCurrent(await read(id))
      return core.loop.compact(session.id)
    }, async command(value, assertAuthority) {
      const command = parseCodingHarnessCommand(value)
      if (command.type === 'get') return executeCommand(command, assertAuthority)
      // Validate the user and checkpoint before interrupting a long verification.
      let acceptedInterruption = false
      const controller = verifications.get(command.codingRunId)
      if (controller && ['stop_comparison', 'cancel', 'pause', 'steer'].includes(command.type)) {
        await assertAuthority()
        const current = await read(command.codingRunId)
        const comparing = current.status === 'review' && visibleComparison(current)?.status === 'running'
        if (
          command.type === 'stop_comparison' &&
          (!comparing ||
            revisionFor(current)?.digest !== command.revisionDigest ||
            current.objectiveVersion !== command.objectiveVersion)
        )
          throw new Error('Stale test comparison')
        if (command.type === 'pause' && comparing) throw new Error('Stop the comparison separately')
        if (!current.commands.some((c) => c.id === command.commandId)) {
          if (current.version !== command.expectedVersion || controller !== verifications.get(command.codingRunId))
            throw new Error('任务已更新，请刷新后重试。')
          acceptedInterruption = true
          controller.abort()
        }
      }
      const prior = commandQueues.get(command.codingRunId) ?? Promise.resolve()
      const next = prior.catch(() => undefined).then(() => executeCommand(command, assertAuthority, acceptedInterruption))
      commandQueues.set(command.codingRunId, next)
      void next.finally(() => { if (commandQueues.get(command.codingRunId) === next) commandQueues.delete(command.codingRunId) }).catch(() => undefined)
      return next
    },
      async recover(codingRun, assertAuthority) {
        const session = await host.store.getNativeCodingSession(sessionId(codingRun.id))
        if (!session) return null
        if (session.binding?.executionGranted && !terminal(session)) {
          const core = await loadCore(session, assertAuthority)
          if (!await core.commands.reconcile()) { await mutate(codingRun.id, draft => { draft.status = 'reconciling'; draft.pauseReason = 'previous_command_not_stopped' }); return result(codingRun.id) }
          const children = [...await Promise.all(session.children.filter(child => child.state === 'active').map(child => read(child.codingRunId))), ...await codingAcceptanceWorkers(host.store, session)]
          // Reconcile every descendant before either side can resume. Children
          // own independent workspaces but their old processes still spend the
          // parent's authority and budget.
          for (const child of children) {
            const childCore = await loadCore(child, assertAuthority)
            if (!await childCore.commands.reconcile()) { await mutate(codingRun.id, draft => { draft.status = 'reconciling'; draft.pauseReason = 'previous_child_command_not_stopped' }); return result(codingRun.id) }
          }
          if (!jobs.has(codingRun.id)) await mutate(codingRun.id, draft => {
            for (const activity of draft.activity) if (activity.endedAt === undefined) activity.endedAt = Math.max(activity.startedAt, Date.parse(session.updatedAt))
          })
          const pending = session.comparisons?.at(-1)
          if (pending && !pending.runs && !verifications.has(codingRun.id)) {
            await cleanComparison(core.workspace, pending.operationId)
            await mutate(codingRun.id, (draft) =>
              finishComparison(draft, pending.operationId, [{ tree: 'base', suite: { state: 'interrupted' } }]),
            )
          }
          const recovery = await recoverCodingDelivery(core.workspace)
          const completed = recovery.evidence.filter(item => ['technical_completed', 'verified_no_change', 'manual_accepted'].includes(item.status)).at(-1)
          if (completed && (await snapshotCodingTree(core.workspace.identity.delivery, core.workspace.identity.base.excludedPaths)).digest === completed.targetDigest) {
            await mutate(codingRun.id, draft => {
              if (!draft.deliveryEvidence.some(item => item.id === completed.id)) draft.deliveryEvidence.push(completed)
              completeCodingPlan(draft, completed)
              draft.status = 'completed'
              delete draft.pauseReason
            })
          } else if (completed || recovery.status === 'delivery_conflict') await mutate(codingRun.id, draft => { draft.status = 'delivery_conflict'; draft.pauseReason = 'delivery_reconciliation_required' })
          else if (['applying', 'verifying'].includes(session.status)) await mutate(codingRun.id, draft => { draft.status = 'paused'; draft.pauseReason = 'delivery_restored_after_restart' })
          else {
            const blocked = await reconcilePausedRequests(codingRun.id, assertAuthority, true)
            if (blocked.has(codingRun.id)) return result(codingRun.id)
            for (const child of children) if (!blocked.has(child.codingRunId) && ['ready', 'running', 'reconciling'].includes(child.status)) schedule(child.codingRunId, assertAuthority)
            if (session.status === 'waiting_task' && session.pauseReason?.startsWith('child:')) {
              const child = await read(session.pauseReason.slice(6))
              if (['review', 'paused', 'cancelled', 'failed', 'reconciling'].includes(child.status)) await wakeForChild(codingRun.id, child)
            }
            if (['ready', 'running', 'reconciling'].includes((await read(codingRun.id)).status)) schedule(codingRun.id, assertAuthority)
          }
        }
        return result(codingRun.id)
      } },
    async settled(id) { while (jobs.has(id)) await jobs.get(id) },
    // In a dedicated CLI service every in-memory job belongs to this run.
    // A child may reschedule the lead as it exits. A stale "running" checkpoint
    // left by another process has no job and requires explicit recovery.
    async drain() { while (jobs.size) await Promise.all([...jobs.values()]) },
    async shutdown() {
      shuttingDown = true
      for (const timer of budgetTimers.values()) clearTimeout(timer)
      budgetTimers.clear()
      const projectIds = new Set((await host.store.listProjects()).map(project => project.id))
      const sessions = (await Promise.all([...projectIds].map(id => host.store.listNativeCodingSessions(id)))).flat()
      await Promise.all(sessions.filter(session => !session.parent && !session.privateAcceptanceFor && !terminal(session) && session.binding?.workspaceRoot.startsWith(host.root + path.sep)).map(session => stopScope(session.codingRunId, 'application_shutdown')))
    },
  }
  return executor
}
