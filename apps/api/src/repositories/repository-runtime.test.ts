import { describe, expect, it, vi } from 'vitest'
import type { TeamDbConfig, TeamDbRepositoryClient } from '../db/client'
import { TEAM_SCHEMA_VERSION } from '../db/schema'
import { createTeamRepositoryRuntime } from './repository-runtime'
import type { GitHubDeliverySessionPrincipal } from './github-delivery-contract'

function createFakeDb(): TeamDbRepositoryClient {
  const query = async <T>() => [] as T[]
  return {
    query,
    async close() {
      return undefined
    },
    async checkout() {
      return { query, release() {} }
    },
  }
}

describe('team repository runtime', () => {
  it('passes operator repository assignments and multi-organization mode into the live authorization path', async () => {
    const runtime = await createTeamRepositoryRuntime({
      env: {
        DEVFLOW_DATABASE_URL: 'postgres://devflow:test@localhost:5432/devflow',
        DEVFLOW_MULTI_ORGANIZATION_ENABLED: ' TRUE ',
        DEVFLOW_GITHUB_REPOSITORY_ASSIGNMENTS: JSON.stringify([{ organizationId: 'org-a', installationId: '123', repositoryId: '456' }]),
      },
      logger: { info: vi.fn() },
      createPostgresClient: () => ({ ...createFakeDb(), async checkout() { return { async query<T>() { return [{ id: 'project-a' }] as T[] }, release() {} } } }),
    })
    const principal: GitHubDeliverySessionPrincipal = {
      session: { source: 'authenticated', authAccountId: 'account-a', organizationId: 'org-a', userId: 'user-a', role: 'owner', projectMemberships: [] },
      authentication: { kind: 'session_cookie', tokenRecordId: null },
    }
    const target = { projectId: 'project-a', installationId: '123', repositoryId: '456' }
    expect(await runtime.repository.authorizeGitHubRepository!(target, principal)).toBe(true)
    expect(await runtime.repository.authorizeGitHubRepository!({ ...target, repositoryId: '789' }, principal)).toBe(false)
    expect(await runtime.repository.authorizeGitHubRepository!(target, { ...principal, session: { ...principal.session, organizationId: 'org-b' } })).toBe(false)
    await runtime.close()
  })

  it('rejects invalid repository assignments before constructing a database client', async () => {
    const createPostgresClient = vi.fn(createFakeDb)
    await expect(createTeamRepositoryRuntime({
      env: { DEVFLOW_DATABASE_URL: 'postgres://devflow:test@localhost:5432/devflow', DEVFLOW_GITHUB_REPOSITORY_ASSIGNMENTS: 'invalid-json' },
      logger: { info: vi.fn() }, createPostgresClient,
    })).rejects.toThrow('DEVFLOW_GITHUB_REPOSITORY_ASSIGNMENTS')
    expect(createPostgresClient).not.toHaveBeenCalled()
  })

  it('fails fast when no database URL is configured and demo data is disabled', async () => {
    await expect(createTeamRepositoryRuntime({
      env: {},
      logger: { info: vi.fn() },
    })).rejects.toThrow(
      'Set DEVFLOW_DATABASE_URL or DATABASE_URL before starting the DevFlow API',
    )
  })

  it('uses the seed repository only when demo data is explicitly enabled', async () => {
    const logger = { info: vi.fn() }

    const runtime = await createTeamRepositoryRuntime({
      env: { DEVFLOW_ENABLE_DEMO_DATA: 'true' },
      logger,
    })

    expect(runtime.source).toBe('seed')
    await expect(
      runtime.repository.getTeamOverview({ organizationId: 'org-demo' }),
    ).resolves.toMatchObject({
      projects: expect.any(Array),
      members: expect.any(Array),
    })
    expect(logger.info).toHaveBeenCalledWith('AI DevFlow API using seed team repository.')
  })

  it('uses Postgres when a database URL is configured and redacts logs', async () => {
    const close = vi.fn(async () => undefined)
    const logger = { info: vi.fn() }
    const createPostgresClient = vi.fn((config: TeamDbConfig): TeamDbRepositoryClient => ({
      ...createFakeDb(),
      close,
      async query<T>() {
        return [] as T[]
      },
    }))

    const runtime = await createTeamRepositoryRuntime({
      env: {
        DEVFLOW_DATABASE_URL: 'postgres://devflow:secret@localhost:5432/devflow',
      },
      logger,
      createPostgresClient,
    })

    expect(runtime.source).toBe('postgres')
    expect(createPostgresClient).toHaveBeenCalledWith({
      connectionString: 'postgres://devflow:secret@localhost:5432/devflow',
      applicationName: 'ai-devflow-api',
      statementTimeoutMs: 5000,
    })
    expect(logger.info).toHaveBeenCalledWith(
      'AI DevFlow API using Postgres team repository: postgres://devflow:***@localhost:5432/devflow',
    )

    await runtime.close()
    expect(close).toHaveBeenCalled()
  })

  it('reports Postgres readiness only at the current Team schema version', async () => {
    const querySpy = vi.fn(async (_sql: string) => [{ value: String(TEAM_SCHEMA_VERSION) }])
    const query = async <T>(sql: string): Promise<T[]> =>
      (await querySpy(sql)) as T[]
    const runtime = await createTeamRepositoryRuntime({
      env: {
        DEVFLOW_DATABASE_URL: 'postgres://devflow:secret@localhost:5432/devflow',
      },
      logger: { info: vi.fn() },
      createPostgresClient: () => ({
        ...createFakeDb(),
        query,
      }),
    })

    await expect(runtime.checkReadiness()).resolves.toBeUndefined()
    expect(querySpy).toHaveBeenCalledWith(
      "SELECT value FROM schema_meta WHERE key = 'schema_version'",
    )
  })

  it.each([
    undefined,
    '10',
    '11',
    '12',
    '13',
    '14',
    '15',
    '16',
    '17',
    '18junk',
    ' 18 ',
  ])(
    'rejects missing or non-canonical Team schema version %s',
    async (schemaVersion) => {
      const query = async <T>(): Promise<T[]> =>
        (schemaVersion === undefined ? [] : [{ value: schemaVersion }]) as T[]
      const runtime = await createTeamRepositoryRuntime({
        env: {
          DEVFLOW_DATABASE_URL: 'postgres://devflow:secret@localhost:5432/devflow',
        },
        logger: { info: vi.fn() },
        createPostgresClient: () => ({
          ...createFakeDb(),
          query,
        }),
      })

      await expect(runtime.checkReadiness()).rejects.toThrow(
        'Team repository schema is not ready.',
      )
    },
  )
})
