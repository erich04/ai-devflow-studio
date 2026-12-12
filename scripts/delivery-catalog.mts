import { readPlan } from './read-plan.ts'
import path from 'node:path'
import { compileDeliveryPlan, publishDeliveryPlan, readDeliveryArtifact } from '../apps/worker/src/runner/verified-delivery.ts'

const [, , action, root, value, ...rest] = process.argv
if (rest.length || !root || !path.isAbsolute(root) || !value || !['publish', 'inspect'].includes(action ?? ''))
  throw new Error('Expected publish <absolute private directory> <plan.json> or inspect <absolute private directory> <artifact sha256>')
if (action === 'publish') {
  const plan = await readPlan(value, 1024 * 1024)
  const compiled = compileDeliveryPlan(plan)
  const deliveryDigest = await publishDeliveryPlan(root, plan)
  console.log(JSON.stringify({ deliveryDigest, orgId: compiled.orgId, projectId: compiled.projectId,
    cases: compiled.cases.map(({ id, criterionId, kind, probe, paths }) => ({ id, criterionId, kind, layer: probe?.layer ?? 'cli', paths })) }, null, 2))
} else {
  // Explicit operator action. Never apply generated code to a checkout or publish to a remote.
  console.log(JSON.stringify(await readDeliveryArtifact(root, value), null, 2))
}
