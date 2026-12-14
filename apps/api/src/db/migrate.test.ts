import { describe, expect, it } from 'vitest'
import {
  migrationChecksum,
  readTeamMigrationCatalog,
  runTeamMigrations,
  splitSqlStatements,
  teamMigrationCatalog,
} from './migrate'

class FakeConnection {
  readonly calls: Array<{ sql: string; params: unknown[] }> = []
  releaseCount = 0

  constructor(private readonly state: {
    schemaVersion?: number
    historyExists?: boolean
    historyRows?: Array<{ version: number; name: string; checksum: string }>
    failOnSql?: string
  } = {}) {}

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    this.calls.push({ sql, params })
    if (sql === this.state.failOnSql) {
      throw new Error(`forced migration failure: ${sql}`)
    }
    if (sql.includes('pg_advisory_unlock')) return [{ pg_advisory_unlock: true } as T]
    if (sql.includes("to_regclass('schema_meta')")) {
      return [{
        schema_meta_table: this.state.schemaVersion === undefined ? null : 'schema_meta',
        migration_history_table: this.state.historyExists ? 'team_schema_migrations' : null,
      } as T]
    }
    if (sql.includes("FROM schema_meta WHERE key = 'schema_version'")) {
      return this.state.schemaVersion === undefined
        ? []
        : [{ value: String(this.state.schemaVersion) } as T]
    }
    if (sql.includes('FROM team_schema_migrations')) {
      return (this.state.historyRows ?? []) as T[]
    }
    return []
  }

  release(): void {
    this.releaseCount += 1
  }
}

class FakePool {
  checkoutCount = 0

  constructor(readonly connection: FakeConnection) {}

  async checkout(): Promise<FakeConnection> {
    this.checkoutCount += 1
    return this.connection
  }
}

