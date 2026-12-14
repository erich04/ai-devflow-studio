import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { supportedLanguage, type PrivateLanguage } from '../electron/harness/interpreter-checks'
import { codingHarnessSnapshot } from '../electron/native-coding-projection'
import {
  createOpenAiCompatibleAgentProvider,
  governAgentProvider,
  type AgentProvider,
  type CodingHarnessSnapshot,
  type CodingHarnessPage,
} from '@ai-devflow/shared'
import { createLocalStore, openNativeSnapshot, type NativeSnapshotReader } from '../electron/local-store'
import { createNativeCodingExecutorV3 } from '../electron/native-coding-harness'
import { assertAssignment, type Assignment } from '../electron/harness/profiles'
import { exportDelivery } from './patch'
import { privateDatabase } from './library'
import { integer, modelOptions, mutation, pinnedImage, text, type Options } from './options'
import { headlessRuntime, startTask } from './workflow'
import { openBudget } from './budget'
import { inspectPinnedTestImage } from '../electron/coding-command-runner'

export type Service = ReturnType<typeof modelOptions> & {
  id: string
  projectId: string
  image?: string
  assignment?: Assignment
  privateLanguage?: PrivateLanguage
  noInstall?: true
}
type Start = { service: Service; task: string; test: string; repository: string }

function providerFor(
  service: Service,
  env: NodeJS.ProcessEnv,
  ledger: ReturnType<typeof openBudget>,
  signal: AbortSignal,
) {
  const local = service.provider === 'local'
  const key = local ? env.DEVFLOW_LOCAL_TOKEN : env.DEVFLOW_DEEPSEEK_API_KEY
  const baseUrl = service.endpoint
  const raw = createOpenAiCompatibleAgentProvider({
    id: service.provider,
    name: 'Headless',
    model: service.model,
    baseUrl,
    apiKey: key || 'local',
    wireProtocol: 'chat_completions',
    structuredRequestTimeoutMs: 180000,
    fetcher: async (url, init) => {
      if (String(url) !== baseUrl + '/chat/completions' || (!local && !key))
        throw new Error('Provider unavailable')
      return fetch(url, {
        ...init,
        redirect: 'error',
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      })
    },
  })
  const capped: AgentProvider = {
    ...raw,
    resolveRequestPolicy: (value) =>
      raw.resolveRequestPolicy!({ ...value, maxOutputTokens: Math.min(16384, value.maxOutputTokens ?? 8192) }),
  }
  return { ...governAgentProvider(capped, service.projectId, ledger), checkpointNativeAdmission: true as const }
}

async function readService(home: string, id: string) {
  const service = JSON.parse(await readFile(join(home, 'run.json'), 'utf8')) as Service
  if (service.id !== id || service.projectId !== 'project-' + id) throw new Error('Invalid run identity')
  if (service.noInstall !== undefined && service.noInstall !== true) throw new Error('Invalid install policy')
  if (service.privateLanguage !== undefined && !supportedLanguage(service.privateLanguage))
    throw new Error('Invalid verification language')
  pinnedImage({ image: service.image })
  if (service.assignment) assertAssignment(service.assignment, 'lead')
  const model = modelOptions({
    provider: service.provider,
    model: service.model,
    'max-calls': String(service.maxCalls),
    ...(service.provider === 'local'
      ? { endpoint: service.endpoint }
      : { 'allow-remote': true, 'max-usd': String(service.maxUsd) }),
  })
  if (model.endpoint !== service.endpoint || model.maxUsd !== service.maxUsd) throw new Error('Changed provider')
  return service
}

function page(options: Options): CodingHarnessPage {
  const position = (key: string) =>
    options[key] === undefined || options[key] === '0' ? 0 : integer(options, key, 100000000)
  const revisionOffset = position('offset')
  if (options.diff === undefined) {
    if (options.revision !== undefined || options.position !== undefined) throw new Error('Invalid --diff')
    return { revisionOffset }
  }
  const revisionDigest = text(options, 'revision', 64)
  if (!/^[a-f0-9]{64}$/u.test(revisionDigest)) throw new Error('Invalid --revision')
  return {
    revisionOffset,
    detail: { kind: 'diff', id: text(options, 'diff', 2048), revisionDigest, offset: position('position') },
  }
}

function container({ image }: Service) {
  return image ? { containerProfile: { kind: 'container' as const, network: 'none' as const, image } } : {}
}

