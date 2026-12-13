import {watchDockerInstance} from './sandbox/docker-instance'
import {randomUUID} from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'
import { executionIdentifier, type ExecutionJob } from '@ai-devflow/shared'
import { EgressCredentialProxy, validateProviderOrigin, type CredentialStore, type EgressProxyOptions } from './proxy/egress-credential-proxy'
import type { ServiceBrowser } from './runner/service-probe'
import { dockerDelivery } from './runner/docker-delivery'
import { createCloudNativeExecutor, type CloudNativeOptions } from './runner/cloud-native-executor'
import { HttpExecutionJobQueue } from './runner/http-execution-job-queue'
import { JobRunner, type JobRunnerOptions } from './runner/job-runner'
import { DockerSandboxProvider } from './sandbox/docker-sandbox-provider'
import { LocalReadOnlySandboxProvider } from './sandbox/local-readonly-sandbox-provider'
import type { SandboxProvider, SandboxHandle } from './sandbox/sandbox-provider'

export interface CloudWorkerConfig extends Omit<CloudNativeOptions, 'budgetClient' | 'delivery' | 'deliveryHistory'> {
  deliveryRoot?: string
  browserCheck?: ServiceBrowser
  sandboxImage?: string
  /** Enable only with an API configured with the worker budget routes. */
  budgetEnabled?: boolean
  apiBaseUrl: string
  workerToken: string | (() => string | Promise<string>)
  workerId: string
  signingSecret: string | Buffer
  workspaceRoot: string
  sandboxMode: 'docker' | 'local_readonly'
  proxyHost?: string
  proxyPort?: number
  proxyUrl?: string
  internalProxyNetwork?: string
  credentialStore: CredentialStore
  providerOrigins?: EgressProxyOptions['providerOrigins']
  allowTunFakeIp?: boolean
  /** Only available through explicit programmatic configuration. */
  testUpstreamOverrides?: EgressProxyOptions['testUpstreamOverrides']
  standbySandboxes?: number
  maxNativeSlots?: number
  maxCommandSlots?: number
  pollIntervalMs?: number
  leaseDurationMs?: number
  taskTimeoutMs?: number
  onEvent?: JobRunnerOptions['onEvent']
}