describe('team database migration runner', () => {
  it('splits SQL migration files into executable statements', () => {
    expect(splitSqlStatements('BEGIN;\nCREATE TABLE demo (id text);\nCOMMIT;\n')).toEqual([
      'BEGIN',
      'CREATE TABLE demo (id text)',
      'COMMIT',
    ])
  })

  it('computes the same immutable checksum for LF and CRLF migration SQL', () => {
    const lfSql = 'BEGIN;\nSELECT 1;\nCOMMIT;\n'
    const crlfSql = lfSql.replace(/\n/g, '\r\n')

    expect(migrationChecksum(crlfSql)).toBe(migrationChecksum(lfSql))
  })

  it('catalogs the frozen v7 baseline before the V1.4 migration', async () => {
    expect(teamMigrationCatalog).toEqual([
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
    ])

    const [
      baseline,
      v14,
      workRequestHardening,
      gateCommandHardening,
      githubDelivery,
      githubDeliveryAttempts,
      githubCredentialProviderExpiry,
      githubPullRequestRetryAfter,
      githubVerifiedPublicationAdoption,
      agentRuntimeTeamProjection,
      agentMemoryTeamProjection,
      agentMemoryProjectionQualityVersion,
      agentCoordinationTeamProjection,
      localDevelopmentAuth,
      nativeCodingAgentEngine,
      agentProviderIdentity,
      secureDesktopPairing,
      agentReviewSubjectManifest,
      runtimeCostSettlement,
    ] = await readTeamMigrationCatalog()
    expect(baseline).toMatchObject({ version: 7, name: '0001_initial' })
    expect(baseline?.sql).toMatch(/^BEGIN;/)
    expect(migrationChecksum(baseline?.sql ?? '')).toMatch(/^[a-f0-9]{64}$/)
    expect(v14).toMatchObject({ version: 8, name: '0008_v14_work_authority' })
    expect(v14?.sql).not.toMatch(/^BEGIN;/)
    expect(workRequestHardening).toMatchObject({
      version: 9,
      name: '0009_harden_work_request_timeline',
    })
    expect(gateCommandHardening).toMatchObject({
      version: 10,
      name: '0010_harden_gate_command_delivery',
    })
    expect(migrationChecksum(gateCommandHardening?.sql ?? '')).toBe(
      '1de25f1b785f0b0c384d8bc5475040563812f9c8dd38f5b486aeb807296ae312',
    )
    expect(gateCommandHardening?.sql).toContain(
      'CREATE TABLE released_work_request_claims',
    )
    expect(githubDelivery).toMatchObject({
      version: 11,
      name: '0011_github_delivery',
    })
    expect(githubDelivery?.sql).toContain('CREATE TABLE github_delivery_requests')
    expect(githubDelivery?.sql).toContain('provider_created_at <= recorded_at')
    expect(githubDeliveryAttempts).toMatchObject({
      version: 12,
      name: '0012_github_delivery_attempts',
    })
    expect(githubDeliveryAttempts?.sql).toContain('ADD COLUMN delivery_series_key text')
    expect(githubDeliveryAttempts?.sql).toContain('ADD COLUMN delivery_attempt integer')
    expect(githubDeliveryAttempts?.sql).toContain(
      'UNIQUE (organization_id, project_id, delivery_series_key, delivery_attempt)',
    )
    expect(githubCredentialProviderExpiry).toMatchObject({
      version: 13,
      name: '0013_github_credential_provider_expiry',
    })
    expect(githubCredentialProviderExpiry?.sql).toContain(
      'provider_expiry_contract_version',
    )
    expect(githubPullRequestRetryAfter).toMatchObject({
      version: 14,
      name: '0014_github_pull_request_retry_after',
    })
    expect(githubPullRequestRetryAfter?.sql).toContain('provider_retry_not_before')
    expect(githubVerifiedPublicationAdoption).toMatchObject({
      version: 15,
      name: '0015_github_verified_publication_adoption',
    })
    expect(githubVerifiedPublicationAdoption?.sql).toContain(
      'source_publication_id',
    )
    expect(agentRuntimeTeamProjection).toMatchObject({
      version: 16,
      name: '0016_agent_runtime_team_projection',
    })
    expect(agentRuntimeTeamProjection?.sql).toContain(
      'CREATE TABLE agent_runtime_projection_audits',
    )
    expect(agentMemoryTeamProjection).toMatchObject({
      version: 17,
      name: '0017_agent_memory_team_projection',
    })
    expect(agentMemoryTeamProjection?.sql).toContain(
      'CREATE TABLE agent_memory_projection_audits',
    )
    expect(agentMemoryProjectionQualityVersion).toMatchObject({
      version: 18,
      name: '0018_agent_memory_projection_quality_version',
    })
    expect(agentMemoryProjectionQualityVersion?.sql).toContain(
      'PRIMARY KEY (memory_id, head_version, quality_version)',
    )
    expect(agentCoordinationTeamProjection).toMatchObject({
      version: 19,
      name: '0019_agent_coordination_team_projection',
    })
    expect(localDevelopmentAuth).toMatchObject({
      version: 20,
      name: '0020_local_development_auth',
    })
    expect(nativeCodingAgentEngine).toMatchObject({
      version: 21,
      name: '0021_native_coding_agent_engine',
    })
    expect(agentProviderIdentity).toMatchObject({
      version: 22,
      name: '0022_agent_provider_identity',
    })
    expect(agentProviderIdentity?.sql).toContain('SET provider_name = CASE')
    expect(secureDesktopPairing).toMatchObject({
      version: 23,
      name: '0023_secure_desktop_pairing',
    })
    expect(secureDesktopPairing?.sql).toContain("SET issued_role = 'lead'")
    expect(secureDesktopPairing?.sql).toContain('ADD COLUMN revoked_at timestamptz')
    expect(agentReviewSubjectManifest).toMatchObject({
      version: 24,
      name: '0024_agent_review_subject_manifest',
    })
    expect(agentReviewSubjectManifest?.sql).toContain('ADD COLUMN IF NOT EXISTS context_manifest jsonb')
    expect(runtimeCostSettlement).toMatchObject({
      version: 25,
      name: '0025_runtime_cost_settlement',
    })
    expect(runtimeCostSettlement?.sql).toContain('ADD COLUMN IF NOT EXISTS cost_details jsonb')
    expect(localDevelopmentAuth?.sql).toContain("'local-development'")
    expect(localDevelopmentAuth?.sql).toContain('auth_accounts_provider_check')

    const catalog = await readTeamMigrationCatalog()
    const v33 = catalog.find((migration) => migration.version === 33)
    const v34 = catalog.find((migration) => migration.version === 34)
    const v35 = catalog.find((migration) => migration.version === 35)
    expect(v33).toMatchObject({ version: 33, name: '0033_multi_tenant_rls_quotas_audit' })
    expect(v34).toMatchObject({ version: 34, name: '0034_execution_jobs_and_leases' })
    expect(v35).toMatchObject({ version: 35, name: '0035_ingress_webhooks' })
    expect(v35?.sql).toContain('CREATE TABLE github_webhook_deliveries')
    expect(v35?.sql).toContain('ALTER TABLE github_webhook_deliveries FORCE ROW LEVEL SECURITY')
    expect(
      splitSqlStatements(v33?.sql ?? '').filter((statement) =>
        statement.includes('CREATE FUNCTION maintain_tenant_auth_route'),
      ),
    ).toHaveLength(1)
    expect(
      splitSqlStatements(v34?.sql ?? '').filter((statement) =>
        statement.includes('CREATE FUNCTION reject_execution_event_change'),
      ),
    ).toHaveLength(1)
  })

  it('orders the v10 Gate backfill before validation and keeps its SQL function atomic', async () => {
    const hardening = (await readTeamMigrationCatalog()).find(
      (migration) => migration.version === 10,
    )
    const statements = splitSqlStatements(hardening?.sql ?? '')
    const addEvaluatedAt = statements.findIndex((statement) =>
      statement.includes('ADD COLUMN evaluated_at timestamptz'),
    )
    const backfillEvaluatedAt = statements.findIndex((statement) =>
      statement.includes('SET evaluated_at = created_at'),
    )
    const requireEvaluatedAt = statements.findIndex((statement) =>
      statement.includes('ALTER COLUMN evaluated_at SET NOT NULL'),
    )
    const validateCommands = statements.findIndex((statement) =>
      statement.includes('ADD CONSTRAINT gate_commands_version_positive'),
    )

    expect(addEvaluatedAt).toBeGreaterThanOrEqual(0)
    expect(backfillEvaluatedAt).toBeGreaterThan(addEvaluatedAt)
    expect(requireEvaluatedAt).toBeGreaterThan(backfillEvaluatedAt)
    expect(validateCommands).toBeGreaterThan(requireEvaluatedAt)
    expect(
      statements.filter((statement) =>
        statement.includes('CREATE FUNCTION gate_command_blocker_ids_are_bounded'),
      ),
    ).toHaveLength(1)
    expect(hardening?.sql).not.toMatch(/^\s*(?:DELETE FROM|TRUNCATE TABLE)\b/im)
  })

  it('runs a fresh baseline inside one checked-out client and filters its outer transaction', async () => {
    const connection = new FakeConnection()
    const pool = new FakePool(connection)

    await runTeamMigrations(pool, [{
      version: 7,
      name: '0001_initial',
      sql: 'BEGIN;\nSELECT 1;\nCOMMIT;\n',
    }])

    expect(pool.checkoutCount).toBe(1)
    expect(connection.calls.filter(({ sql }) => sql === 'BEGIN')).toHaveLength(1)
    expect(connection.calls.filter(({ sql }) => sql === 'COMMIT')).toHaveLength(1)
    expect(connection.calls.map(({ sql }) => sql)).toContain('SELECT 1')
    expect(connection.calls.at(-1)?.sql).toContain('pg_advisory_unlock')
    expect(connection.releaseCount).toBe(1)
  })

  it('adopts an existing v7 schema that predates migration history without replaying the baseline', async () => {
    const connection = new FakeConnection({ schemaVersion: 7 })
    const pool = new FakePool(connection)

    const result = await runTeamMigrations(pool, [{
      version: 7,
      name: '0001_initial',
      sql: 'BEGIN;\nSELECT baseline_side_effect();\nCOMMIT;\n',
    }])

    expect(result).toMatchObject({
      schemaVersion: 7,
      appliedVersions: [],
      adoptedVersions: [7],
      statementsExecuted: 0,
    })
    expect(connection.calls.map(({ sql }) => sql)).not.toContain('SELECT baseline_side_effect()')
    expect(connection.calls).toContainEqual(expect.objectContaining({
      params: [7, '0001_initial', expect.any(String), true],
    }))
  })

  it('rejects a database schema newer than the migration catalog and still unlocks the session', async () => {
    const connection = new FakeConnection({ schemaVersion: 8 })
    const pool = new FakePool(connection)

    await expect(runTeamMigrations(pool, [{
      version: 7,
      name: '0001_initial',
      sql: 'BEGIN;\nSELECT 1;\nCOMMIT;\n',
    }])).rejects.toThrow(/newer than supported/i)

    expect(connection.calls.map(({ sql }) => sql)).toContain('ROLLBACK')
    expect(connection.calls.at(-1)?.sql).toContain('pg_advisory_unlock')
    expect(connection.releaseCount).toBe(1)
  })

  it('rejects checksum drift for an already recorded migration', async () => {
    const connection = new FakeConnection({
      schemaVersion: 7,
      historyExists: true,
      historyRows: [{
        version: 7,
        name: '0001_initial',
        checksum: 'tampered-checksum',
      }],
    })
    const pool = new FakePool(connection)

    await expect(runTeamMigrations(pool, [{
      version: 7,
      name: '0001_initial',
      sql: 'BEGIN;\nSELECT 1;\nCOMMIT;\n',
    }])).rejects.toThrow(/checksum.*0001_initial/i)

    expect(connection.calls.map(({ sql }) => sql)).toContain('ROLLBACK')
    expect(connection.calls.at(-1)?.sql).toContain('pg_advisory_unlock')
    expect(connection.releaseCount).toBe(1)
  })

  it('applies only catalog entries newer than the recorded v7 baseline', async () => {
    const baselineSql = 'BEGIN;\nSELECT baseline_side_effect();\nCOMMIT;\n'
    const connection = new FakeConnection({
      schemaVersion: 7,
      historyExists: true,
      historyRows: [{
        version: 7,
        name: '0001_initial',
        checksum: migrationChecksum(baselineSql),
      }],
    })
    const pool = new FakePool(connection)

    const result = await runTeamMigrations(pool, [
      { version: 7, name: '0001_initial', sql: baselineSql },
      { version: 8, name: '0002_example', sql: 'SELECT apply_example_v8();\n' },
    ])

    expect(result).toMatchObject({
      schemaVersion: 8,
      appliedVersions: [8],
      adoptedVersions: [],
      statementsExecuted: 1,
    })
    expect(connection.calls.map(({ sql }) => sql)).not.toContain('SELECT baseline_side_effect()')
    expect(connection.calls.map(({ sql }) => sql)).toContain('SELECT apply_example_v8()')
  })

  it('treats an already recorded latest catalog version as a no-op', async () => {
    const baselineSql = 'BEGIN;\nSELECT baseline_side_effect();\nCOMMIT;\n'
    const nextSql = 'SELECT apply_example_v8();\n'
    const connection = new FakeConnection({
      schemaVersion: 8,
      historyExists: true,
      historyRows: [
        {
          version: 7,
          name: '0001_initial',
          checksum: migrationChecksum(baselineSql),
        },
        {
          version: 8,
          name: '0002_example',
          checksum: migrationChecksum(nextSql),
        },
      ],
    })
    const pool = new FakePool(connection)

    const result = await runTeamMigrations(pool, [
      { version: 7, name: '0001_initial', sql: baselineSql },
      { version: 8, name: '0002_example', sql: nextSql },
    ])

    expect(result).toEqual({
      schemaVersion: 8,
      appliedVersions: [],
      adoptedVersions: [],
      statementsExecuted: 0,
    })
    expect(connection.calls.map(({ sql }) => sql)).not.toContain('SELECT baseline_side_effect()')
    expect(connection.calls.map(({ sql }) => sql)).not.toContain('SELECT apply_example_v8()')
  })

  it('rolls back a failed migration before unlocking and releasing the same client', async () => {
    const connection = new FakeConnection({ failOnSql: 'SELECT explode()' })
    const pool = new FakePool(connection)

    await expect(runTeamMigrations(pool, [{
      version: 7,
      name: '0001_initial',
      sql: 'BEGIN;\nSELECT explode();\nCOMMIT;\n',
    }])).rejects.toThrow('forced migration failure: SELECT explode()')

    expect(connection.calls.map(({ sql }) => sql)).toEqual(expect.arrayContaining([
      'BEGIN',
      'SELECT explode()',
      'ROLLBACK',
    ]))
    expect(connection.calls.map(({ sql }) => sql)).not.toContain('COMMIT')
    expect(connection.calls.at(-1)?.sql).toContain('pg_advisory_unlock')
    expect(connection.releaseCount).toBe(1)
  })

  it('rolls back all v10 hardening when legacy Gate rows fail constraint validation', async () => {
    const migrations = await readTeamMigrationCatalog()
    const hardening = migrations.find((migration) => migration.version === 10)
    const validationStatement = splitSqlStatements(hardening?.sql ?? '').find(
      (statement) => statement.includes(
        'ADD CONSTRAINT gate_commands_evaluation_status',
      ),
    )
    expect(validationStatement).toBeDefined()
    if (!validationStatement) {
      throw new Error('v10 Gate validation statement is missing')
    }
    expect(validationStatement).toContain(
      "expires_at <= created_at + interval '15 minutes'",
    )

    const historicalMigrations = migrations.filter(
      (migration) => migration.version <= 9,
    )
    const connection = new FakeConnection({
      schemaVersion: 9,
      historyExists: true,
      historyRows: historicalMigrations.map((migration) => ({
        version: migration.version,
        name: migration.name,
        checksum: migrationChecksum(migration.sql),
      })),
      failOnSql: validationStatement,
    })
    const pool = new FakePool(connection)

    await expect(runTeamMigrations(pool, migrations)).rejects.toThrow(
      /forced migration failure/,
    )

    expect(connection.calls.map(({ sql }) => sql)).toContain('ROLLBACK')
    expect(connection.calls.map(({ sql }) => sql)).not.toContain('COMMIT')
    expect(connection.calls).not.toContainEqual(expect.objectContaining({
      sql: expect.stringContaining("VALUES ('schema_version', $1)"),
      params: ['10'],
    }))
    expect(connection.calls).not.toContainEqual(expect.objectContaining({
      params: [
        10,
        '0010_harden_gate_command_delivery',
        expect.any(String),
        false,
      ],
    }))
    expect(connection.calls.at(-1)?.sql).toContain('pg_advisory_unlock')
    expect(connection.releaseCount).toBe(1)
  })

  it('rolls back v10 when a legacy Gate command used non-browser auth', async () => {
    const migrations = await readTeamMigrationCatalog()
    const hardening = migrations.find((migration) => migration.version === 10)
    const authValidationStatement = splitSqlStatements(
      hardening?.sql ?? '',
    ).find((statement) => statement.includes(
      'ADD CONSTRAINT gate_commands_browser_write_auth',
    ))
    expect(authValidationStatement).toContain("auth_kind = 'session_cookie'")
    expect(authValidationStatement).toContain(
      'auth_token_record_id IS NULL',
    )
    if (!authValidationStatement) {
      throw new Error('v10 Gate browser-write validation statement is missing')
    }

    const historicalMigrations = migrations.filter(
      (migration) => migration.version <= 9,
    )
    const connection = new FakeConnection({
      schemaVersion: 9,
      historyExists: true,
      historyRows: historicalMigrations.map((migration) => ({
        version: migration.version,
        name: migration.name,
        checksum: migrationChecksum(migration.sql),
      })),
      failOnSql: authValidationStatement,
    })

    await expect(
      runTeamMigrations(new FakePool(connection), migrations),
    ).rejects.toThrow(/forced migration failure/)

    expect(connection.calls.map(({ sql }) => sql)).toContain('ROLLBACK')
    expect(connection.calls.map(({ sql }) => sql)).not.toContain('COMMIT')
    expect(connection.calls).not.toContainEqual(expect.objectContaining({
      sql: expect.stringContaining("VALUES ('schema_version', $1)"),
      params: ['10'],
    }))
    expect(connection.calls).not.toContainEqual(expect.objectContaining({
      params: [
        10,
        '0010_harden_gate_command_delivery',
        expect.any(String),
        false,
      ],
    }))
    expect(connection.calls.at(-1)?.sql).toContain('pg_advisory_unlock')
    expect(connection.releaseCount).toBe(1)
  })

  it('rolls back v10 when a legacy Gate receipt exceeds the bounded lease', async () => {
    const migrations = await readTeamMigrationCatalog()
    const hardening = migrations.find((migration) => migration.version === 10)
    const receiptValidationStatement = splitSqlStatements(
      hardening?.sql ?? '',
    ).find((statement) => statement.includes(
      'ADD CONSTRAINT gate_command_receipts_identifiers_bounded',
    ))
    expect(receiptValidationStatement).toContain(
      "lease_expires_at <= leased_at + interval '60 seconds'",
    )
    if (!receiptValidationStatement) {
      throw new Error('v10 Gate receipt validation statement is missing')
    }

    const historicalMigrations = migrations.filter(
      (migration) => migration.version <= 9,
    )
    const connection = new FakeConnection({
      schemaVersion: 9,
      historyExists: true,
      historyRows: historicalMigrations.map((migration) => ({
        version: migration.version,
        name: migration.name,
        checksum: migrationChecksum(migration.sql),
      })),
      failOnSql: receiptValidationStatement,
    })

    await expect(
      runTeamMigrations(new FakePool(connection), migrations),
    ).rejects.toThrow(/forced migration failure/)

    expect(connection.calls.map(({ sql }) => sql)).toContain('ROLLBACK')
    expect(connection.calls.map(({ sql }) => sql)).not.toContain('COMMIT')
    expect(connection.calls).not.toContainEqual(expect.objectContaining({
      params: [
        10,
        '0010_harden_gate_command_delivery',
        expect.any(String),
        false,
      ],
    }))
    expect(connection.calls.at(-1)?.sql).toContain('pg_advisory_unlock')
    expect(connection.releaseCount).toBe(1)
  })

  it('releases the checked-out client even when advisory unlock fails', async () => {
    const unlockSql = "SELECT pg_advisory_unlock(hashtext('ai-devflow-team-migrations'))"
    const connection = new FakeConnection({ failOnSql: unlockSql })
    const pool = new FakePool(connection)

    await expect(runTeamMigrations(pool, [{
      version: 7,
      name: '0001_initial',
      sql: 'BEGIN;\nSELECT 1;\nCOMMIT;\n',
    }])).rejects.toThrow(`forced migration failure: ${unlockSql}`)

    expect(connection.releaseCount).toBe(1)
  })
})

