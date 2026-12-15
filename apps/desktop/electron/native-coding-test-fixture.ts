import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { buildCodingBrief, createFakeAgentProvider, createWorkflowRunFromRequest, type AgentProvider, type NativeToolCall, type CodingHarnessCommand, type CodingCommandRule } from '@ai-devflow/shared'
import { fixtureCodingApproval } from './native-coding-criteria.fixture'
import { createLocalStore } from './local-store'
import { createNativeCodingHarness } from './native-coding-harness'
import type { ApprovedCodingTests } from './native-coding-approved-verification'

/** Only the model endpoint is replaced. Git, SQLite, tools, processes and approval are real. */
export async function codingHarnessFixture(model: NonNullable<AgentProvider['completeNativeConversation']>, testCommand = 'node -e "process.exit(0)"', providerOverrides: Partial<AgentProvider> = {}, acceptanceModel?: NonNullable<AgentProvider['completeNativeConversation']>, options: { assignment?: import('./harness/profiles').Assignment; onToolStarted?: (name: string) => void; onReceipt?: (receipt: import('./native-coding-session').CodingToolReceipt) => void; mode?: import('@ai-devflow/shared').NativeCodingMode; criteria?: string[]; projectId?: string; plainMemoryText?:boolean; memoryContext?: Array<{ id:string; revision:number; statement:string; citedOnPass?:true }>; omitSampleSource?: boolean; taskTokens?: number; containerImage?: string; commandRules?: CodingCommandRule[]; baselineFiles?: Record<string, string>; userInstruction?: string; approvedTests?: ApprovedCodingTests } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-harness-lifecycle-'))
  const delivery = path.join(root, 'delivery'); await mkdir(delivery)
  if (!options.omitSampleSource) await writeFile(path.join(delivery, 'value.ts'), 'export const value = 1\n')
  await writeFile(path.join(delivery, 'package.json'), '{"private":true}')
  for (const [name, content] of Object.entries(options.baselineFiles ?? {})) {
    const file = path.join(delivery, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, content)
  }
  const git = (args: string[]) => promisify(execFile)('git', args, { cwd: delivery })
  await git(['init', '--quiet']); await git(['add', '.']); await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'base'])
  const store = await createLocalStore({ dbPath: path.join(root, 'local.sqlite') }), now = new Date().toISOString()
  const project = { id: options.projectId ?? 'project', name: 'test', path: delivery, packageManager: 'npm' as const, testCommand, createdAt: now, updatedAt: now }
  await store.upsertProject(project)
  const fixture = createWorkflowRunFromRequest({ runId: 'workflow', title: 'Review', request: options.userInstruction ?? 'Inspect value', projectId: project.id, creatorId: 'user', branchName: 'test', now })
  const { run } = fixture
  const upstreamArtifacts = options.criteria ? await fixtureCodingApproval(fixture, options.criteria) : []
  await store.saveRun(run)
  for (const artifact of upstreamArtifacts) await store.saveArtifact(artifact)
  const node = run.nodes.find(item => item.stage === 'build' && item.kind === 'task')!
  const provider = { ...createFakeAgentProvider(), supportsNativeTools: true, serializeNativeRequest: (input: unknown) => JSON.stringify(input), ...providerOverrides, completeNativeConversation: withFixtureAcceptance(model, acceptanceModel) }
  // Observe persisted receipts outside the store's serialized mutation queue.
  // Reporting a tool request alone would count edits that failed or were denied.
  const startedTools = new Set<string>()
  const recorded = new Set<string>()
  const save: typeof store.saveNativeCodingSession = async (session, version) => {
    const committed = await store.saveNativeCodingSession(session, version)
    if (committed && session.id === 'native-coding') {
      for (const item of session.toolReceipts) {
        if (options.onToolStarted && item.status === 'started' && !startedTools.has(item.id)) {
          startedTools.add(item.id)
          options.onToolStarted(item.name)
        }
        if (item.status !== 'completed' || recorded.has(item.id)) continue
        recorded.add(item.id)
        options.onReceipt?.(item)
      }
    }
    return committed
  }
  const observed = options.onReceipt || options.onToolStarted ? new Proxy(store, {
    get: (target, key) => key === 'saveNativeCodingSession' ? save : Reflect.get(target, key),
  }) : store
  const executor = createNativeCodingHarness({ store: observed, ...(options.assignment && { assignment: options.assignment }), ...(options.mode && { mode: options.mode }), root: path.join(root, 'harness'), configVersion: 1, provider, ...(options.containerImage ? { containerProfile: { kind: 'container' as const, network: 'none' as const, image: options.containerImage } } : {}), ...(options.commandRules ? { commandRules: options.commandRules } : {}), ...(options.approvedTests ? { approvedTests: options.approvedTests } : {}) })
  const workspace = { id: 'workspace', projectId: project.id, codingRunId: 'coding', sourcePath: delivery, worktreePath: delivery, branchName: 'test', baseBranch: 'main', baseCommitSha: (await git(['rev-parse', 'HEAD'])).stdout.trim(), createdAt: now }
  const context = { id: 'coding', run, node, project, workspace, requestedBy: 'user', providerId: provider.id, userInstruction: options.userInstruction ?? 'Inspect value', now, upstreamArtifacts, knowledgeReferences: [], governanceChecks: [], gateDecisions: [], testEvidence: [], brief: buildCodingBrief({ project, executionModel:'native-harness-v3', ...(options.memoryContext && { memoryContext: options.memoryContext }), worktreePath: delivery, branchName: workspace.branchName, run, node, userInstruction: options.userInstruction ?? 'Inspect value', upstreamArtifacts, knowledgeReferences: [], governanceChecks: [], gateDecisions: [], testEvidence: [] }) }
  // A legacy brief has the identical text without per-fact coordinates.
  // Restrict this ablation to fixtures. Runtime memory authority is unchanged.
  if (options.plainMemoryText) delete context.brief.memorySpans
  const started = await executor.start({ request: { stateVersion: 1, id: 'coding', executor: { id: executor.descriptor.id, version: 3 }, scope: { organizationId: null, projectId: null, userId: 'user', sessionId: 'local', localProjectId: project.id, managedWorkspaceId: workspace.id }, authority: { runId: run.id, nodeId: node.id, runVersion: run.version, policyVersion: 1 }, objectiveDigest: 'b'.repeat(64), contextDigest: 'c'.repeat(64), requiredCapabilities: ['workspace_read'], budget: { maxTokens: options.taskTokens ?? 10000, maxCostUsd: 1 }, expectedCheckpointVersion: 0, requestedAt: now, deadline: new Date(Date.now() + 60_000).toISOString() }, runtimeContext: context })
  if (started.kind !== 'harness') throw new Error('Expected harness protocol')
  await store.saveCodingAgentRun(started.codingRun)
  const get = (codingRunId = 'coding') => executor.harness!.command({ protocolVersion: 2, type: 'get', codingRunId }, async () => {})
  const authorize = async (settings: Partial<Pick<Extract<CodingHarnessCommand, { type: 'authorize' }>, 'profile' | 'permissionMode' | 'network' | 'includeNewTests' | 'verifyRegression'>> = {}) => executor.harness!.command({ protocolVersion: 2, type: 'authorize', codingRunId: 'coding', commandId: 'authorize', expectedVersion: (await get()).snapshot.version, profile: 'trusted_local', ...settings }, async () => {})
  return { root, delivery, store, executor, get, authorize, provider, context }
}

