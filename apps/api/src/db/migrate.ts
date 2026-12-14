import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveTeamDbConfig } from './client'
import { createPostgresPoolClient } from './postgres-client'
import type { TeamDbCheckedOutClient, TeamDbConnectionProvider } from './client'

const MIGRATION_LOCK_SQL = "SELECT pg_advisory_lock(hashtext('ai-devflow-team-migrations'))"
const MIGRATION_UNLOCK_SQL = "SELECT pg_advisory_unlock(hashtext('ai-devflow-team-migrations'))"
const MIGRATION_HISTORY_TABLE = 'team_schema_migrations'
const BASELINE_SCHEMA_VERSION = 7

export type TeamMigration = {
  version: number
  name: string
  sql: string
}

export type TeamMigrationRunResult = {
  schemaVersion: number
  appliedVersions: number[]
  adoptedVersions: number[]
  statementsExecuted: number
}

export const teamMigrationCatalog = [
  { version: 7, name: '0001_initial', fileName: '0001_initial.sql' },
  {
    version: 8,
    name: '0008_v14_work_authority',
    fileName: '0008_v14_work_authority.sql',
  },
  {
    version: 9,
    name: '0009_harden_work_request_timeline',
    fileName: '0009_harden_work_request_timeline.sql',
  },
  {
    version: 10,
    name: '0010_harden_gate_command_delivery',
    fileName: '0010_harden_gate_command_delivery.sql',
  },
  {
    version: 11,
    name: '0011_github_delivery',
    fileName: '0011_github_delivery.sql',
  },
  {
    version: 12,
    name: '0012_github_delivery_attempts',
    fileName: '0012_github_delivery_attempts.sql',
  },
  {
    version: 13,
    name: '0013_github_credential_provider_expiry',
    fileName: '0013_github_credential_provider_expiry.sql',
  },
  {
    version: 14,
    name: '0014_github_pull_request_retry_after',
    fileName: '0014_github_pull_request_retry_after.sql',
  },
  {
    version: 15,
    name: '0015_github_verified_publication_adoption',
    fileName: '0015_github_verified_publication_adoption.sql',
  },
  {
    version: 16,
    name: '0016_agent_runtime_team_projection',
    fileName: '0016_agent_runtime_team_projection.sql',
  },
  {
    version: 17,
    name: '0017_agent_memory_team_projection',
    fileName: '0017_agent_memory_team_projection.sql',
  },
  {
    version: 18,
    name: '0018_agent_memory_projection_quality_version',
    fileName: '0018_agent_memory_projection_quality_version.sql',
  },
  {
    version: 19,
    name: '0019_agent_coordination_team_projection',
    fileName: '0019_agent_coordination_team_projection.sql',
  },
  {
    version: 20,
    name: '0020_local_development_auth',
    fileName: '0020_local_development_auth.sql',
  },
  {
    version: 21,
    name: '0021_native_coding_agent_engine',
    fileName: '0021_native_coding_agent_engine.sql',
  },
  {
    version: 22,
    name: '0022_agent_provider_identity',
    fileName: '0022_agent_provider_identity.sql',
  },
  {
    version: 23,
    name: '0023_secure_desktop_pairing',
    fileName: '0023_secure_desktop_pairing.sql',
  },
  {
    version: 24,
    name: '0024_agent_review_subject_manifest',
    fileName: '0024_agent_review_subject_manifest.sql',
  },
  {
    version: 25,
    name: '0025_runtime_cost_settlement',
    fileName: '0025_runtime_cost_settlement.sql',
  },
  { version: 26, name: '0026_stage_agent_usage', fileName: '0026_stage_agent_usage.sql' },
  { version: 27, name: '0027_gate_review_subject', fileName: '0027_gate_review_subject.sql' },
  { version: 28, name: '0028_github_delivery_path_collation', fileName: '0028_github_delivery_path_collation.sql' },
  { version: 29, name: '0029_organization_memberships', fileName: '0029_organization_memberships.sql' },
  { version: 30, name: '0030_model_call_budget', fileName: '0030_model_call_budget.sql' },
  { version: 31, name: '0031_model_cost_recovery', fileName: '0031_model_cost_recovery.sql' },
  { version: 32, name: '0032_model_budget_continuations', fileName: '0032_model_budget_continuations.sql' },
  { version: 33, name: '0033_multi_tenant_rls_quotas_audit', fileName: '0033_multi_tenant_rls_quotas_audit.sql' },
  { version: 34, name: '0034_execution_jobs_and_leases', fileName: '0034_execution_jobs_and_leases.sql' },
  { version: 35, name: '0035_ingress_webhooks', fileName: '0035_ingress_webhooks.sql' },
  { version: 36, name: '0036_execution_queue_limits', fileName: '0036_execution_queue_limits.sql' },
  { version: 37, name: '0037_delivery_lesson_reviews', fileName: '0037_delivery_lesson_reviews.sql' },
  { version: 38, name: '0038_worker_capacity', fileName: '0038_worker_capacity.sql' },
  { version: 39, name: '0039_worker_model_dispatch', fileName: '0039_worker_model_dispatch.sql' },
  { version: 40, name: '0040_worker_model_gateway', fileName: '0040_worker_model_gateway.sql' },
  { version: 41, name: '0041_run_collaboration', fileName: '0041_run_collaboration.sql' },
] as const

