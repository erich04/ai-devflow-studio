import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { compileDeliveryPlan, publishDeliveryPlan, readDeliveryArtifact } from '../apps/worker/src/runner/verified-delivery.ts'

const [, , action, root, value] = process.argv
if (!root || !path.isAbsolute(root) || !value || !['publish', 'inspect'].includes(action ?? ''))
  throw new Error('Expected publish <absolute private directory> <plan.json> or inspect <absolute private directory> <artifact sha256>')
if (action === 'publish') {
  const plan: unknown = JSON.parse(await readFile(value, 'utf8'))
  const compiled = compileDeliveryPlan(plan)
  const deliveryDigest = await publishDeliveryPlan(root, plan)
  console.log(JSON.stringify({ deliveryDigest, orgId: compiled.orgId, projectId: compiled.projectId,
    cases: compiled.cases.map(({ id, criterionId, kind }) => ({ id, criterionId, kind })) }, null, 2))
} else {
  // Explicit operator action. Never apply generated code to a checkout or publish to a remote.
  console.log(JSON.stringify(await readDeliveryArtifact(root, value), null, 2))
}