async function locate(
  store: NativeSnapshotReader,
  service: Service,
  options: Options,
  ledger: ReturnType<typeof openBudget>,
) {
  const sessions = await store.listNativeCodingSessions(service.projectId)
  ledger.requireCoverage(sessions.flatMap((session) => session.attempts))
  const root = sessions.find((s) => !s.parent && !s.privateAcceptanceFor)
  if (
    !root?.binding ||
    root.binding.assignment?.digest !== service.assignment?.digest ||
    root.binding.privateLanguage !== service.privateLanguage ||
    root.binding.dependencyPlan?.noInstall !== service.noInstall ||
    root.providerId !== service.provider ||
    root.model !== service.model
  )
    throw new Error('Run identity changed')
  const target = options.child === undefined ? root.codingRunId : text(options, 'child')
  const child = root.children.find((c) => c.codingRunId === target)
  const record =
    target === root.codingRunId ? root : child && (await store.getNativeCodingSession(child.sessionId))
  if (
    !record ||
    record.codingRunId !== target ||
    record.privateAcceptanceFor ||
    (record !== root && record.parent?.sessionId !== root.id)
  )
    throw new Error('No matching task')
  const state = await codingHarnessSnapshot(record, { store, ...container(service) }, page(options))
  return { root, record, state }
}

async function inspect(
  store: NativeSnapshotReader,
  service: Service,
  options: Options,
  ledger: ReturnType<typeof openBudget>,
) {
  const { root, record, state } = await locate(store, service, options, ledger)
  const workspace = root.binding?.context.workspace
  const last = root.deliveryEvidence.at(-1)
  const rootState = root === record ? state : await codingHarnessSnapshot(root, { store, ...container(service) })
  const stale = rootState.evidence.some((item) => item.status.startsWith('historical_content_'))
  const delivery = last && {
    status: last.status,
    revisionDigest: last.revisionDigest,
    publicTest: last.result?.publicVerification,
    independent: last.result?.independentVerification?.status,
    completedAt: last.completedAt,
    historical: stale,
  }
  return {
    id: service.id,
    delivery,
    workspace: workspace?.worktreePath,
    branch: workspace?.branchName,
    usage: ledger.totals(),
    provider: service.provider,
    model: service.model,
    maxCalls: service.maxCalls,
    maxUsd: service.maxUsd,
    ...(service.image && { image: service.image }),
    ...(service.noInstall && { noInstall: true as const }),
    ...(service.privateLanguage && { privateLanguage: service.privateLanguage }),
    ...(service.assignment && {
      selection: {
        agent: service.assignment.profile.name,
        squad: service.assignment.squad?.name,
        digest: service.assignment.digest,
      },
    }),
    ...view(state),
    ...(root !== record && { root: view(rootState) }),
  }
}

const budgetLimits = ({ provider, model, maxCalls, maxUsd, projectId, image }: Service) => ({
  ...(image && { image }),
  provider,
  model,
  maxCalls,
  maxUsd,
  projectId,
})

// Inspect the last published checkpoint even while a writer owns the run.
// No provider client, recovery, scratch cleanup or workflow mutation here.
export async function inspectRun(home: string, id: string, options: Options) {
  const service = await readService(home, id)
  const store = await openNativeSnapshot(join(home, 'studio.sqlite'))
  try {
    const ledger = openBudget(home, budgetLimits(service), 'read')
    try {
      return await inspect(store, service, options, ledger)
    } finally {
      ledger.close()
    }
  } finally {
    store.close()
  }
}

// Export never resumes an agent or changes the record of a run.
export async function exportRunPatch(home: string, id: string, options: Options) {
  const service = await readService(home, id)
  const store = await openNativeSnapshot(join(home, 'studio.sqlite'))
  try {
    const ledger = openBudget(home, budgetLimits(service), 'read')
    try {
      const { root } = await locate(store, service, {}, ledger)
      if (ledger.totals().reserved) throw Error('Unsettled usage')
      return await exportDelivery(
        home,
        root,
        integer(options, 'version', Number.MAX_SAFE_INTEGER),
        text(options, 'revision', 64),
      )
    } finally {
      ledger.close()
    }
  } finally {
    await store.close()
  }
}