export function splitSqlStatements(sql: string): string[] {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((statement) => statement.trim())
    .filter(Boolean)
}

export async function readTeamMigrationCatalog(): Promise<TeamMigration[]> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  return Promise.all(teamMigrationCatalog.map(async (migration) => ({
    version: migration.version,
    name: migration.name,
    sql: await readFile(path.join(currentDir, 'migrations', migration.fileName), 'utf8'),
  })))
}

export function migrationChecksum(sql: string): string {
  const canonicalSql = sql.replace(/\r\n/g, '\n')
  return createHash('sha256').update(canonicalSql, 'utf8').digest('hex')
}

function migrationStatements(sql: string): string[] {
  const statements = splitSqlStatements(sql)
  if (statements[0]?.toUpperCase() === 'BEGIN') {
    statements.shift()
  }
  if (statements.at(-1)?.toUpperCase() === 'COMMIT') {
    statements.pop()
  }
  return statements
}

async function createMigrationHistoryTable(
  connection: TeamDbCheckedOutClient,
): Promise<void> {
  await connection.query(`
    CREATE TABLE IF NOT EXISTS ${MIGRATION_HISTORY_TABLE} (
      version integer PRIMARY KEY,
      name text NOT NULL,
      checksum text NOT NULL,
      adopted boolean NOT NULL DEFAULT false,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `)
}

async function recordMigration(
  connection: TeamDbCheckedOutClient,
  migration: TeamMigration,
  adopted: boolean,
): Promise<void> {
  await connection.query(
    `INSERT INTO ${MIGRATION_HISTORY_TABLE} (version, name, checksum, adopted)
     VALUES ($1, $2, $3, $4)`,
    [migration.version, migration.name, migrationChecksum(migration.sql), adopted],
  )
}

function validateMigrationCatalog(migrations: readonly TeamMigration[]): {
  baseline: TeamMigration
  latest: TeamMigration
} {
  const baseline = migrations[0]
  const latest = migrations.at(-1)
  if (!baseline || !latest || baseline.version !== BASELINE_SCHEMA_VERSION) {
    throw new Error(`Team migration catalog must start at baseline v${BASELINE_SCHEMA_VERSION}`)
  }
  for (const [index, migration] of migrations.entries()) {
    if (!Number.isSafeInteger(migration.version) || migration.version < BASELINE_SCHEMA_VERSION) {
      throw new Error(`Invalid Team migration version: ${migration.version}`)
    }
    if (index > 0 && migration.version <= migrations[index - 1]!.version) {
      throw new Error('Team migration catalog versions must be strictly increasing')
    }
  }
  return { baseline, latest }
}

async function applyMigration(
  connection: TeamDbCheckedOutClient,
  migration: TeamMigration,
): Promise<number> {
  const statements = migrationStatements(migration.sql)
  for (const statement of statements) {
    await connection.query(statement)
  }
  await connection.query(
    `INSERT INTO schema_meta (key, value) VALUES ('schema_version', $1)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`,
    [String(migration.version)],
  )
  return statements.length
}

