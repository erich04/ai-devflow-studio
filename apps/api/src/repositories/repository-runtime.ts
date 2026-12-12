import {
  redactConnectionString,
  resolveTeamDbConfig,
  type TeamDbConfig,
  type TeamDbRepositoryClient,
} from '../db/client'
import { resolveDevFlowRuntimeFlags } from '@ai-devflow/shared'
import { resolveGitHubRepositoryAssignments } from '../github-organization-access'
import { createPostgresPoolClient } from '../db/postgres-client'
import { teamMigrationCatalog } from '../db/migrate'
import { PostgresGitHubDeliveryStore, type GitHubWebhookOptions } from '../routes/github-webhook-routes'
import { createPostgresTeamRepository } from './postgres-team-repository'
import { PostgresExecutionJobRepository } from './postgres-execution-job-repository'
import { SeedExecutionJobRepository } from './seed-execution-job-repository'
import type { ExecutionJobRepository } from './execution-job-repository'
import { createSeedTeamRepository, type TeamRepository } from './team-repository'

export type TeamRepositorySource = 'seed' | 'postgres'

export type TeamRepositoryRuntime = {
  source: TeamRepositorySource
  repository: TeamRepository
  executionJobRepository: ExecutionJobRepository
  githubWebhookDeliveries?: GitHubWebhookOptions['deliveries']
  checkReadiness(): Promise<void>
  close(): Promise<void>
}

const currentTeamSchemaVersion = teamMigrationCatalog.at(-1)!.version

export type TeamRepositoryRuntimeOptions = {
  env?: Record<string, string | undefined>
  createPostgresClient?: (config: TeamDbConfig) => TeamDbRepositoryClient
  logger?: Pick<Console, 'info'>
}

export async function createTeamRepositoryRuntime(
  options: TeamRepositoryRuntimeOptions = {},
): Promise<TeamRepositoryRuntime> {
  const env = options.env ?? process.env
  const logger = options.logger ?? console
  const config = resolveTeamDbConfig(env)
  const flags = resolveDevFlowRuntimeFlags(env)

  if (!config) {
    if (!flags.demoDataEnabled) {
      throw new Error(
        'Set DEVFLOW_DATABASE_URL or DATABASE_URL before starting the DevFlow API, or explicitly set DEVFLOW_ENABLE_DEMO_DATA=true to use the seed repository.',
      )
    }

    logger.info('AI DevFlow API using seed team repository.')
    const repository = createSeedTeamRepository()
    return {
      source: 'seed',
      repository,
      executionJobRepository: new SeedExecutionJobRepository({
        projectExists: async (orgId, projectId) =>
          (await repository.security.projectOrganization(orgId, projectId)) === orgId,
        workRequestExists: async (orgId, projectId, workRequestId) => {
          const scope = await repository.security.resourceScope(orgId, 'work', workRequestId)
          return scope?.orgId === orgId && scope.projectId === projectId
        },
      }),
      async checkReadiness() {
        return undefined
      },
      async close() {
        return undefined
      },
    }
  }

  const githubRepositoryAssignments = resolveGitHubRepositoryAssignments(env['DEVFLOW_GITHUB_REPOSITORY_ASSIGNMENTS'])
  const db = options.createPostgresClient
    ? options.createPostgresClient(config)
    : createPostgresPoolClient(config)

  logger.info(
    `AI DevFlow API using Postgres team repository: ${redactConnectionString(config.connectionString)}`,
  )

  return {
    source: 'postgres',
    repository: createPostgresTeamRepository(db, {
      fakeRuntimeEnabled: flags.fakeRuntimeEnabled,
      multiOrganizationEnabled: env['DEVFLOW_MULTI_ORGANIZATION_ENABLED']?.trim().toLowerCase() === 'true',
      githubRepositoryAssignments,
    }),
    executionJobRepository: new PostgresExecutionJobRepository(db),
    githubWebhookDeliveries: new PostgresGitHubDeliveryStore(db),
    async checkReadiness() {
      const [row] = await db.query<{ value: string }>(
        "SELECT value FROM schema_meta WHERE key = 'schema_version'",
      )
      if (row?.value !== String(currentTeamSchemaVersion)) {
        throw new Error('Team repository schema is not ready.')
      }
    },
    async close() {
      await db.close()
    },
  }
}
