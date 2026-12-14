import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFile, readdir, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createDefaultOpencodePermissionRules } from './opencode-http-adapter'
import { describe, expect, it, vi } from 'vitest'
import { createOpencodeProcessManager, terminateProcessTree, type SpawnOpencodeProcess } from './opencode-process'

describe('opencode process manager', () => {
  it('bounds readiness when the server accepts a connection but never returns a response', async () => {
    const child = fakeChild({ exitOnKill: true })
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('timeout')), { once: true })
    }))
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({ spawnProcess: () => child, findPort: async () => 4097,
      createRuntimeRoot: async () => '/unused-readiness-root', removeRuntimeRoot })
    vi.useFakeTimers()
    vi.stubGlobal('fetch', fetcher)
    try {
      const started = manager.ensure({ projectId: 'project', binaryPath: 'opencode', env: {} })
      const assertion = expect(started).rejects.toThrow('Timed out waiting')
      await vi.advanceTimersByTimeAsync(30_001)
      await assertion
      expect(child.kill).toHaveBeenCalled()
      expect(removeRuntimeRoot).toHaveBeenCalledWith('/unused-readiness-root')
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); await manager.stopAll() }
  })

  it('loads only the trusted task guard from a private profile and fingerprints its bounds', async () => {
    const spawnProcess = vi.fn<SpawnOpencodeProcess>(() => fakeChild({ exitOnKill: true }))
    const manager = createOpencodeProcessManager({ spawnProcess, findPort: async () => 4500 + spawnProcess.mock.calls.length, waitUntilReady: async () => undefined })
    const policy = { owner: 'owner', providerID: 'fixture', modelID: 'model', maxTasks: 4, maxToolTurns: 24, maxModelCalls: 32,
      parentRules: createDefaultOpencodePermissionRules(), childRules: createDefaultOpencodePermissionRules() }
    const input = { projectId: 'project', binaryPath: 'opencode', profile: 'coding' as const, taskPolicy: policy,
      env: { HOME: '/personal', OPENCODE_CONFIG: '/personal/config', OPENCODE_CONFIG_DIR: '/personal/plugins',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { fixture: {} }, plugin: ['untrusted'] }) } }
    try {
      const server = await manager.ensure(input)
      const env = spawnProcess.mock.calls[0]![2]!.env!
      expect(env).toMatchObject({ OPENCODE_DISABLE_PROJECT_CONFIG: 'true', OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS: 'false',
        OPENCODE_DISABLE_MODELS_FETCH: 'true' })
      expect(env.HOME).not.toBe('/personal')
      expect(env.OPENCODE_CONFIG).toBeUndefined()
      expect(env.OPENCODE_CONFIG_DIR).toBeUndefined()
      const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!)
      expect(config).toMatchObject({ model: 'fixture/model', small_model: 'fixture/model', subagent_depth: 1 })
      for (const name of ['devflow-coding', 'devflow-worker']) {
        const prompt = config.agent[name].prompt as string
        expect(prompt).toContain('at most one tool_call')
        expect(prompt).toContain('including read-only tools')
        expect(prompt).toContain('24 tool attempts')
        expect(prompt).toContain('Rejected attempts also consume')
        expect(prompt).toContain('Read each relevant file once')
        expect(prompt).toContain('reserve tool attempts')
      }
      expect(config.plugin).toHaveLength(1)
      const profile = join(env.XDG_CONFIG_HOME!, 'opencode')
      expect(fileURLToPath(config.plugin[0])).toBe(join(env.XDG_CONFIG_HOME!, '..', 'devflow-task-guard.mjs'))
      expect((await stat(profile)).mode & 0o777).toBe(0o500)
      expect(await readdir(profile)).toEqual([])
      const source = await readFile(fileURLToPath(config.plugin[0]), 'utf8')
      expect(source).toContain('devflow_task_')
      expect(source).toContain('client.session.create')
      expect(source).not.toContain(env.OPENCODE_SERVER_PASSWORD!)
      expect(source).not.toContain('process.env')
      expect(await manager.ensure(input)).toBe(server)
      expect(await manager.ensure({ ...input, taskPolicy: { ...policy, maxTasks: 2, maxToolTurns: 12 } })).not.toBe(server)
      const boundedConfig = JSON.parse(spawnProcess.mock.calls[1]![2]!.env!.OPENCODE_CONFIG_CONTENT!)
      for (const name of ['devflow-coding', 'devflow-worker']) expect(boundedConfig.agent[name].prompt).toContain('12 tool attempts')
      const documentServer = await manager.ensure({ ...input, taskPolicy: { ...policy, maxTasks: 2, maxToolTurns: 12, publicDocuments: true } })
      expect(documentServer).not.toBe(server)
      expect(spawnProcess).toHaveBeenCalledTimes(3)
      const documentConfig = JSON.parse(spawnProcess.mock.calls[2]![2]!.env!.OPENCODE_CONFIG_CONTENT!)
      expect(spawnProcess.mock.calls[2]![2]!.env!.npm_config_offline).toBe('true')
      const sourceWithDocs = await readFile(fileURLToPath(documentConfig.plugin[0]), 'utf8')
      expect(sourceWithDocs).toContain('devflow_document:')
      expect(sourceWithDocs).not.toContain('@opencode-ai/plugin')
      expect(sourceWithDocs).toContain('opencode-document-schema.js')
      // Use the Node loader on the actual private file, outside Vitest's module graph.
      const parsed = execFileSync(process.execPath, ['--input-type=module', '-e', `
        const plugin = await import(process.argv[1])
        const { tool } = await plugin.default({ directory: '/fixture', client: {} })
        const values = ['', 'a'.repeat(2049), 'https://nodejs.org/api/']
        console.log(JSON.stringify(values.map(v => tool.devflow_document.args.url.safeParse(v).success)))
      `, documentConfig.plugin[0]], { encoding: 'utf8', timeout: 5000 })
      expect(JSON.parse(parsed)).toEqual([false, false, true])
    } finally { await manager.stopAll() }
  })

  it('isolates question-enabled coding from other project processes and stops both profiles', async () => {
    const spawnProcess = vi.fn<SpawnOpencodeProcess>(() => fakeChild({ exitOnKill: true }))
    const manager = createOpencodeProcessManager({ spawnProcess, findPort: async () => 4100 + spawnProcess.mock.calls.length,
      waitUntilReady: async () => undefined })
    const input = { projectId: 'same-project', binaryPath: 'opencode', env: {} }
    const readOnly = await manager.ensure(input)
    const coding = await manager.ensure({ ...input, profile: 'coding' })
    expect(coding).not.toBe(readOnly)
    expect(readOnly.child.kill).not.toHaveBeenCalled()
    expect(spawnProcess.mock.calls[1]?.[2]).toMatchObject({ env: { OPENCODE_ENABLE_QUESTION_TOOL: 'true' } })
    expect(await manager.ensure(input)).toBe(readOnly)
    expect(await manager.ensure({ ...input, profile: 'coding', env: { OPENCODE_ENABLE_QUESTION_TOOL: 'false' } })).toBe(coding)
    await manager.stopProject(input.projectId)
    expect(coding.child.kill).toHaveBeenCalled()
    expect(readOnly.child.kill).toHaveBeenCalled()
  })

  it('waits for the server to respond before starting permission discovery and still checks anonymous access', async () => {
    const child = fakeChild({ exitOnKill: true })
    const probes: string[] = []
    let listening = false
    const fetcher: typeof fetch = async (url, options) => {
      const authorized = new Headers(options?.headers).has('authorization')
      const path = new URL(String(url)).pathname
      probes.push(path + (authorized ? ':bound' : ':anonymous'))
      if (path === '/global/health') {
        if (!listening) { listening = true; return new Response(null, { status:503 }) }
        return Response.json({ healthy:true })
      }
      return authorized ? Response.json([]) : new Response(null, { status:401 })
    }
    const manager = createOpencodeProcessManager({ spawnProcess: () => child, fetcher, findPort: async () => 4101 })
    try {
      await manager.ensure({ projectId:'cold', binaryPath:'opencode', env:{} })
      expect(probes).toEqual(['/global/health:bound','/global/health:bound','/permission:bound','/permission:anonymous'])
    } finally { await manager.stopAll() }
  })

  it('stops an incompatible local binary when it accepts anonymous control requests', async () => {
    const child = fakeChild({ exitOnKill: true })
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([]))
    const manager = createOpencodeProcessManager({ spawnProcess: () => child, fetcher, findPort: async () => 4101 })
    await expect(manager.ensure({ projectId: 'public', binaryPath: 'opencode', env: {} }))
      .rejects.toThrow('did not require authentication')
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('authorization')).toMatch(/^Basic /)
    expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('authorization')).toMatch(/^Basic /)
    expect(new Headers(fetcher.mock.calls[2]?.[1]?.headers).has('authorization')).toBe(false)
    expect(child.kill).toHaveBeenCalled()
    await manager.stopAll()
  })

  it('issues an origin-bound transport for each process, overriding inherited passwords and expiring on stop', async () => {
    const child = fakeChild({ exitOnKill: true })
    const spawnProcess = vi.fn<SpawnOpencodeProcess>(() => child)
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([]))
    const manager = createOpencodeProcessManager({
      spawnProcess, fetcher, findPort: async () => 4100, waitUntilReady: async () => undefined,
    })
    const inherited = { OPENCODE_PASSWORD: 'ignore', OPENCODE_SERVER_PASSWORD: 'replace', OPENCODE_SERVER_USERNAME: 'other' }
    const server = await manager.ensure({ projectId: 'test', binaryPath: 'opencode', env: inherited })
    const env = spawnProcess.mock.calls[0]![2]!.env!
    expect(env.OPENCODE_PASSWORD).toBeUndefined()
    expect(env.OPENCODE_SERVER_USERNAME).toBe('opencode')
    expect(env.OPENCODE_SERVER_PASSWORD).not.toBe('replace')
    expect(inherited.OPENCODE_PASSWORD).toBe('ignore')
    expect(JSON.stringify(server)).not.toContain(env.OPENCODE_SERVER_PASSWORD)
    const url = server.baseUrl + '/permission'
    await server.fetcher!(url, { headers: { 'X-Test': 'yes', Authorization: 'stale' }, redirect: 'follow' })
    const options = fetcher.mock.calls[0]![1]!
    expect(options.redirect).toBe('error')
    const headers = new Headers(options.headers)
    expect(headers.get('x-test')).toBe('yes')
    expect(headers.get('authorization')).toBe('Basic ' + Buffer.from('opencode:' + env.OPENCODE_SERVER_PASSWORD).toString('base64'))
    await expect(server.fetcher!('http://127.0.0.1:4101/permission')).rejects.toThrow()
    await manager.stopAll()
    await expect(server.fetcher!(url)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('spawns opencode serve on localhost without unsafe flags', async () => {
    const spawned: Array<{ command: string; args: string[]; options: unknown }> = []
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({
      spawnProcess: (command, args, options) => {
        spawned.push({ command, args, options })
        return fakeChild({ exitOnKill: true })
      },
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-test',
      removeRuntimeRoot,
    })

    const server = await manager.ensure({
      projectId: 'local-1',
      binaryPath: 'opencode',
      env: {
        OPENAI_API_KEY: 'secret',
        OPENCODE_CLIENT: 'desktop',
        OPENCODE_ENABLE_QUESTION_TOOL: 'true',
      },
    })

    expect(server.baseUrl).toBe('http://127.0.0.1:4097')
    expect(spawned[0]).toEqual({
      command: 'opencode',
      args: ['serve', '--hostname', '127.0.0.1', '--port', '4097'],
      options: expect.objectContaining({
        cwd: '/tmp/devflow-opencode-serve-test',
        detached: process.platform !== 'win32',
        env: {
          OPENAI_API_KEY: 'secret',
          OPENCODE_CLIENT: 'server',
          OPENCODE_SERVER_USERNAME: 'opencode',
          OPENCODE_SERVER_PASSWORD: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
          OPENCODE_ENABLE_QUESTION_TOOL: 'false',
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      }),
    })
    expect(spawned[0]?.args.join(' ')).not.toContain('dangerously-skip-permissions')

    await manager.stopAll()
    expect(removeRuntimeRoot).toHaveBeenCalledWith('/tmp/devflow-opencode-serve-test')
  })

  it('reuses a live process for the same project and stops it on shutdown', async () => {
    const child = fakeChild({ exitOnKill: true })
    const kill = vi.spyOn(child, 'kill')
    const manager = createOpencodeProcessManager({
      spawnProcess: () => child,
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
    })

    const first = await manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })
    const second = await manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })

    expect(second).toBe(first)

    await manager.stopAll()
    expect(kill).toHaveBeenCalled()
  })

  it.each([
    {
      name: 'binary',
      replacement: {
        projectId: 'local-1',
        binaryPath: '/opt/opencode-v2',
        env: { PATH: '/usr/bin' },
        configurationFingerprint: 'config-v1',
      },
    },
    {
      name: 'environment',
      replacement: {
        projectId: 'local-1',
        binaryPath: '/opt/opencode-v1',
        env: { PATH: '/custom/bin' },
        configurationFingerprint: 'config-v1',
      },
    },
    {
      name: 'saved configuration',
      replacement: {
        projectId: 'local-1',
        binaryPath: '/opt/opencode-v1',
        env: { PATH: '/usr/bin' },
        configurationFingerprint: 'config-v2',
      },
    },
  ])('restarts a cached project process when its $name fingerprint changes', async ({ replacement }) => {
    const children = [fakeChild({ exitOnKill: true }), fakeChild({ exitOnKill: true })]
    const spawnProcess = vi.fn(() => children.shift()!)
    let runtimeRoot = 0
    const manager = createOpencodeProcessManager({
      spawnProcess,
      findPort: async () => 4097 + spawnProcess.mock.calls.length,
      waitUntilReady: async () => undefined,
      createRuntimeRoot: async () => `/tmp/devflow-opencode-fingerprint-${runtimeRoot += 1}`,
      removeRuntimeRoot: async () => undefined,
    })
    const originalInput = {
      projectId: 'local-1',
      binaryPath: '/opt/opencode-v1',
      env: { PATH: '/usr/bin' },
      configurationFingerprint: 'config-v1',
    }

    const original = await manager.ensure(originalInput)
    const replacementServer = await manager.ensure(replacement)

    expect(replacementServer).not.toBe(original)
    expect(original.child.kill).toHaveBeenCalled()
    expect(spawnProcess).toHaveBeenCalledTimes(2)
    await manager.stopAll()
  })

  it('stops only the selected project and permits a clean restart', async () => {
    const children = [
      fakeChild({ exitOnKill: true }),
      fakeChild({ exitOnKill: true }),
      fakeChild({ exitOnKill: true }),
    ]
    const spawnProcess = vi.fn(() => children.shift()!)
    let port = 4097
    const manager = createOpencodeProcessManager({
      spawnProcess,
      findPort: async () => port++,
      waitUntilReady: async () => undefined,
      createRuntimeRoot: async () => `/tmp/devflow-opencode-project-${port}`,
      removeRuntimeRoot: async () => undefined,
    })
    const sharedInput = {
      binaryPath: '/opt/opencode',
      env: { PATH: '/usr/bin' },
      configurationFingerprint: 'config-v1',
    }
    const first = await manager.ensure({ projectId: 'local-1', ...sharedInput })
    const other = await manager.ensure({ projectId: 'local-2', ...sharedInput })

    await manager.stopProject('local-1')
    await manager.stopProject('local-1')
    const restarted = await manager.ensure({ projectId: 'local-1', ...sharedInput })
    const reusedOther = await manager.ensure({ projectId: 'local-2', ...sharedInput })

    expect(first.child.kill).toHaveBeenCalledTimes(1)
    expect(restarted).not.toBe(first)
    expect(reusedOther).toBe(other)
    expect(other.child.kill).not.toHaveBeenCalled()
    await manager.stopAll()
  })

  it('cancels an in-flight project startup before stopProject resolves', async () => {
    const child = fakeChild({ exitOnKill: true })
    const spawnProcess = vi.fn(() => child)
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({
      spawnProcess,
      findPort: async () => 4097,
      waitUntilReady: async () => new Promise<void>(() => undefined),
      createRuntimeRoot: async () => '/tmp/devflow-opencode-project-startup',
      removeRuntimeRoot,
    })
    const startup = manager.ensure({
      projectId: 'local-1',
      binaryPath: '/opt/opencode',
      env: { PATH: '/usr/bin' },
      configurationFingerprint: 'config-v1',
    })
    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledTimes(1))

    await manager.stopProject('local-1')

    await expect(startup).rejects.toThrow('opencode process manager is stopping')
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(removeRuntimeRoot).toHaveBeenCalledWith('/tmp/devflow-opencode-project-startup')
  })

  it('terminates the child and removes its isolated runtime root when readiness fails', async () => {
    const child = fakeChild({ exitOnKill: true })
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({
      spawnProcess: () => child,
      findPort: async () => 4097,
      waitUntilReady: async () => {
        throw new Error('not ready')
      },
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-failed',
      removeRuntimeRoot,
    })

    await expect(
      manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} }),
    ).rejects.toThrow('not ready')

    expect(child.kill).toHaveBeenCalled()
    expect(removeRuntimeRoot).toHaveBeenCalledTimes(1)
    expect(removeRuntimeRoot).toHaveBeenCalledWith('/tmp/devflow-opencode-serve-failed')
  })

  it('handles an asynchronous spawn error without leaking the runtime root', async () => {
    const child = fakeChild()
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({
      spawnProcess: () => {
        queueMicrotask(() => {
          child.emit('error', new Error('spawn ENOENT'))
          child.emit('close')
        })
        return child
      },
      findPort: async () => 4097,
      waitUntilReady: async () => new Promise<void>(() => undefined),
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-missing',
      removeRuntimeRoot,
    })

    await expect(
      manager.ensure({ projectId: 'local-1', binaryPath: 'missing-opencode', env: {} }),
    ).rejects.toThrow('spawn ENOENT')

    expect(removeRuntimeRoot).toHaveBeenCalledTimes(1)
  })

  it('deduplicates concurrent startup for the same project', async () => {
    const child = fakeChild({ exitOnKill: true })
    const spawnProcess = vi.fn(() => child)
    let markReady!: () => void
    const manager = createOpencodeProcessManager({
      spawnProcess,
      findPort: async () => 4097,
      waitUntilReady: async () => new Promise<void>((resolve) => {
        markReady = resolve
      }),
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-shared',
      removeRuntimeRoot: async () => undefined,
    })

    const first = manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })
    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledTimes(1))
    const second = manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })
    let secondResolved = false
    void second.then(() => {
      secondResolved = true
    })
    await Promise.resolve()
    expect(secondResolved).toBe(false)
    markReady()

    const [firstServer, secondServer] = await Promise.all([first, second])
    expect(secondServer).toBe(firstServer)
    await manager.stopAll()
  })

  it('prevents a pending startup from escaping a concurrent stop', async () => {
    const spawnProcess = vi.fn(() => fakeChild())
    let providePort!: () => void
    const manager = createOpencodeProcessManager({
      spawnProcess,
      findPort: async () => new Promise<number>((resolve) => {
        providePort = () => resolve(4097)
      }),
      waitUntilReady: async () => undefined,
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-stopping',
      removeRuntimeRoot: async () => undefined,
    })

    const startup = manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })
    await vi.waitFor(() => expect(providePort).toBeTypeOf('function'))
    const stopped = manager.stopAll()
    providePort()

    await expect(startup).rejects.toThrow('opencode process manager is stopping')
    await stopped
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  it('cancels a spawned startup without waiting for readiness during shutdown', async () => {
    const child = fakeChild({ exitOnKill: true })
    const spawnProcess = vi.fn(() => child)
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({
      spawnProcess,
      findPort: async () => 4097,
      waitUntilReady: async () => new Promise<void>(() => undefined),
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-cancelled',
      removeRuntimeRoot,
    })

    const startup = manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })
    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledTimes(1))

    const stopped = manager.stopAll()

    await expect(startup).rejects.toThrow('opencode process manager is stopping')
    await stopped
    expect(child.kill).toHaveBeenCalled()
    expect(removeRuntimeRoot).toHaveBeenCalledWith('/tmp/devflow-opencode-serve-cancelled')
  })

  it.each(['health', 'permissions', 'auth', 'backoff'])(
    'cancels the %s readiness probe on early process exit',
    async (stage) => {
      const child = fakeChild({ exitOnKill: true })
      let pending: AbortSignal | undefined
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        if (stage === 'backoff') throw Error('Not listening')
        const health = String(url).endsWith('/global/health')
        const authenticated = new Headers(init?.headers).has('authorization')
        if (stage !== 'health' && health) return new Response('{}')
        if (stage === 'auth' && authenticated) return new Response('[]')
        pending = init!.signal!
        return new Promise<Response>((_, reject) =>
          pending!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
        )
      })
      const removeRuntimeRoot = vi.fn(async () => undefined)
      const manager = createOpencodeProcessManager({
        spawnProcess: () => child,
        findPort: async () => 4097,
        fetcher,
        createRuntimeRoot: async () => '/unused-readiness-root',
        removeRuntimeRoot,
      })
      vi.useFakeTimers()
      try {
        const startup = manager.ensure({ projectId: 'local', binaryPath: 'opencode', env: {} })
        const rejected = expect(startup).rejects.toThrow('opencode serve exited before becoming ready')
        await vi.advanceTimersByTimeAsync(1)
        const count = stage === 'auth' ? 3 : stage === 'permissions' ? 2 : 1
        expect(fetcher).toHaveBeenCalledTimes(count)
        if (stage === 'backoff') expect(vi.getTimerCount()).toBeGreaterThan(0)
        else expect(pending?.aborted).toBe(false)
        child.exitCode = 1
        child.emit('exit')
        await rejected
        if (stage !== 'backoff') expect(pending?.aborted).toBe(true)
        await vi.advanceTimersByTimeAsync(0)
        expect(vi.getTimerCount()).toBe(0)
        expect(removeRuntimeRoot).toHaveBeenCalledOnce()
        expect(fetcher).toHaveBeenCalledTimes(count)
      } finally {
        await manager.stopAll()
        vi.useRealTimers()
      }
    },
  )

  it('rejects startup and cleans the runtime root when the child exits before readiness', async () => {
    const child = fakeChild()
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({
      spawnProcess: () => {
        queueMicrotask(() => {
          child.exitCode = 1
          child.emit('exit')
          child.emit('close')
        })
        return child
      },
      findPort: async () => 4097,
      waitUntilReady: async () => new Promise<void>(() => undefined),
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-exited',
      removeRuntimeRoot,
    })

    await expect(
      manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} }),
    ).rejects.toThrow('opencode serve exited before becoming ready')
    expect(removeRuntimeRoot).toHaveBeenCalledTimes(1)
  })

  it('cleans the runtime root after an unexpected post-readiness exit', async () => {
    const child = fakeChild()
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({
      spawnProcess: () => child,
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-exited-late',
      removeRuntimeRoot,
    })
    await manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })

    child.exitCode = 1
    child.emit('exit')
    child.emit('close')
    await vi.waitFor(() => expect(removeRuntimeRoot).toHaveBeenCalledTimes(1))
  })

  it('terminates surviving POSIX descendants before cleaning an unexpectedly exited server', async () => {
    const child = fakeChild({ pid: 1234 })
    let groupAlive = true
    const killProcess = vi.fn((_pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === 'SIGKILL') {
        groupAlive = false
      }
      if (signal === 0 && !groupAlive) {
        throw processNotFoundError()
      }
      return true
    })
    const removeRuntimeRoot = vi.fn(async () => {
      expect(groupAlive).toBe(false)
    })
    const manager = createOpencodeProcessManager({
      spawnProcess: () => child,
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-descendants',
      removeRuntimeRoot,
      platform: 'darwin',
      killProcess,
      stopTimeoutMs: 1,
      forceStopTimeoutMs: 10,
    })
    await manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })

    child.exitCode = 1
    child.emit('exit')

    await vi.waitFor(() => expect(removeRuntimeRoot).toHaveBeenCalledTimes(1))
    expect(killProcess).toHaveBeenCalledWith(-1234, 'SIGTERM')
    expect(killProcess).toHaveBeenCalledWith(-1234, 'SIGKILL')
    await expect(manager.stopAll()).resolves.toBeUndefined()
  })

  it('does not replace an unexpectedly exited server while its process group is still stopping', async () => {
    const child = fakeChild({ pid: 1234 })
    const spawnProcess = vi.fn(() => child)
    let groupAlive = true
    const killProcess = vi.fn((_pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === 0 && !groupAlive) {
        throw processNotFoundError()
      }
      return true
    })
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({
      spawnProcess,
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-no-replacement',
      removeRuntimeRoot,
      platform: 'darwin',
      killProcess,
      stopTimeoutMs: 100,
      forceStopTimeoutMs: 10,
    })
    await manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })

    child.exitCode = 1
    child.emit('exit')
    await vi.waitFor(() => expect(killProcess).toHaveBeenCalledWith(-1234, 'SIGTERM'))

    await expect(
      manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} }),
    ).rejects.toThrow('opencode process is not ready and could not be replaced')
    expect(spawnProcess).toHaveBeenCalledTimes(1)

    groupAlive = false
    await manager.stopAll()
    expect(removeRuntimeRoot).toHaveBeenCalledTimes(1)
  })

  it('reports surviving descendants from unexpected exit during shutdown', async () => {
    const child = fakeChild({ pid: 1234 })
    const killProcess = vi.fn(() => true)
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({
      spawnProcess: () => child,
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-descendants-stuck',
      removeRuntimeRoot,
      platform: 'darwin',
      killProcess,
      stopTimeoutMs: 1,
      forceStopTimeoutMs: 1,
    })
    await manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })

    child.exitCode = 1
    child.emit('exit')

    await expect(manager.stopAll()).rejects.toThrow('opencode process cleanup failed')
    expect(killProcess).toHaveBeenCalledWith(-1234, 'SIGKILL')
    expect(removeRuntimeRoot).not.toHaveBeenCalled()
  })

  it('reports an unexpected-exit runtime root cleanup failure during shutdown', async () => {
    const child = fakeChild()
    const removeRuntimeRoot = vi.fn(async () => {
      throw new Error('runtime root busy')
    })
    const manager = createOpencodeProcessManager({
      spawnProcess: () => child,
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-cleanup-failed',
      removeRuntimeRoot,
    })
    await manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })

    child.exitCode = 1
    child.emit('exit')
    child.emit('close')
    await vi.waitFor(() => expect(removeRuntimeRoot).toHaveBeenCalledTimes(1))

    await expect(manager.stopAll()).rejects.toThrow('opencode process cleanup failed')
  })

  it('removes the runtime root when spawn throws synchronously', async () => {
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({
      spawnProcess: () => {
        throw new Error('synchronous spawn failure')
      },
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-sync-failure',
      removeRuntimeRoot,
    })

    await expect(
      manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} }),
    ).rejects.toThrow('synchronous spawn failure')
    expect(removeRuntimeRoot).toHaveBeenCalledTimes(1)
  })

  it('waits for the opencode child process to exit during shutdown', async () => {
    const child = fakeChild()
    const manager = createOpencodeProcessManager({
      spawnProcess: () => child,
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
    })
    await manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })

    let stopped = false
    const stopPromise = manager.stopAll().then(() => {
      stopped = true
    })
    await Promise.resolve()

    expect(stopped).toBe(false)
    child.exitCode = 0
    child.emit('exit')
    await stopPromise
    expect(stopped).toBe(true)
  })

  it('force kills the opencode child when graceful shutdown times out', async () => {
    const child = fakeChild({ exitOnForceKill: true })
    const manager = createOpencodeProcessManager({
      spawnProcess: () => child,
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
      stopTimeoutMs: 1,
    })
    await manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })

    await manager.stopAll()

    expect(child.kill).toHaveBeenCalledWith()
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('retains a live child after a failed forced stop so shutdown can be retried', async () => {
    const child = fakeChild({ forceKillExitAttempt: 2 })
    const removeRuntimeRoot = vi.fn(async () => undefined)
    const manager = createOpencodeProcessManager({
      spawnProcess: () => child,
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
      createRuntimeRoot: async () => '/tmp/devflow-opencode-serve-retry-stop',
      removeRuntimeRoot,
      stopTimeoutMs: 1,
      forceStopTimeoutMs: 1,
    })
    await manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })

    await expect(manager.stopAll()).rejects.toThrow('opencode process cleanup failed')
    expect(removeRuntimeRoot).not.toHaveBeenCalled()
    await expect(
      manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} }),
    ).rejects.toThrow('opencode process is not ready and could not be replaced')

    await manager.stopAll()
    expect(child.kill).toHaveBeenCalledTimes(4)
    expect(removeRuntimeRoot).toHaveBeenCalledWith('/tmp/devflow-opencode-serve-retry-stop')
  })

  it('deduplicates concurrent shutdown calls', async () => {
    const child = fakeChild()
    const manager = createOpencodeProcessManager({
      spawnProcess: () => child,
      findPort: async () => 4097,
      waitUntilReady: async () => undefined,
    })
    await manager.ensure({ projectId: 'local-1', binaryPath: 'opencode', env: {} })

    const first = manager.stopAll()
    const second = manager.stopAll()

    expect(second).toBe(first)
    child.exitCode = 0
    child.emit('exit')
    await first
  })

  it('fails when a child without a PID remains alive after forced termination', async () => {
    const child = fakeChild()

    await expect(
      terminateProcessTree(child, {
        timeoutMs: 1,
        forceTimeoutMs: 1,
      }),
    ).rejects.toThrow('opencode process did not exit after forced termination')
  })

  it('terminates the opencode process group when a pid is available on POSIX', async () => {
    const child = fakeChild({ pid: 1234 })
    let groupAlive = true
    const killProcess = vi.fn((_pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === 0 && !groupAlive) {
        throw processNotFoundError()
      }
      return true
    })

    const stopPromise = terminateProcessTree(child, {
      platform: 'darwin',
      timeoutMs: 10,
      killProcess,
    })
    await Promise.resolve()
    groupAlive = false
    child.exitCode = 0
    child.emit('exit')
    await stopPromise

    expect(killProcess).toHaveBeenCalledWith(-1234, 'SIGTERM')
    expect(child.kill).not.toHaveBeenCalled()
  })

  it.each(['SIGTERM', 'SIGKILL'] as const)('confirms a disappearing process group after %s races with exit', async failedSignal => {
    const child = fakeChild({ pid: 1234 })
    let signals = 0
    let raced = false
    let probes = 0
    const killProcess = (pid: number, signal?: NodeJS.Signals | number) => {
      expect(pid).toBe(-1234)
      if (signal === 0) {
        if (!raced) return true
        if (++probes === 1) throw Object.assign(new Error('terminating'), { code: 'EPERM' })
        throw processNotFoundError()
      }
      signals++
      if (signal === failedSignal) {
        raced = true
        throw Object.assign(new Error('terminating'), { code: 'EPERM' })
      }
      return true
    }

    await terminateProcessTree(child, {
      platform: 'darwin', timeoutMs: failedSignal === 'SIGTERM' ? 100 : 0, forceTimeoutMs: 100, killProcess,
    })
    expect(probes).toBe(2)
    expect(signals).toBe(failedSignal === 'SIGTERM' ? 1 : 2)
  })

  it('does not treat persistent process group permission errors as an exit', async () => {
    const killProcess = vi.fn(() => { throw Object.assign(new Error('other owner'), { code: 'EPERM' }) })
    await expect(terminateProcessTree(fakeChild({ pid: 1234 }), {
      platform: 'darwin', timeoutMs: 1, killProcess,
    })).rejects.toThrow('opencode process group could not be terminated')
    expect(killProcess).not.toHaveBeenCalledWith(-1234, 'SIGKILL')
  })

  it('force kills a POSIX process group when its leader exits but descendants remain', async () => {
    const child = fakeChild({ pid: 1234 })
    let groupAlive = true
    const killProcess = vi.fn((_pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === 'SIGTERM') {
        child.exitCode = 0
        queueMicrotask(() => child.emit('exit'))
      }
      if (signal === 'SIGKILL') {
        groupAlive = false
      }
      if (signal === 0 && !groupAlive) {
        throw processNotFoundError()
      }
      return true
    })

    await terminateProcessTree(child, {
      platform: 'darwin',
      timeoutMs: 1,
      forceTimeoutMs: 10,
      killProcess,
    })

    expect(killProcess).toHaveBeenCalledWith(-1234, 'SIGTERM')
    expect(killProcess).toHaveBeenCalledWith(-1234, 'SIGKILL')
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('fails when POSIX process-group descendants survive forced termination', async () => {
    const child = fakeChild({ pid: 1234 })
    const killProcess = vi.fn((_pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === 'SIGTERM') {
        child.exitCode = 0
        queueMicrotask(() => child.emit('exit'))
      }
      return true
    })

    await expect(terminateProcessTree(child, {
      platform: 'darwin',
      timeoutMs: 1,
      forceTimeoutMs: 1,
      killProcess,
    })).rejects.toThrow('opencode process group did not exit after forced termination')

    expect(killProcess).toHaveBeenCalledWith(-1234, 'SIGKILL')
  })

  it('falls back to child.kill when no pid is available', async () => {
    const child = fakeChild({ pid: undefined, exitOnKill: true })
    const killProcess = vi.fn(() => true)

    await terminateProcessTree(child, {
      platform: 'darwin',
      timeoutMs: 10,
      killProcess,
    })

    expect(killProcess).not.toHaveBeenCalled()
    expect(child.kill).toHaveBeenCalledWith()
  })
})

function fakeChild(options: {
  exitOnForceKill?: boolean
  exitOnKill?: boolean
  forceKillExitAttempt?: number
  pid?: number | undefined
} = {}) {
  let forceKillAttempts = 0
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    killed: false,
    kill: vi.fn((signal?: NodeJS.Signals | number) => {
      child.killed = true
      if (signal === 'SIGKILL') {
        forceKillAttempts += 1
      }
      if (
        options.exitOnKill ||
        (options.exitOnForceKill && signal === 'SIGKILL') ||
        (options.forceKillExitAttempt === forceKillAttempts && signal === 'SIGKILL')
      ) {
        child.exitCode = 0
        queueMicrotask(() => child.emit('exit'))
      }
      return true
    }),
    ...(options.pid === undefined ? {} : { pid: options.pid }),
    stderr: new EventEmitter(),
    stdout: new EventEmitter(),
  })
  return child
}

function processNotFoundError() {
  return Object.assign(new Error('process group not found'), { code: 'ESRCH' })
}