it.each(['rollback','unlock','unlock-missing'])('discards a migration connection after uncertain %s cleanup', async reason => {
  const releases: Array<boolean | undefined> = []
  const original = new Error('migration stopped')
  const pool = { checkout: async () => ({
    async query<T>(sql: string): Promise<T[]> {
      if (sql === 'SELECT broken()') throw original
      if (reason === 'rollback' && sql === 'ROLLBACK') throw new Error('disconnected')
      if (sql.includes('pg_advisory_unlock')) {
        if (reason === 'unlock') throw new Error('uncertain lock')
        if (reason === 'unlock-missing') return [{ pg_advisory_unlock: false } as T]
      }
      if (sql.includes("to_regclass('schema_meta')")) return [{ schema_meta_table: null, migration_history_table: null } as T]
      return []
    },
    release(discard?: boolean) { releases.push(discard) },
  }) }
  await expect(runTeamMigrations(pool, [
    { version: 7, name: '0001_initial', sql: 'BEGIN;\nSELECT broken();\nCOMMIT;\n' },
  ])).rejects.toBe(original)
  expect(releases).toEqual([true])
})

it('rejects a committed migration when the pool cannot confirm advisory lock release', async () => {
  const releases: Array<boolean | undefined> = []
  const db = new FakeConnection()
  const pool = { checkout: async () => ({
    query: <T>(sql: string, params?: unknown[]) => sql.includes('pg_advisory_unlock')
      ? Promise.resolve<T[]>([]) : db.query<T>(sql, params),
    release(discard?: boolean) { releases.push(discard) },
  }) }
  await expect(runTeamMigrations(pool, [
    { version: 7, name: '0001_initial', sql: 'BEGIN;\nSELECT 1;\nCOMMIT;\n' },
  ])).rejects.toThrow('Migration lock')
  expect(db.calls.at(-1)?.sql).toBe('COMMIT')
  expect(releases).toEqual([true])
})
