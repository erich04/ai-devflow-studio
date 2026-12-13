/** Local integration fixtures. Always create a fresh loopback database and non-superuser owner. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync, fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createSessionCookie } from '../apps/api/src/auth/session-cookie.ts'
import { createPostgresPoolClient } from '../apps/api/src/db/postgres-client.ts'
import { readTeamMigrationCatalog, runTeamMigrations } from '../apps/api/src/db/migrate.ts'
import { createPostgresTeamRepository } from '../apps/api/src/repositories/postgres-team-repository.ts'
import { createTeamRepositoryRuntime } from '../apps/api/src/repositories/repository-runtime.ts'
import { createTeamApiServer } from '../apps/api/src/server.ts'

const image = 'postgres:16-alpine@sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777'
export const secret = () => randomBytes(32).toString('hex')
const host = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR }
const connect = (connectionString: string) =>
  createPostgresPoolClient({
    connectionString,
    statementTimeoutMs: 15000,
    applicationName: 'task-lifecycle',
  })

export async function withDatabase<T>(
  run: (options: {
    db: ReturnType<typeof connect>
    connectionString: string
    setDatabaseAvailable: (available: boolean) => void
  }) => Promise<T>,
) {
  const password = secret()
  const docker = (args: string[], input?: string) =>
    execFileSync('docker', args, {
      encoding: 'utf8',
      input,
      env: { ...host, POSTGRES_PASSWORD: secret() },
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim()
  const id = docker(['run', '--rm', '-d', '-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432', image])
  assert.match(id, /^[a-f0-9]{64}$/)
  try {
    let ready = false
    for (let n = 0; n < 120; n++) {
      try {
        docker(['exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'])
        ready = true
        break
      } catch {
        await delay(250)
      }
    }
    assert(ready, 'Postgres did not start')
    docker(
      ['exec', '-i', id, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'],
      `CREATE ROLE lifecycle LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}';\nCREATE DATABASE devflow_test OWNER lifecycle;\n`,
    )
    const port = docker(['port', id, '5432/tcp'])
    assert.match(port, /^127\.0\.0\.1:\d+$/)
    const connectionString = `postgresql://lifecycle:${password}@${port}/devflow_test`
    const db = connect(connectionString)
    try {
      await runTeamMigrations(db, await readTeamMigrationCatalog())
      // Only this process's dedicated container and non-superuser fixture database.
      const setDatabaseAvailable = (available: boolean) =>
        docker(
          ['exec', '-i', id, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'],
          available
            ? 'ALTER DATABASE devflow_test ALLOW_CONNECTIONS true;'
            : "ALTER DATABASE devflow_test ALLOW_CONNECTIONS false; SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='devflow_test';",
        )
      return await run({ db, connectionString, setDatabaseAvailable })
    } finally {
      await db.close()
    }
  } finally {
    docker(['stop', '-t', '2', id])
  }
}

export async function createTenant(db: ReturnType<typeof connect>, sessionSecret: string, id: number) {
  const repository = createPostgresTeamRepository(db, { multiOrganizationEnabled: true })
  const identity = await repository.resolveOrBootstrapGitHubIdentity({
    providerAccountId: String(710000 + id),
    name: 'Team ' + id,
  })
  assert(identity.status === 'created')
  const owner = (await repository.resolveBrowserSession(identity.identity.authAccount.id))!
  const project = await repository.createProject(
    { name: 'Labels', slug: 'labels', description: '', repository: 'demo/labels' },
    owner,
  )
  const orgId = owner.organizationId
  const cookie = createSessionCookie(
    { authAccountId: owner.authAccountId, organizationId: orgId },
    sessionSecret,
  ).split(';')[0]!
  return { owner, orgId, projectId: project.id, cookie }
}

export async function stopChild(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM') {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exit = once(child, 'exit')
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
  try {
    child.kill(signal)
    await exit
  } finally {
    clearTimeout(timer)
  }
}

type Settings = {
  port?: number
  webAppUrl?: string
  connectionString: string
  sessionSecret: string
  workerSigningSecret: string
}
type WorkerSettings = {
  built?: boolean
  origin: string
  token: string
  workspaceRoot: string
  sandboxImage: string
  workerId: string
  slots: number
  leaseDurationMs?: number
  model?: { url: string; credential: string; misses: number }
}
export async function startFixtureChild(
  mode: 'api' | 'lease' | 'worker',
  settings: Settings | { origin: string; token: string } | WorkerSettings,
) {
  const child = fork(fileURLToPath(import.meta.url), [mode], { execArgv: ['--import', 'tsx'], env: host })
  const failure = once(child, 'exit').then(() => {
    throw new Error('Fixture process exited before ready')
  })
  try {
    const ready = once(child, 'message', { signal: AbortSignal.timeout(30000) })
    child.send(settings)
    const [value] = await Promise.race([failure, ready])
    assert(typeof value === 'string')
    return { child, value }
  } catch (error) {
    await stopChild(child)
    throw error
  }
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  process.on('disconnect', () => process.exit(1))
  const [settings] = await once(process, 'message')
  if (process.argv[2] === 'api') {
    const { connectionString, sessionSecret, workerSigningSecret, webAppUrl } = settings as Settings
    const runtime = await createTeamRepositoryRuntime({
      env: { DEVFLOW_DATABASE_URL: connectionString, DEVFLOW_MULTI_ORGANIZATION_ENABLED: 'true' },
      createPostgresClient: () => connect(connectionString),
      logger: { info() {} },
    })
    const server = createTeamApiServer({
      repository: runtime.repository,
      executionJobRepository: runtime.executionJobRepository,
      checkReadiness: runtime.checkReadiness,
      sessionSecret,
      workerSigningSecret,
      ...(webAppUrl && { webAppUrl }),
    })
    server.listen((settings as Settings).port ?? 0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address !== 'string')
    process.on('SIGTERM', () => {
      server.close(() => {
        void runtime.close().finally(() => process.exit())
      })
      server.closeAllConnections()
    })
    process.send('http://127.0.0.1:' + address.port)
  } else if (process.argv[2] === 'worker') {
    const { startCloudWorkerDaemon } = (settings as WorkerSettings).built
      ? ((await import(
          new URL('../apps/worker/dist/index.js', import.meta.url).href
        )) as typeof import('../apps/worker/src/daemon.ts'))
      : await import('../apps/worker/src/daemon.ts')
    const { origin, token, workspaceRoot, sandboxImage, workerId, slots, leaseDurationMs, model } =
      settings as WorkerSettings
    let misses = model?.misses ?? 0
    const daemon = await startCloudWorkerDaemon({
      apiBaseUrl: origin,
      workerToken: token,
      workspaceRoot,
      sandboxMode: 'docker',
      sandboxImage,
      workerId,
      maxCommandSlots: slots,
      provider: 'openai',
      model: 'synthetic',
      signingSecret: secret(),
      pollIntervalMs: 75,
      ...(leaseDurationMs && { leaseDurationMs }),
      ...(model && {
        provider: 'deepseek' as const,
        model: 'deepseek-flash',
        testUpstreamOverrides: { deepseek: model.url },
        budgetEnabled: true,
      }),
      credentialStore: {
        getCredential: () => {
          if (!model) throw new Error('No model in worker benchmark')
          return misses-- > 0 ? null : model.credential
        },
      },
    })
    process.once('SIGTERM', () => {
      void daemon.stop().then(
        () => process.exit(),
        () => process.exit(1),
      )
    })
    process.send(daemon.instanceId ?? 'ready')
  } else if (process.argv[2] === 'lease') {
    const { HttpExecutionJobQueue } = await import('../apps/worker/src/runner/http-execution-job-queue.ts')
    const queue = new HttpExecutionJobQueue(settings.origin, () => settings.token)
    const job = await queue.claimNextExecutionJob('interrupted', 750, { executorKind: 'native' })
    assert(job)
    // Simulate a lease holder disappearing between claim and its first heartbeat.
    process.send(job.id)
    setInterval(() => {}, 30000)
  }
}
