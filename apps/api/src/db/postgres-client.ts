import { Pool, type PoolConfig } from 'pg'
import {
  createTeamDbClient,
  type TeamDbConfig,
  type TeamDbPoolClient,
} from './client'

export function createPostgresPoolClient(config: TeamDbConfig): TeamDbPoolClient {
  const poolConfig: PoolConfig = {
    connectionString: config.connectionString,
    application_name: config.applicationName,
    statement_timeout: config.statementTimeoutMs,
    connectionTimeoutMillis: Math.min(config.statementTimeoutMs, 10_000),
  }

  const pool = new Pool(poolConfig)
  // An idle client may disconnect during failover. pg removes it before emitting the error.
  pool.on('error', () => console.error(JSON.stringify({ event: 'postgres_idle_disconnect' })))
  const client = createTeamDbClient(pool)

  return {
    ...client,
    async checkout() {
      const connection = await pool.connect()
      return {
        async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
          const result = await connection.query(sql, params)
          return result.rows as T[]
        },
        release(discard?: boolean): void {
          connection.release(discard)
        },
      }
    },
  }
}
