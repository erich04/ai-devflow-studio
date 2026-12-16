import { assessAgentReviewFreshness } from './agent-review'
import { sha256Text } from './digest'
import type { AgentReviewResult, Artifact, WorkflowNode, WorkflowRun } from './domain'

export type AcceptanceIdentity = {
  runVersion: number
  artifactId: string
  reviewId: string
  digest: string
}

/** A receipt of what the desktop showed. The host derives it independently
 * from its own data and still applies the ordinary role, review and budget rules. */
export async function acceptanceSignoff({ run, node, artifacts, reviews, actorId }: {
  run: WorkflowRun
  node: WorkflowNode
  artifacts: readonly Artifact[]
  reviews: readonly AgentReviewResult[]
  actorId: string
}) {
  if (!actorId || node.kind !== 'acceptance' || node.stage !== 'accept' || node.id !== run.currentNodeId ||
      run.status !== 'paused_at_gate' || !['running', 'blocked'].includes(node.status)) return
  const packets = artifacts.filter(a => a.runId === run.id && a.nodeId === node.id &&
    a.kind === 'acceptance' && node.artifactIds.includes(a.id))
  const packet = packets[0]
  const [review, previous] = reviews.filter(r => r.runId === run.id && r.projectId === run.projectId && r.nodeId === node.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  if (!packet || packets.length !== 1 || !review || review.createdAt === previous?.createdAt ||
      !(Date.parse(packet.updatedAt) <= Date.parse(review.createdAt)) || review.gateAdvisory.blocksApproval) return
  const scope = await assessAgentReviewFreshness({ run, node, artifacts: [...artifacts], review })
  if (scope.status !== 'current') return
  const digest = await sha256Text(JSON.stringify([
    'acceptance-v1', actorId, run.id, run.projectId, run.version, run.updatedAt, run.pullRequestUrl, node.id,
    packet.id, packet.updatedAt, packet.title, packet.summary, packet.content,
    review.id, review.createdAt, review.contextManifest, review.model, review.conclusion, review.summary,
    review.missingEvidence, review.missingEvidenceDetails, review.risks, review.gateAdvisory, review.feedback,
  ]))
  const identity: AcceptanceIdentity = { runVersion: run.version, artifactId: packet.id, reviewId: review.id, digest }
  return { identity, packet, review }
}

export function matchesAcceptanceSignoff(current: AcceptanceIdentity, shown: AcceptanceIdentity | undefined) {
  return !!shown && current.runVersion === shown.runVersion && current.artifactId === shown.artifactId &&
    current.reviewId === shown.reviewId && current.digest === shown.digest
}
