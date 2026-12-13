import {
  estimateCodingRuntimeCost,
  modelCallMetadata,
  projectedModelCallCost,
  isActiveCodingAgentRunStatus,
  resolveDevFlowCodingExecutorSelection,
  validateTestCommandSafety,
  type BudgetGuardDecision,
  type CodingExecutorCapability,
  type CodingRuntimeConfiguration,
  type CodingRuntimeReadiness,
  type CodingRuntimeReadinessCheck,
  type RuntimeBudgetPolicy,
} from '@ai-devflow/shared'
import type { CodingExecutor } from './coding-executor.js'
import { isGitRepository } from './coding-runner.js'
import type { LocalStore } from './local-store.js'

export const NATIVE_CODING_MAX_PROVIDER_CALLS = 4
export const NATIVE_CODING_MAX_PROMPT_CHARS = 30_000
// Preserve complete approved stage artifacts, with room left for the native
// request envelope and repository context under the final 30,000-character cap.
export { CODING_BRIEF_MAX_BYTES } from '@ai-devflow/shared'
export const NATIVE_CODING_MAX_OUTPUT_TOKENS = 4_096

/** Only an existing V2 Change Set can be continued. New starts never enter this path. */
export function needsLegacyNativeContinuation(run?: Pick<import('@ai-devflow/shared').CodingAgentRun, 'engine' | 'changeSetId' | 'harness'>): boolean {
  return Boolean(run && run.engine === 'native' && run.changeSetId && !run.harness)
}

export type ResolvedCodingRuntimeSelection =
  | {
      source: 'environment'
      executor: 'compatibility' | 'native-deterministic' | 'native-model'
      providerId?: string
      configVersion: 0
    }
  | {
      source: 'project'
      executor: 'native-model' | 'opencode-http'
      providerId: string
      configVersion: number
      configuration: CodingRuntimeConfiguration
    }
  | {
      source: 'none'
      executor: 'unconfigured'
      configVersion: 0
    }

export async function resolveCodingRuntimeSelection(input: {
  store: Pick<LocalStore, 'getCodingRuntimeConfiguration'>
  projectId: string
  env?: NodeJS.ProcessEnv
}): Promise<ResolvedCodingRuntimeSelection> {
  const env = input.env ?? process.env
  const explicitExecutor = env.DEVFLOW_CODING_EXECUTOR?.trim()
  const explicitEngine = env.DEVFLOW_CODING_ENGINE?.trim()
  if (explicitExecutor || explicitEngine) {
    const selection = resolveDevFlowCodingExecutorSelection(env)
    return selection.executor === 'native-model'
      ? {
          source: 'environment',
          executor: selection.executor,
          providerId: selection.providerId,
          configVersion: 0,
        }
      : {
          source: 'environment',
          executor: selection.executor,
          configVersion: 0,
        }
  }
  const configuration = await input.store.getCodingRuntimeConfiguration(input.projectId)
  return configuration
    ? {
        source: 'project',
        executor: configuration.executor,
        providerId: configuration.providerId,
        configVersion: configuration.version,
        configuration,
      }
    : { source: 'none', executor: 'unconfigured', configVersion: 0 }
}

export function estimateNativeCodingWorstCaseCost(input: {
  runId: string
  nodeId: string
  projectId: string
  requestedBy: string
  providerId: string
  model: string
  billingProvider?: 'deepseek' | 'openai_compatible'
  timestamp: string
  providerCallLimit?: number
}) {
  return estimateCodingRuntimeCost({
    engine: 'native',
    providerId: input.providerId,
    model: input.model,
    ...(input.billingProvider ? { billingProvider: input.billingProvider } : {}),
    prompt: 'x'.repeat(NATIVE_CODING_MAX_PROMPT_CHARS),
    runId: input.runId,
    nodeId: input.nodeId,
    projectId: input.projectId,
    userId: input.requestedBy,
    timestamp: input.timestamp,
    maxOutputTokens: NATIVE_CODING_MAX_OUTPUT_TOKENS,
    providerCallLimit: input.providerCallLimit ?? NATIVE_CODING_MAX_PROVIDER_CALLS,
  })
}

function check(
  checks: CodingRuntimeReadinessCheck[],
  code: CodingRuntimeReadinessCheck['code'],
  ready: boolean,
  message: string,
): void {
  checks.push({ code, status: ready ? 'ready' : 'blocked', message })
}

