import type { TeamDbConnectionProvider } from './client'

export type TeamDbTransactionClient = {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>
}

export type TeamDbTransactionOptions = {
  isolationLevel?: 'repeatable_read'
}

export async function withTeamDbTransaction<T>(
  provider: TeamDbConnectionProvider,
  work: (db: TeamDbTransactionClient) => Promise<T>,
  options: TeamDbTransactionOptions = {},
): Promise<T> {
  const noFailure = Symbol('no transaction failure')
  const connection = await provider.checkout()
  // Nested repository calls can fan out on the same checked-out connection.
  // Queue at the transaction boundary, including pre-bound tenant clients.
  let accepting = true
  let drain = Promise.resolve()
  let aborted: unknown | typeof noFailure = noFailure
  const queryClient: TeamDbTransactionClient = {
    query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      if (!accepting) return Promise.reject(new Error('Transaction is closed'))
      const next = drain.then(() => connection.query<T>(sql, params))
      // Preserve each caller's rejection. PostgreSQL can acknowledge a COMMIT
      // as ROLLBACK after a swallowed statement error. Only an actual rollback
      // to a savepoint permits that transaction to continue.
      drain = next.then(() => {
        if (/^\s*ROLLBACK(?:\s+(?:WORK|TRANSACTION))?\s+TO\b/iu.test(sql)) aborted = noFailure
      }, error => {
        if (aborted === noFailure) aborted = error
      })
      return next
    },
  }

  let transactionOpen = false
  let discard = true
  let failure: unknown | typeof noFailure = noFailure
  let result: T | undefined

  try {
    await connection.query(
      options.isolationLevel === 'repeatable_read'
        ? 'BEGIN ISOLATION LEVEL REPEATABLE READ'
        : 'BEGIN',
    )
    transactionOpen = true
    discard = false
    try {
      result = await work(queryClient)
    } finally {
      accepting = false
      await drain
    }
    if (aborted !== noFailure) throw aborted
    await connection.query('COMMIT')
    transactionOpen = false
  } catch (error) {
    failure = error
    if (transactionOpen) {
      try {
        await connection.query('ROLLBACK')
      } catch {
        // Preserve the original failure and never recycle a live transaction.
        discard = true
      }
    }
  } finally {
    try {
      await connection.release(discard)
    } catch (error) {
      if (failure === noFailure) {
        failure = error
      }
    }
  }

  if (failure !== noFailure) {
    throw failure
  }
  return result as T
}
