import {
  currentDesignApproval,
  resolveSavedProposals,
  resolveDesignGateMaterial,
  redactSensitiveText,
  type RunMaterialVersions,
  type AgentEvent,
  type Artifact,
  type WorkflowRun,
} from '@ai-devflow/shared'
import { designExcerpts, type DesignExcerpt } from './conversation-design-excerpts'
import type { ConversationMessage } from './workbench-conversation-contract'

export const DESIGN_STATUS_RULE =
  '答复材料状态时，分别说明讨论提案是否保存、是否作为本版修订输入、正文是否写入该规则、有无明确例外，以及本版是否签核。latestWorkflow.materials[].design 中 formal 是当前方案评审关联的正式材料。sameConversationInputs 只证明本会话提案被引用。sharedExcerpts 是本版脱敏正文里与本会话提案逐字相同的独立语句，只作原文线索。该字段可能省略，没匹配不代表缺失。断言某规则只在讨论中、没有写进材料前，必须先查对应版本的 artifact 全文，核对改写及例外并引用版本、原句。无法查全时说明无法确认。只有 approval 为 verified 才能确认本版签核，不能从已保存、正文出现、状态标签或记忆推断批准。'
export type ConversationDesignFact = {
  version?: number
  gateStatus: string
  approval: 'verified' | 'unverified'
  formal?: { artifactId: string; updatedAt: string }
  sameConversationInputs?: number
  sharedExcerpts?: DesignExcerpt[]
}
export async function conversationDesignFact(
  run: WorkflowRun,
  artifacts: Artifact[],
  summary: NonNullable<RunMaterialVersions['design']>,
  messages: readonly ConversationMessage[],
  events: () => Promise<AgentEvent[]>,
): Promise<ConversationDesignFact> {
  const gates = run.nodes.filter((n) => n.stage === 'design' && n.kind === 'gate')
  const gate = gates[0]
  const unknown: ConversationDesignFact = {
    gateStatus: gates.length === 1 ? summary.gateStatus : 'ambiguous',
    approval: 'unverified',
  }
  if (!gate || gates.length !== 1) return unknown
  const resolved = resolveDesignGateMaterial({ run, gateNode: gate, artifacts })
  if (resolved.state !== 'ready') return unknown
  const design = resolved.artifact
  if (
    design.id !== summary.artifactId ||
    design.updatedAt !== summary.updatedAt ||
    artifacts.filter((a) => a.runId === run.id && a.id === design.id).length !== 1 ||
    redactSensitiveText(design.id).value !== design.id
  )
    return unknown
  const confirmed =
    gate.status === 'success' && (await currentDesignApproval(run, gate, design, await events().catch(() => [])))
  const fact: ConversationDesignFact = {
    ...unknown,
    ...(summary.version !== undefined ? { version: summary.version } : {}),
    approval: confirmed ? 'verified' : 'unverified',
    formal: { artifactId: design.id, updatedAt: design.updatedAt },
  }
  const identities = design.designRevision?.proposals
  if (!identities?.length) return fact
  const saved = await resolveSavedProposals({
    run,
    artifacts,
    identities,
    allowedNodeIds: [gate.id, design.nodeId],
    max: 20,
  }).catch(() => [])
  if (!saved.length) return fact
  // Never draw content from a different discussion. Only include the part
  // present in both the saved message and its immutable revision input.
  const proposals: string[] = []
  for (const a of saved) {
    if (artifacts.filter((row) => row.id === a.id).length !== 1) continue
    const draft = messages.find(
      (m) =>
        m.role === 'assistant' &&
        m.draft?.publishedArtifactId === a.id &&
        m.draft.runId === run.id &&
        m.draft.nodeId === a.nodeId,
    )?.draft
    if (!draft?.content.trim() || !a.content.endsWith(draft.content)) continue
    proposals.push(redactSensitiveText(draft.content).value)
  }
  if (!proposals.length) return fact
  const sharedExcerpts = designExcerpts(redactSensitiveText(design.content).value, proposals)
  return { ...fact, sameConversationInputs: proposals.length, ...(sharedExcerpts.length ? { sharedExcerpts } : {}) }
}
