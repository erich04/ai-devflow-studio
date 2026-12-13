import { buildDesignRevisionIdentity, sameDesignRevision } from './artifact-identity'
import { resolveDesignGateMaterial } from './design-revision'
import { sha256Text } from './digest'
import { redactSensitiveText } from './redaction'
import type {
  AgentEvent,
  AgentReviewContext,
  ApprovedReviewDesignReceipt,
  Artifact,
  WorkflowNode,
  WorkflowRun,
} from './domain'

type Input = {
  run: WorkflowRun
  node: WorkflowNode
  artifacts: Artifact[]
  events?: readonly AgentEvent[]
}

// Custom workflows may have a separate branch. A successful gate elsewhere on
// the canvas does not authorize a design for this PR.
export function upstreamDesign({ run, node, artifacts }: Input) {
  if (node.stage !== 'pr' || node.kind !== 'pr') return
  const ancestors = new Set([node.id])
  for (const target of ancestors) {
    for (const edge of run.edges) if (edge.target === target) ancestors.add(edge.source)
  }
  const gates = run.nodes.filter((n) => n.stage === 'design' && n.kind === 'gate' && ancestors.has(n.id))
  const gate = gates[0]
  if (!gate || gates.length !== 1 || gate.status !== 'success') return
  const material = resolveDesignGateMaterial({ run, gateNode: gate, artifacts })
  if (material.state !== 'ready') return
  const artifact = material.artifact
  if (
    artifact.id === 'run-request' ||
    !artifact.content.trim() ||
    artifacts.filter((a) => a.runId === run.id && a.id === artifact.id).length !== 1 ||
    redactSensitiveText(artifact.id).value !== artifact.id
  )
    return
  return { gate, artifact }
}

export async function reviewDesign(input: Input): Promise<{
  receipt: ApprovedReviewDesignReceipt
  source?: NonNullable<AgentReviewContext['approvedDesign']>
}> {
  const unverified = { receipt: { status: 'unverified' as const } }
  const upstream = upstreamDesign(input)
  if (!upstream) return unverified
  const { gate, artifact } = upstream
  const confirmed = await currentDesignApproval(input.run, gate, artifact, input.events)
  if (!confirmed) return unverified
  const {identity, sequence} = confirmed
  const content = redactSensitiveText(artifact.content).value
  const bodyDigest = await sha256Text(content)
  // The signed digest covers the original title, summary and body. Citation
  // offsets and the body digest refer only to the redacted text the model saw.
  return {
    receipt: { status: 'included', ...identity, sequence, bodyDigest },
    source: {
      id: artifact.id,
      title: redactSensitiveText(artifact.title).value,
      summary: redactSensitiveText(artifact.summary).value,
      content,
      updatedAt: artifact.updatedAt,
      contentDigest: bodyDigest,
    },
  }
}

// Used by review and chat after resolving exactly one formal material.
// Never trust a success label, proposal confirmation or older signature alone.
export async function currentDesignApproval(run: WorkflowRun, gate: WorkflowNode, artifact: Artifact, events:readonly AgentEvent[] = []) {
  if (gate.kind!=='gate'||gate.stage!=='design'||gate.status!=='success'||
      artifact.kind!=='design'||artifact.runId!==run.id||!gate.artifactIds.includes(artifact.id))return
  const approvals = events
    .filter((event) => event.runId === run.id && event.nodeId === gate.id && event.kind === 'approval')
    .sort((a, b) => b.sequence - a.sequence)
  const latest = approvals[0]
  const audit = latest?.designAudit
  if (
    !latest ||
    !Number.isSafeInteger(latest.sequence) ||
    latest.sequence < 1 ||
    approvals[1]?.sequence === latest.sequence ||
    audit?.version !== 1 ||
    audit.action !== 'approved' ||
    !audit.actorId?.trim()
  )
    return
  const identity = await buildDesignRevisionIdentity(artifact)
  if (!sameDesignRevision(identity, audit)) return
  return {identity,sequence:latest.sequence}
}

export async function reviewDesignCurrent(input: Input, receipt: ApprovedReviewDesignReceipt) {
  if (receipt.status !== 'included') return true
  if (input.events) {
    const current = (await reviewDesign(input)).receipt
    return (
      current.status === 'included' &&
      current.sequence === receipt.sequence &&
      current.bodyDigest === receipt.bodyDigest &&
      sameDesignRevision(current, receipt)
    )
  }
  const upstream = upstreamDesign(input)
  return Boolean(
    upstream &&
      sameDesignRevision(await buildDesignRevisionIdentity(upstream.artifact), receipt) &&
      (await sha256Text(redactSensitiveText(upstream.artifact.content).value)) === receipt.bodyDigest,
  )
}