export function codingToolReply(id: string, name: string, args: unknown) {
  const toolCalls: NativeToolCall[] = [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
  return { kind: 'tools' as const, toolCalls, assistantMessage: { role: 'assistant' as const, content: null, tool_calls: toolCalls }, usage: { inputTokens: 10, outputTokens: 5 } }
}

/** Existing lifecycle tests use a separate deterministic acceptance-author double.
 * Acceptance behavior tests pass their own author to exercise real failure/repair contracts. */
export function withFixtureAcceptance(model: NonNullable<AgentProvider['completeNativeConversation']>, author?: NonNullable<AgentProvider['completeNativeConversation']>): NonNullable<AgentProvider['completeNativeConversation']> {
  return async request => {
    if (request.nativeOperation?.purpose !== 'coding-acceptance-plan') return model(request)
    if (author) return author(request)
    const input = JSON.parse(request.messages[0]!.content ?? '{}') as { source: { nodeBaseline?: true; criteria: Array<{ id: string }> } }
    return codingToolReply('fixture-acceptance', 'submit_independent_checks', { checks: input.source.criteria.map(item => ({ criterionId: item.id, ...(input.source.nodeBaseline && { baselineExpectation: 'pass' }), body: "const fs = await import('node:fs/promises'); check((await fs.readFile('value.ts', 'utf8')).includes('export const value'));" })) })
  }
}
