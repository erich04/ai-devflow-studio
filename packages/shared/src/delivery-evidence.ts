import {
  deliveryReceipt, digestExecutionJson, verifyExecutionJobPayload, executionDigest, executionIdentifier, executionInteger, executionRecord,
  type ExecutionJob,
} from './execution-job'

/** Host references only. No previous user prompts, model prose, source or oracle may cross this boundary. */
export type DeliveryReference = {
  id:string; leaseEpoch:number; inputDigest:string; deliveryDigest:string; artifactDigest:string; casesDigest:string
  updatedAt:string; repaired:string[]
}
export const deliveryHistoryLimit = 32
export type DeliveryHistory = { evidence:DeliveryReference[]; quarantined:number; invalid:number }

export async function verifiedReference(job:ExecutionJob):Promise<DeliveryReference | null> {
  if (job.status !== 'completed' || job.executorKind !== 'native' || job.sandboxMode !== 'docker' ||
      !job.payload.deliveryDigest || !job.resultSummary) return null
  try {
    if (!await verifyExecutionJobPayload(job) ||
        await digestExecutionJson(job.resultSummary) !== job.resultDigest) return null
    const raw = executionRecord(job.resultSummary.verification)
    const { cases, artifactDigest, deliveryDigest, leaseEpoch } = deliveryReceipt(raw, executionDigest(job.payload.deliveryDigest), job.leaseEpoch)
    const repaired = new Set<string>()
    if (Array.isArray(raw.repairs)) for (const repair of raw.repairs.slice(0,2)) {
      const { failed } = executionRecord(repair)
      if (Array.isArray(failed)) for (const issue of failed.slice(0,24)) {
        const { id } = executionRecord(issue)
        if (typeof id === 'string' && cases.some(row => row.id === id)) repaired.add(id)
      }
    }
    return { id:job.id, inputDigest:job.inputDigest, deliveryDigest, artifactDigest, leaseEpoch,
      updatedAt:job.updatedAt, casesDigest:await digestExecutionJson(cases), repaired:[...repaired] }
  } catch { return null }
}

export function parseDeliveryHistory(value:unknown):DeliveryHistory {
  const data = executionRecord(value)
  const count = (n:unknown) => n === 0 ? 0 : executionInteger(n,'count',deliveryHistoryLimit)
  const quarantined = count(data.quarantined), invalid = count(data.invalid)
  if (!Array.isArray(data.evidence) || data.evidence.length + invalid + quarantined > deliveryHistoryLimit)
    throw new Error('Invalid delivery history')
  const evidence = data.evidence.map(item => {
    const row = executionRecord(item)
    if (typeof row.updatedAt !== 'string' || !Number.isFinite(Date.parse(row.updatedAt)) ||
        !Array.isArray(row.repaired) || row.repaired.length > 24) throw new Error('Invalid delivery reference')
    return { id:executionIdentifier(row.id,'job'), leaseEpoch:executionInteger(row.leaseEpoch,'epoch'),
      updatedAt:row.updatedAt, inputDigest:executionDigest(row.inputDigest), deliveryDigest:executionDigest(row.deliveryDigest),
      artifactDigest:executionDigest(row.artifactDigest), casesDigest:executionDigest(row.casesDigest),
      repaired:row.repaired.map(id=>executionIdentifier(id,'case')) }
  })
  return { evidence, quarantined, invalid }
}
