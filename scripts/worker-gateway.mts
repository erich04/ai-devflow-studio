import { readFile } from 'node:fs/promises'
import { parseGatewayPolicy } from '../packages/shared/src/model-gateway.ts'
import { resolveTeamDbConfig } from '../apps/api/src/db/client.ts'
import { createPostgresPoolClient } from '../apps/api/src/db/postgres-client.ts'
import {
  applyGatewayPolicy,
  readGatewayHealth,
  removeGatewayPolicy,
} from '../apps/api/src/repositories/model-gateway.ts'

const args = process.argv.slice(2)
if (!((args.length === 2 && ['--show', '--apply'].includes(args[0]!)) || (args.length === 3 && args[0] === '--remove')))
  throw Error('Usage: workers:gateway --show ORG | --apply POLICY.json | --remove ORG REVISION')
const config = resolveTeamDbConfig({ DEVFLOW_DATABASE_URL: process.env.DEVFLOW_DATABASE_URL })
if (!config) throw Error('Set DEVFLOW_DATABASE_URL for an operator connection')
const db = createPostgresPoolClient(config)
try {
  let orgId = args[1]!
  if (args[0] === '--apply') {
    const policy = parseGatewayPolicy(JSON.parse(await readFile(args[1]!, 'utf8')))
    await applyGatewayPolicy(db, policy)
    orgId = policy.orgId
  } else if (args[0] === '--remove') await removeGatewayPolicy(db, orgId, args[2]!)
  console.log(JSON.stringify(await readGatewayHealth(db, orgId), null, 2))
} finally {
  await db.close()
}