// Hold the process lease independently from the budget DB. SQLite releases the
// lease on a crash. Opening a run never silently resumes provider calls.
export async function execute(
  home: string,
  id: string,
  command: string,
  options: Options,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  start?: Start,
) {
  const lock = privateDatabase(home, 'writer.sqlite', start ? 'create' : 'existing')
  try {
    lock.exec('BEGIN EXCLUSIVE')
    const service = start?.service ?? (await readService(home, id))
    if (
      service.provider === 'deepseek' &&
      !['cancel', 'pause', 'reject', 'extend', 'renew'].includes(command) &&
      !env.DEVFLOW_DEEPSEEK_API_KEY
    )
      throw new Error('Remote credential required')
    if (service.noInstall && options.registry) throw new Error('--no-install requires offline execution')
    if (service.privateLanguage && options.registry)
      throw new Error('Interpreter checks require offline isolation')
    if (start && service.image) await inspectPinnedTestImage(service.image, signal)
    if (start) await writeFile(join(home, 'run.json'), JSON.stringify(service), { flag: 'wx', mode: 0o600 })
    const ledger = openBudget(home, budgetLimits(service), start ? 'create' : 'existing')
    try {
      const store = await createLocalStore({ dbPath: join(home, 'studio.sqlite') })
      try {
        const native = createNativeCodingExecutorV3({
          store,
          projectSkillsOnly: true,
          provider: providerFor(service, env, ledger, signal),
          requestLimit: () => ({ maximum: service.maxCalls, used: ledger.totals().calls }),
          acknowledgePendingAdmission: ledger.acknowledgePendingAdmission,
          root: join(home, 'harness'),
          configVersion: 1,
          ...container(service),
          ...(service.assignment && { assignment: service.assignment }),
          ...(service.noInstall && { noInstall: true as const }),
          ...(service.privateLanguage && { privateLanguage: service.privateLanguage }),
        })
        const coding = headlessRuntime(store, home, native, ledger, service.maxUsd)
        let stopping: Promise<void> | undefined
        let active = false
        const stop = () => {
          stopping ??= native.shutdown()
          return stopping
        }
        const interrupt = () => {
          if (active) void stop().catch(() => undefined)
        }
        signal.addEventListener('abort', interrupt, { once: true })
        try {
          signal.throwIfAborted()
          if (start)
            await startTask(store, coding, {
              id,
              projectId: service.projectId,
              repository: start.repository,
              task: start.task,
              test: start.test,
            })
          const selection = start || options.child === undefined ? {} : { child: options.child }
          const { root, state } = await locate(store, service, selection, ledger)
          signal.throwIfAborted()
          if (command === 'recover') {
            if (state.version !== integer(options, 'version', Number.MAX_SAFE_INTEGER))
              throw new Error('Stale recovery')
            active = true
            await coding.recoverCodingAgentRuns((run) => run.id === root.codingRunId)
          } else if (!start || options.execute) {
            const action = start
              ? mutation('authorize', { ...options, version: String(state.version) }, state)
              : mutation(command, { ...options, image: service.image }, state)
            if (!start && action.type === 'authorize' && service.image)
              await inspectPinnedTestImage(service.image, signal)
            active = true
            await coding.codingHarnessCommand(action)
          }
          if (active) {
            await native.drain()
            await stop()
            await coding.codingHarnessCommand({ protocolVersion: 2, type: 'get', codingRunId: root.codingRunId })
          }
          return await inspect(store, service, selection, ledger)
        } finally {
          signal.removeEventListener('abort', interrupt)
          if (active) await stop()
        }
      } finally {
        store.close()
      }
    } finally {
      ledger.close()
    }
  } finally {
    lock.close()
  }
}

function view(snapshot: CodingHarnessSnapshot) {
  const {
    development,
    codingRunId,
    version,
    status,
    pauseReason,
    question,
    permission,
    execution,
    revision,
    revisionPage,
    objectiveVersion,
    steps,
    activeMilliseconds,
    limits,
    independentVerification,
    experience,
    plan,
    children,
    peerReview,
    testComparison,
    cost,
    acceptance,
    evidence,
    reviewOffer,
    comparisonOffer,
    diagnostics,
    detail,
    controlUnavailableReason,
    policy,
  } = snapshot
  return {
    development,
    codingRunId,
    version,
    status,
    pauseReason,
    question,
    permission,
    execution,
    revision,
    revisionPage,
    objectiveVersion,
    steps,
    activeMilliseconds,
    limits,
    independentVerification,
    experience,
    plan,
    children,
    peerReview,
    testComparison,
    cost,
    acceptance,
    evidence,
    reviewOffer,
    comparisonOffer,
    diagnostics,
    detail,
    controlUnavailableReason,
    policy,
  }
}
