import { readFile } from 'node:fs/promises'
import { resolveTeamDbConfig } from '../apps/api/src/db/client.ts'
import { createPostgresPoolClient } from '../apps/api/src/db/postgres-client.ts'
import { applyFleetPolicy, inspectFleet } from '../apps/api/src/repositories/worker-fleet.ts'

const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--apply'))
  throw Error('Usage: workers:capacity [--apply policy.json]')
const config = resolveTeamDbConfig({ DEVFLOW_DATABASE_URL: process.env.DEVFLOW_DATABASE_URL })
if (!config) throw Error('Set DEVFLOW_DATABASE_URL for an operator connection')
const db = createPostgresPoolClient(config)
try {
  if (args.length) await applyFleetPolicy(db, JSON.parse(await readFile(args[1]!, 'utf8')))
  console.log(JSON.stringify(await inspectFleet(db), null, 2))
} finally {
  await db.close()
}