export async function startCloudWorkerDaemon(config: CloudWorkerConfig) {
  const { sandboxMode, signingSecret, provider, model, workerId } = config
  executionIdentifier(workerId, 'workerId')
  const token = config.workerToken
  if (Buffer.byteLength(signingSecret) < 32 || (typeof token !== 'function' && !token?.trim()) ||
      !['docker', 'local_readonly'].includes(sandboxMode) || !path.isAbsolute(config.workspaceRoot)) throw new Error('Invalid worker configuration')
  const instanceId = randomUUID()
  const base = await realpath(config.workspaceRoot)
  const root = sandboxMode==='docker'?path.join(base,'worker-'+instanceId):base
  if (config.deliveryRoot && !path.isAbsolute(config.deliveryRoot)) throw new Error('Use an absolute delivery catalog path')
  if (config.sandboxImage && !/^[a-z0-9][a-zA-Z0-9._:/-]*@sha256:[0-9a-f]{64}$/.test(config.sandboxImage))
    throw new Error('Pin the configured sandbox image by digest')
  const catalog = config.deliveryRoot && await realpath(config.deliveryRoot)
  if (catalog && (sandboxMode !== 'docker' || !config.sandboxImage || catalog === base ||
      catalog.startsWith(base + path.sep) || base.startsWith(catalog + path.sep)))
    throw new Error('Delivery requires a separate private catalog and pinned Docker image')
  const queue = new HttpExecutionJobQueue(config.apiBaseUrl, typeof token === 'function' ? token : () => token)
  const native = createCloudNativeExecutor({ provider, model,
    ...(catalog && { deliveryHistory:(job,traceId)=>queue.deliveryHistory(job,traceId),
      delivery: dockerDelivery(catalog, root, config.sandboxImage, config.browserCheck, instanceId) }),
    ...(config.contextTokens !== undefined && { contextTokens: config.contextTokens }),
    ...(config.maxTurns !== undefined && { maxTurns: config.maxTurns }),
    ...(config.maxToolOutputBytes !== undefined && { maxToolOutputBytes: config.maxToolOutputBytes }) })
  const providerSandbox = sandboxMode === 'docker' ? new DockerSandboxProvider({
    // Worker leases start empty. Only verifier inputs use read-only bind mounts.
    ephemeralWorkspace: true, instanceId,
    ...(config.sandboxImage && { image: config.sandboxImage }),
    ...(config.internalProxyNetwork && { internalProxyNetwork: config.internalProxyNetwork }),
  }) : new LocalReadOnlySandboxProvider()
  const override = config.testUpstreamOverrides?.[provider]
  const origin = override ?? config.providerOrigins?.[provider] ?? 'https://api.' + provider + '.com'
  const { host } = validateProviderOrigin(origin, Boolean(override), config.allowTunFakeIp)
  const modelScope = `llm:${provider}` as const
  const workspaceFor = (job: ExecutionJob) => path.join(root, executionIdentifier(job.id, 'jobId') + '-' + job.leaseEpoch, 'workspace')
  const workspaces = new Set<string>()
  const handles = new Map<SandboxHandle, string>()
  async function removeAttempt(lease: string) {
    if (!workspaces.has(lease) || path.dirname(lease) !== root || await realpath(root) !== root)
      throw new Error('Invalid attempt cleanup path')
    await rm(lease, { recursive: true, force: true, maxRetries: 3 })
    workspaces.delete(lease)
  }
  const sandbox: SandboxProvider = {
    kind: providerSandbox.kind,
    supportsFileRead: providerSandbox.kind === 'docker' || providerSandbox.supportsFileRead,
    ...(providerSandbox.kind === 'docker' && { measure: providerSandbox.measure.bind(providerSandbox) }),
    exec: providerSandbox.exec.bind(providerSandbox),
    readFile: providerSandbox.readFile.bind(providerSandbox),
    writeFile: providerSandbox.writeFile.bind(providerSandbox),
    async acquire(options) {
      const dir = options.workspacePath
      const lease = path.dirname(dir)
      if (path.dirname(lease) !== root || path.basename(dir) !== 'workspace' || await realpath(root) !== root)
        throw new Error('Invalid attempt workspace')
      // Exclusive creation prevents adoption or deletion of another process's directory.
      await mkdir(lease, { mode: 0o700 })
      workspaces.add(lease)
      try {
        await mkdir(dir, { mode: 0o700 })
        const handle = await providerSandbox.acquire(options)
        handles.set(handle, lease)
        return handle
      } catch (error) { await removeAttempt(lease); throw error }
    },
    async release(handle) {
      await providerSandbox.release(handle)
      const lease = handles.get(handle)
      handles.delete(handle)
      if (lease) await removeAttempt(lease)
    },
  }
  const proxy = new EgressCredentialProxy({ signingSecret, credentialStore: config.credentialStore,
    ...(config.providerOrigins && { providerOrigins: config.providerOrigins }),
    ...(config.testUpstreamOverrides && { testUpstreamOverrides: config.testUpstreamOverrides, allowLoopbackTestUpstreams: true }),
    allowTunFakeIp: config.allowTunFakeIp === true })
  const address = await proxy.listen(config.proxyPort, config.proxyHost)
  let guard: Awaited<ReturnType<typeof watchDockerInstance>>|undefined
  try {
    const url = new URL(config.proxyUrl ?? address)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/')
      throw new Error('Invalid worker proxy URL')
    if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = url.hostname === '[::]' ? '[::1]' : '127.0.0.1'
    if(sandboxMode==='docker')guard=await watchDockerInstance(base,instanceId)
    const common = { queue, workerId, sandbox, proxyUrl: url.origin, signingSecret, workspaceFor,
      ...(config.leaseDurationMs !== undefined && { leaseDurationMs: config.leaseDurationMs }),
      ...(config.pollIntervalMs !== undefined && { pollIntervalMs: config.pollIntervalMs }),
      ...(config.taskTimeoutMs !== undefined && { taskTimeoutMs: config.taskTimeoutMs }),
      ...(config.onEvent && { onEvent: config.onEvent }) } satisfies Omit<JobRunnerOptions, 'egressFor'>
    const runners = [
      new JobRunner({ ...common, maxConcurrency: config.maxCommandSlots ?? 1, filter: { executorKind: 'command' }, egressFor: () => ({ allowedHosts: [], allowedScopes: [] }) }),
      new JobRunner({ ...common, maxConcurrency: config.maxNativeSlots ?? 1, filter: { executorKind: 'native',
          ...(config.budgetEnabled && {modelCapability:{providerId:provider,model}}), ...(!catalog && {excludeDelivery:true as const}) },
        ...(config.budgetEnabled && { budgetClient: queue.budgetClient }),
        egressFor: () => ({ allowedHosts: [host], allowedScopes: [modelScope] }),
        taskExecutor: async context => (await native(context)).resultSummary }),
    ]
    if (config.standbySandboxes) {
      if (providerSandbox.kind !== 'docker') throw new Error('Only Docker supports standby sandboxes')
      await providerSandbox.prewarm(config.standbySandboxes, url.origin)
    }
    let stopping: Promise<void> | undefined
    function stop() {
      stopping ??= Promise.allSettled([...runners.map(runner => runner.stop()),
        ...(providerSandbox.kind === 'docker' ? [providerSandbox.closePool()] : []),
      ]).then(async shutdown => {
        const releases = await Promise.allSettled([...handles.keys()].map(handle => sandbox.release(handle)))
        const active = new Set(handles.values())
        const removals = await Promise.allSettled([...workspaces].filter(lease => !active.has(lease)).map(removeAttempt))
        const errors = [...shutdown, ...releases, ...removals].flatMap(r => r.status === 'rejected' ? [r.reason] : [])
        await guard?.close(errors.length===0)
        if (errors.length) throw new AggregateError(errors, 'Worker sandbox cleanup failed')
      }).finally(() => proxy.close())
      return stopping
    }
    guard?.onLoss(()=>{void stop().catch(()=>config.onEvent?.({outcome:'worker_error'}))})
    // Both runners use the same credential and tenant scope. One reconciler suffices.
    runners.forEach((runner, index) => runner.start({ reconcile: index === 0 }))
    return { proxyUrl: url.origin, stop, instanceId }
  } catch (error) {
    try { if (providerSandbox.kind === 'docker') await providerSandbox.closePool() }
    finally {
      try{await guard?.close(false)}finally{await proxy.close()}
    }
    throw error
  }
}

