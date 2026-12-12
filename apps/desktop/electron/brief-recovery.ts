import { randomUUID } from 'node:crypto'
import {
  canReturnOversizedBuild,
  oversizedBuildTarget,
  resolveDesignClarificationInput,
  type AgentEvent,
  type WorkflowRun,
} from '@ai-devflow/shared'
import { requireCurrentDesignRevision } from './gate-approval-design'
import type { BriefRecoveryInput } from './ipc-contract'
import type { LocalStore } from './local-store'
import { resolveTrustedWorkflowActor } from './workflow-runtime'

const changed = '任务、方案或开发记录已变化，请刷新后重试。'

export async function recoverOversizedBrief(store: LocalStore, input: BriefRecoveryInput, now: string) {
  const current = await store.getRun(input.runId)
  if (!current || current.version !== input.expectedRunVersion || current.currentNodeId !== input.nodeId)
    throw new Error(changed)
  const artifacts = await store.listArtifacts(current.id)
  const target = oversizedBuildTarget(current, artifacts)
  if (!target) throw new Error(changed)
  const { gate, build, size } = target
  const { identity, artifact } = await requireCurrentDesignRevision({
    run: current,
    gateNode: gate,
    artifacts,
    expected: input.expectedDesignRevision,
  })
  const requirement = await resolveDesignClarificationInput(current, artifacts)
  const events = await store.listEvents(current.id)
  const pairing = await store.getDesktopPairingCredential()
  const actor = resolveTrustedWorkflowActor(current, pairing)
  if (!canReturnOversizedBuild(current, gate, pairing, Date.parse(now)))
    throw new Error('需要具备方案审批权限才能退回评审。')
  const { gateReviewSubject: _previous, ...base } = current
  const run: WorkflowRun = {
    ...base,
    version: current.version + 1,
    updatedAt: now,
    status: 'paused_at_gate',
    currentNodeId: gate.id,
    nodes: current.nodes.map((node) =>
      node === build ? { ...node, status: 'pending' } : node === gate ? { ...node, status: 'running' } : node,
    ),
  }
  const event: AgentEvent = {
    id: 'event-' + randomUUID(),
    runId: run.id,
    nodeId: gate.id,
    timestamp: now,
    kind: 'thinking',
    sequence: Math.max(0, ...events.map((row) => row.sequence)) + 1,
    message: `${actor.userName} 因编码简报超限退回方案评审。原签核记录已保留，精简后需要重新确认。`,
    briefRecovery: { actorId: actor.userId, fromVersion: current.version, design: identity, size },
  }
  const result = await store.commitWorkflowMutation({
    expectedRun: current,
    expectedArtifacts: [artifact, requirement.artifact],
    requireUnstartedBuild: true,
    run,
    events: [event],
  })
  if (!result.committed) throw new Error(changed)
  return { run, event }
}