export async function evaluateCodingRuntimeReadiness(input: {
  store: LocalStore
  selection: ResolvedCodingRuntimeSelection
  executor: CodingExecutor | null
  engineAvailable?: boolean
  opencodeReadiness?: {
    binaryAvailable: boolean
    versionCompatible: boolean
    authAvailable: boolean
    profileAvailable: boolean
    modelAvailable: boolean
  }
  projectId: string
  runId: string
  nodeId: string
  requestedBy: string
  runtimeBudgetApprovalId?: string
  getBudgetPolicy(projectId: string): Promise<RuntimeBudgetPolicy | null>
  evaluateBudget(input: {
    projectId: string
    providerId: string
    projectedCostUsd: number
    approvalId?: string
  }): Promise<BudgetGuardDecision>
  now?: () => string
}): Promise<CodingRuntimeReadiness> {
  const evaluatedAt = (input.now ?? (() => new Date().toISOString()))()
  const checks: CodingRuntimeReadinessCheck[] = []
  const [projects, runs, codingRuns, permissions, pairing, credentials] = await Promise.all([
    input.store.listProjects(),
    input.store.listRuns(),
    input.store.listCodingAgentRuns(),
    input.store.listCodingPermissionRequests(),
    input.store.getDesktopPairingCredential(),
    input.store.listProviderCredentials(),
  ])
  const project = projects.find((candidate) => candidate.id === input.projectId)
  const run = runs.find((candidate) => candidate.id === input.runId)
  const node = run?.nodes.find((candidate) => candidate.id === input.nodeId)
  const workflowReady = Boolean(
    project &&
      run &&
      run.projectId === project.id &&
      run.currentNodeId === node?.id &&
      node.stage === 'build' &&
      (node.kind === 'task' || node.kind === 'agent') &&
      (node.status === 'running' || node.status === 'failed'),
  )
  check(
    checks,
    'wrong_workflow_node',
    workflowReady,
    workflowReady
      ? '当前步骤是可执行的开发实现步骤。'
      : 'Coding Agent 只能从当前的开发实现步骤启动。',
  )

  const gitReady = project ? await isGitRepository(project.path) : false
  check(
    checks,
    'git_unavailable',
    gitReady,
    gitReady ? '本地项目支持 managed worktree。' : '本地项目不是可用的 Git 仓库。',
  )

  const commandSafety = project?.testCommand.trim()
    ? validateTestCommandSafety(project.testCommand)
    : null
  const manualPlanAvailable = input.executor?.descriptor.kind === 'native' && input.executor.descriptor.version === 3
  const testReady = Boolean(commandSafety && commandSafety.level !== 'blocked') || (manualPlanAvailable && !project?.testCommand.trim())
  check(
    checks,
    'test_command_missing',
    testReady,
    testReady ? commandSafety ? '项目已保存安全测试命令。' : '本任务必须在开工前明确人工验收计划；不会记录自动测试通过。' : '请先为本地项目保存可识别的安全测试命令。',
  )

  const configured = input.selection.executor !== 'unconfigured' && input.executor !== null
  const usesOpenCodeProvider = input.selection.executor === 'opencode-http' ||
    input.executor?.descriptor.kind === 'opencode'
  check(
    checks,
    'executor_unconfigured',
    configured,
    configured ? '项目已选择 Coding Agent Executor。' : '请先配置项目执行工具。',
  )

  if (usesOpenCodeProvider) {
    const binaryAvailable = input.opencodeReadiness?.binaryAvailable ?? input.engineAvailable !== false
    const versionCompatible = input.opencodeReadiness?.versionCompatible ?? input.engineAvailable !== false
    check(
      checks,
      'binary_missing',
      binaryAvailable,
      binaryAvailable ? '已由 Electron Main 解析 OpenCode 可执行文件。' : 'Electron Main 未找到已确认的 OpenCode 可执行文件。',
    )
    check(
      checks,
      'version_incompatible',
      versionCompatible,
      versionCompatible
        ? 'OpenCode 版本已通过当前 HTTP contract 验证。'
        : 'OpenCode 版本与当前 DevFlow HTTP contract 不兼容。',
    )
  }

  const engineReady = Boolean(
    configured &&
      input.executor?.engine !== 'not-configured' &&
      input.executor?.descriptor.availability.status === 'available' &&
      input.engineAvailable !== false,
  )
  check(
    checks,
    'engine_unavailable',
    engineReady,
    engineReady
      ? '所选 Coding Engine 可用。'
      : '所选 Coding Engine 不可用；请重新检测或选择其他 Executor。',
  )

  const requiredCapabilities: CodingExecutorCapability[] =
    input.executor?.descriptor.kind === 'opencode'
      ? ['cancellation', 'permission_relay', 'structured_diff', 'workspace_edit', 'workspace_read']
      : ['cancellation', 'structured_diff', 'workspace_edit', 'workspace_read']
  const availableCapabilities = input.executor?.descriptor.capabilities ?? []
  const capabilityReady = Boolean(
    configured && requiredCapabilities.every((capability) => availableCapabilities.includes(capability)),
  )
  check(
    checks,
    'capability_unavailable',
    capabilityReady,
    capabilityReady
      ? '执行工具满足当前运行所需能力。'
      : '执行工具缺少当前运行所需能力。',
  )

  const providerId =
    ('providerId' in input.selection ? input.selection.providerId : undefined) ??
    input.executor?.providerId
  const providerMetadata = providerId
    ? credentials.find((candidate) => candidate.providerId === providerId)
    : undefined
  const providerSecret = providerId
    ? await input.store.getProviderEncryptedSecret(providerId)
    : null
  const opencodeProfileReady = input.opencodeReadiness?.profileAvailable ?? Boolean(providerId)
  const opencodeModelReady = input.opencodeReadiness?.modelAvailable ?? Boolean(input.executor?.modelId)
  const opencodeAuthReady = input.opencodeReadiness?.authAvailable ?? !usesOpenCodeProvider
  if (usesOpenCodeProvider) {
    check(
      checks,
      'auth_unavailable',
      opencodeAuthReady,
      opencodeAuthReady
        ? '所选 Provider 凭据已解析，可用于托管 OpenCode Runtime。'
        : '所选 Provider 缺少可用凭据；不会启动 Provider 调用。',
    )
    check(
      checks,
      'profile_unavailable',
      opencodeProfileReady,
      opencodeProfileReady
        ? '项目已明确选择 OpenCode Provider/profile。'
        : '项目尚未选择 OpenCode Provider/profile。',
    )
    check(
      checks,
      'model_unavailable',
      opencodeModelReady,
      opencodeModelReady ? '项目已明确选择 OpenCode model。' : '项目尚未选择 OpenCode model。',
    )
  }
  const providerReady = Boolean(
    input.selection.executor === 'native-deterministic' ||
      input.selection.executor === 'compatibility' ||
      (usesOpenCodeProvider && providerId && opencodeProfileReady && opencodeModelReady && opencodeAuthReady) ||
      (providerMetadata && providerSecret),
  )
  check(
    checks,
    'provider_unavailable',
    providerReady,
    usesOpenCodeProvider
      ? providerReady
        ? 'OpenCode Provider 与 Model 已由用户确认，所选 Provider 凭据可用。'
        : '项目尚未确认 OpenCode Provider 与 Model。'
      : providerReady
        ? 'DevFlow Native Provider metadata 与本地加密 credential 可用。'
        : '项目所选 DevFlow Native Provider 缺少 metadata 或本地加密 credential。',
  )

  const paired = Boolean(pairing && pairing.localProjectId === input.projectId)
  check(
    checks,
    'team_project_unpaired',
    paired,
    paired ? '本地项目已绑定 Team Project。' : '请先把当前本地项目绑定到 Team Project。',
  )

  const active = codingRuns.find(
    (candidate) =>
      candidate.projectId === input.projectId && isActiveCodingAgentRunStatus(candidate.status),
  )
  check(
    checks,
    'active_run',
    !active,
    active ? `项目已有活动 Coding Run：${active.id}` : '项目当前没有其他活动 Coding Run。',
  )
  const pending = permissions.find(
    (candidate) => candidate.status === 'pending' && candidate.codingRunId === active?.id,
  )
  check(
    checks,
    'permission_pending',
    !pending,
    pending ? `已有待处理修改审批：${pending.id}` : '当前没有遗留的待处理修改审批。',
  )

  let budgetPolicy: RuntimeBudgetPolicy | null = null
  let budgetDecision: BudgetGuardDecision | undefined
  if (paired && project) {
    try {
      budgetPolicy = await input.getBudgetPolicy(project.id)
      check(
        checks,
        'budget_policy_missing',
        Boolean(budgetPolicy),
        budgetPolicy
          ? '项目已显式保存 Runtime Budget Policy。'
          : '请先确认并保存项目 Runtime Budget Policy。',
      )
      if (budgetPolicy && configured && engineReady && capabilityReady && providerReady && providerId && workflowReady) {
        // A bound OpenCode relay must pass the same per-call organization
        // check as native, even when the executor has no final usage receipt
        // and project caps are disabled. Test price availability only here.
        const model = input.executor?.modelId ?? providerMetadata?.model ?? providerId
        const boundRelay = usesOpenCodeProvider && Boolean(providerMetadata && providerSecret)
        const governed = boundRelay || input.executor?.billing === 'metered'
        const billingProvider = input.executor?.billingProvider ?? modelCallMetadata({
          providerId, modelId: model, baseUrl: providerMetadata?.baseUrl || 'https://api.openai.com/v1',
        }).billingProvider ?? 'openai_compatible'
        if (governed && projectedModelCallCost({
          id: 'readiness', projectId: project.id, providerId, model, createdAt: evaluatedAt, billingProvider,
          inputTokens: 1, maxOutputTokens: 1,
        }) === null) {
          check(checks, 'budget_blocked', false, '所选提供方与模型缺少可用计价，团队无法预留额度。请检查模型标识和服务地址，或改选已支持计价的模型。')
        } else if (usesOpenCodeProvider && input.executor?.billing !== 'metered') {
          budgetDecision = {
            status: 'disabled',
            blocksRun: false,
            currentSpendUsd: 0,
            projectedCostUsd: 0,
            reason: boundRelay
              ? 'OpenCode 由团队代理逐次预留额度，实际费用以调用记录为准。'
              : 'OpenCode usage is subscription/opaque; dollar cost is unknown and non-dollar runtime limits apply.',
          }
        } else {
          const estimated = estimateNativeCodingWorstCaseCost({
            runId: input.runId,
            nodeId: input.nodeId,
            projectId: input.projectId,
            requestedBy: input.requestedBy,
            providerId,
            model,
            billingProvider,
            timestamp: evaluatedAt,
          })
          budgetDecision = await input.evaluateBudget({
            projectId: project.id,
            providerId,
            projectedCostUsd: estimated.costUsd,
            ...(input.runtimeBudgetApprovalId
              ? { approvalId: input.runtimeBudgetApprovalId }
              : {}),
          })
        }
        if (budgetDecision) check(checks, 'budget_blocked', !budgetDecision.blocksRun, budgetDecision.reason)
      } else if (budgetPolicy) {
        check(checks, 'budget_not_evaluated', false, '预算策略已读取；执行条件就绪后才评估本次运行额度。')
      }
    } catch {
      check(
        checks,
        budgetPolicy ? 'budget_evaluation_failed' : 'budget_fetch_failed',
        false,
        budgetPolicy ? '预算策略已读取，但本次额度评估未完成；请恢复团队连接后刷新。' : '无法读取 Team Runtime Budget Policy；请检查配对和 API 连接。',
      )
    }
  } else {
    check(
      checks,
      'budget_not_checked',
      false,
      '当前项目尚未配对，暂未读取团队预算策略。',
    )
  }

  return {
    projectId: input.projectId,
    runId: input.runId,
    nodeId: input.nodeId,
    status: checks.every((candidate) => candidate.status === 'ready') ? 'ready' : 'blocked',
    engine:
      input.executor?.engine && input.executor.engine !== 'not-configured'
        ? input.executor.engine
        : 'unconfigured',
    executor: input.selection.executor,
    availability: engineReady ? 'available' : 'unavailable',
    capabilities: availableCapabilities,
    providerRequirement:
      input.selection.executor === 'native-model'
        ? 'saved-provider'
        : usesOpenCodeProvider
          ? 'opencode-provider'
          : 'none',
    ...(providerId ? { providerId } : {}),
    ...(input.selection.configVersion > 0
      ? { configVersion: input.selection.configVersion }
      : {}),
    budgetPolicy,
    ...(budgetDecision ? { budgetDecision } : {}),
    checks,
    evaluatedAt,
  }
}