export async function runTeamMigrations(
  db: TeamDbConnectionProvider,
  migrations: readonly TeamMigration[],
): Promise<TeamMigrationRunResult> {
  const { baseline, latest } = validateMigrationCatalog(migrations)
  const connection = await db.checkout()
  let lockAcquired = false
  let discard = false
  const noFailure = Symbol('migration cleanup succeeded')
  let failure: unknown | typeof noFailure = noFailure
  let transactionOpen = false
  let statementsExecuted = 0

  try {
    await connection.query(MIGRATION_LOCK_SQL)
    lockAcquired = true
    await connection.query('BEGIN')
    transactionOpen = true

    const [state] = await connection.query<{
      schema_meta_table: string | null
      migration_history_table: string | null
    }>(`
      SELECT
        to_regclass('schema_meta')::text AS schema_meta_table,
        to_regclass('${MIGRATION_HISTORY_TABLE}')::text AS migration_history_table
    `)

    const appliedVersions: number[] = []
    const adoptedVersions: number[] = []
    let currentVersion = 0

    if (state?.schema_meta_table) {
      const [versionRow] = await connection.query<{ value: string }>(
        "SELECT value FROM schema_meta WHERE key = 'schema_version'",
      )
      currentVersion = Number.parseInt(versionRow?.value ?? '', 10)
      if (currentVersion > latest.version) {
        throw new Error(
          `Team schema version ${currentVersion} is newer than supported version ${latest.version}`,
        )
      }
      if (!migrations.some((migration) => migration.version === currentVersion)) {
        throw new Error(`Unsupported Team schema version: ${versionRow?.value ?? 'missing'}`)
      }

      let history: Array<{ version: number; name: string; checksum: string }> = []
      if (state.migration_history_table) {
        history = await connection.query<{
          version: number
          name: string
          checksum: string
        }>(`
          SELECT version, name, checksum
          FROM ${MIGRATION_HISTORY_TABLE}
          ORDER BY version ASC
        `)
      } else {
        await createMigrationHistoryTable(connection)
      }

      const alreadyApplied = migrations.filter(
        (migration) => migration.version <= currentVersion,
      )
      if (history.length === 0) {
        for (const migration of alreadyApplied) {
          await recordMigration(connection, migration, true)
          adoptedVersions.push(migration.version)
        }
      } else {
        for (const migration of alreadyApplied) {
          const recorded = history.find((row) => row.version === migration.version)
          if (!recorded || recorded.name !== migration.name) {
            throw new Error(`Migration history is missing ${migration.name}`)
          }
          if (recorded.checksum !== migrationChecksum(migration.sql)) {
            throw new Error(`Migration checksum mismatch for ${migration.name}`)
          }
        }
        const historyAhead = history.find((row) => row.version > currentVersion)
        if (historyAhead) {
          throw new Error(
            `Migration history version ${historyAhead.version} is ahead of schema version ${currentVersion}`,
          )
        }
      }
    } else {
      statementsExecuted += await applyMigration(connection, baseline)
      appliedVersions.push(baseline.version)
      currentVersion = baseline.version
      await createMigrationHistoryTable(connection)
      await recordMigration(connection, baseline, false)
    }

    for (const migration of migrations) {
      if (migration.version <= currentVersion) {
        continue
      }
      statementsExecuted += await applyMigration(connection, migration)
      await recordMigration(connection, migration, false)
      appliedVersions.push(migration.version)
      currentVersion = migration.version
    }

    await connection.query('COMMIT')
    transactionOpen = false
    return {
      schemaVersion: currentVersion,
      appliedVersions,
      adoptedVersions,
      statementsExecuted,
    }
  } catch (error) {
    failure = error
    if (!transactionOpen) discard = true
    if (transactionOpen) {
      try { await connection.query('ROLLBACK') } catch { discard = true }
    }
    throw error
  } finally {
    // An advisory lock belongs to the session. If cleanup is uncertain,
    // discard the connection and preserve the original migration error.
    const migrationFailed = failure !== noFailure
    if (lockAcquired && !discard) {
      try {
        const [row] = await connection.query<{ pg_advisory_unlock: boolean }>(MIGRATION_UNLOCK_SQL)
        if (row?.pg_advisory_unlock !== true) throw new Error('Migration lock release was not confirmed')
      } catch (error) {
        discard = true
        if (failure === noFailure) failure = error
      }
    }
    try { await connection.release(discard) } catch (error) {
      if (failure === noFailure) failure = error
    }
    if (!migrationFailed && failure !== noFailure) throw failure
  }
}

async function main() {
  const config = resolveTeamDbConfig()
  if (!config) {
    throw new Error('Set DEVFLOW_DATABASE_URL or DATABASE_URL before running db:migrate.')
  }

  const db = createPostgresPoolClient(config)
  try {
    const result = await runTeamMigrations(db, await readTeamMigrationCatalog())
    console.log(
      `Team schema v${result.schemaVersion}; applied ${result.appliedVersions.length} migration(s) and ${result.statementsExecuted} statement(s).`,
    )
  } finally {
    await db.close()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