export function cloudWorkerConfig(env = process.env): CloudWorkerConfig {
  function required(key: string) {
    const value = env[key]
    if (!value?.trim()) throw new Error(key + ' is required')
    return value
  }
  function integer(key: string, fallback: number, min = 1) {
    const raw = env[key]
    if (raw === undefined) return fallback
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min) throw new Error('Invalid ' + key)
    return Number(raw)
  }
  const sandboxMode = env.DEVFLOW_SANDBOX_MODE ?? 'docker'
  const budgetSetting = env.DEVFLOW_WORKER_BUDGET_ENABLED
  if (budgetSetting !== undefined && !['true', 'false'].includes(budgetSetting)) throw new Error('Invalid DEVFLOW_WORKER_BUDGET_ENABLED')
  if (sandboxMode !== 'docker' && sandboxMode !== 'local_readonly') throw new Error('Invalid sandbox mode')
  const provider = env.DEVFLOW_MODEL_PROVIDER ?? 'openai'
  if (provider !== 'openai' && provider !== 'deepseek') throw new Error('Cloud native execution supports only openai and deepseek')
  const upstream = env['DEVFLOW_' + provider.toUpperCase() + '_ORIGIN']
  const key = env[provider.toUpperCase() + '_API_KEY']
  const tokenFile = env.DEVFLOW_WORKER_TOKEN_FILE
  const workerToken = tokenFile ? async () => {
    const maxFileBytes = 16384
    const file = await open(tokenFile, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile()) throw new Error('Worker token file must be a regular file')
      if (info.size > maxFileBytes) throw new Error('Worker token file exceeds 16384 bytes')
      // The inclusive end detects growth after stat while keeping the read bounded.
      const bytes = await buffer(file.createReadStream({ start: 0, end: maxFileBytes }))
      if (bytes.length > maxFileBytes) throw new Error('Worker token file exceeds 16384 bytes')
      const value = bytes.toString('utf8').trim()
      if (!value || Buffer.byteLength(value) > 8192) throw new Error('Worker token must contain 1 to 8192 bytes')
      return value
    } finally { await file.close() }
  } : required('DEVFLOW_WORKER_TOKEN')
  return {
    apiBaseUrl: required('DEVFLOW_API_BASE_URL'), workerToken, workerId: required('DEVFLOW_WORKER_ID'),
    signingSecret: required('DEVFLOW_EGRESS_SIGNING_SECRET'), workspaceRoot: required('DEVFLOW_WORKSPACE_ROOT'),
    sandboxMode, provider, model: required('DEVFLOW_MODEL'), maxTurns: integer('DEVFLOW_MAX_TURNS', 12),
    contextTokens: integer('DEVFLOW_WORKER_CONTEXT_TOKENS', 65536),
    budgetEnabled: budgetSetting === 'true',
    standbySandboxes: integer('DEVFLOW_WORKER_STANDBY_SANDBOXES', 0, 0),
    maxNativeSlots: integer('DEVFLOW_WORKER_MAX_NATIVE_SLOTS', 1),
    maxCommandSlots: integer('DEVFLOW_WORKER_MAX_COMMAND_SLOTS', 1),
    ...(env.DEVFLOW_DELIVERY_ROOT && { deliveryRoot: env.DEVFLOW_DELIVERY_ROOT }),
    ...(env.DEVFLOW_SANDBOX_IMAGE && { sandboxImage: env.DEVFLOW_SANDBOX_IMAGE }),
    credentialStore: { getCredential: (_org, requested) => requested === provider ? key ?? null : null },
    ...(upstream && { providerOrigins: { [provider]: upstream } }),
    ...(env.DEVFLOW_SANDBOX_NETWORK && { internalProxyNetwork: env.DEVFLOW_SANDBOX_NETWORK }),
    proxyHost: env.DEVFLOW_PROXY_HOST ?? '127.0.0.1', proxyPort: integer('DEVFLOW_PROXY_PORT', 0, 0),
    ...(env.DEVFLOW_PROXY_URL && { proxyUrl: env.DEVFLOW_PROXY_URL }),
    allowTunFakeIp: env.DEVFLOW_ALLOW_TUN_FAKE_IP === 'true', pollIntervalMs: integer('DEVFLOW_POLL_INTERVAL_MS', 1000),
    leaseDurationMs: integer('DEVFLOW_LEASE_DURATION_MS', 30_000), taskTimeoutMs: integer('DEVFLOW_TASK_TIMEOUT_MS', 300_000),
    onEvent: event => { if (event.outcome !== 'idle') console.info(JSON.stringify(event)) },
  }
}

export async function runCloudWorkerCli(env = process.env, browserCheck?: ServiceBrowser) {
  const daemon = await startCloudWorkerDaemon({ ...cloudWorkerConfig(env), ...(browserCheck && { browserCheck }) })
  const stop = () => daemon.stop().finally(() => {
    process.off('SIGTERM', shutdown)
    process.off('SIGINT', shutdown)
    process.off('disconnect', shutdown)
  })
  const shutdown = () => { void stop().catch(() => { process.exitCode = 1 }) }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  // A supervising Node process can disconnect IPC for a graceful Windows stop.
  if (process.connected) process.once('disconnect', shutdown)
  return { proxyUrl: daemon.proxyUrl, stop }
}

// The release build bundles this module into index.js, which has its own CLI.
if (process.argv[1] && path.basename(process.argv[1]) === 'daemon.ts' && import.meta.url === pathToFileURL(process.argv[1]).href)
  await runCloudWorkerCli()
