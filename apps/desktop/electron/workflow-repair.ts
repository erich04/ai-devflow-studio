import { createHash } from 'node:crypto'
import {
  assessAgentReviewFreshness, type AgentEvent, composeRepairRequest, createWorkflowRunFromRequest,
  redactSensitiveText, resolveApprovedCriteria, type AgentReviewResult, type Artifact,
  type DesktopPairingCredential, type GitHubDeliveryIntent, type RepairBrief, type RepairPlan,
  type RepairSelections, type TestEvidence, type WorkflowRun,
} from '@ai-devflow/shared'
import { resolveSessionAuthority } from './coding-permission-authority.js'
import type { LocalStore, WorkRequestMaterializationBinding } from './local-store.js'

export type RepairTarget = { runId: string; nodeId: string; version: number; evidenceId?: string }
export type RepairInput =
  | { type: 'preview'; target: RepairTarget }
  | { type: 'confirm'; target: RepairTarget; stamp: string; selection: RepairSelections }
export type RepairResult =
  | { type: 'preview'; plan: RepairPlan; stamp: string }
  | { type: 'handoff'; projectId: string; brief: RepairBrief; url?: string }
  | { type: 'created'; run: WorkflowRun }
export type WorkflowRepair = (input: RepairInput) => Promise<RepairResult>

type Source = {
  run: WorkflowRun
  pairing: DesktopPairingCredential | null
  materialized: WorkRequestMaterializationBinding | null
  events?: readonly AgentEvent[]
  agentReviews: readonly AgentReviewResult[]
  artifacts: readonly Artifact[]
  testEvidence: readonly TestEvidence[]
  githubDeliveryIntents?: readonly GitHubDeliveryIntent[]
}

const stale = '来源任务、审批或测试记录已变化，请返回当前步骤重新核对。'
const invalid = '请检查返修单和本机项目的配对状态。'
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const fields = (item: object, expected: string) => Object.keys(item).sort().join(',') === expected
const id = (value: unknown) => typeof value === 'string' && !!value.trim() && value.length <= 256

export function parseRepairInput(value: unknown): RepairInput {
  if (!object(value) || !object(value.target)) throw Error(invalid)
  const target = value.target
  if (!id(target.runId) || !id(target.nodeId) || !Number.isSafeInteger(target.version) ||
      !(fields(target, 'nodeId,runId,version') || (fields(target, 'evidenceId,nodeId,runId,version') && id(target.evidenceId)))) throw Error(invalid)
  if (value.type === 'preview' && fields(value, 'target,type')) return value as RepairInput
  if (value.type !== 'confirm' || !fields(value, 'selection,stamp,target,type') ||
    typeof value.stamp !== 'string' || !/^[a-f0-9]{64}$/u.test(value.stamp) ||
    !object(value.selection) || !fields(value.selection, 'items,reason') || !Array.isArray(value.selection.items) ||
    value.selection.items.length > 200 || typeof value.selection.reason !== 'string') throw Error(invalid)
  return value as RepairInput
}

export async function prepareRepairPlan(target: RepairTarget, state: Source): Promise<{ plan: RepairPlan; stamp: string }> {
  const { run, pairing, materialized, testEvidence, artifacts, agentReviews, githubDeliveryIntents = [] } = state
  const node = run.nodes.find(n => n.id === target.nodeId)
  if (!node || run.id !== target.runId || run.version !== target.version || run.currentNodeId !== target.nodeId ||
    !['running', 'failed', 'blocked'].includes(node.status) ||
    !(node.kind === 'test' && node.stage === 'test' && node.status === 'failed' && run.status === 'failed' ||
      node.kind === 'acceptance' && node.stage === 'accept' && run.status === 'paused_at_gate')) throw Error(stale)
  const stage = node.kind === 'test' ? 'test' : 'accept'
  const actor = pairing ? resolveSessionAuthority(run.projectId, pairing) : null
  if ((run.pullRequestUrl || materialized || githubDeliveryIntents.length) && !actor) throw Error(invalid)
  if (materialized && (materialized.teamProjectId !== pairing?.projectId ||
      materialized.organizationId !== pairing.organizationId || materialized.localProjectId !== run.projectId ||
      materialized.status !== 'acknowledged')) throw Error(invalid)
  if (stage === 'accept' && pairing && !['lead', 'owner'].includes(pairing.role))
    throw Error('业务验收返修需要 Lead 或 Owner 核对。')

  const items: RepairPlan['items'] = []
  let omitted = 0
  const append = (type: 'criterion' | 'issue', label: string, raw: string) => {
    const text = raw.trim()
    if (!text || items.length >= 200 || text.length > 1500 || redactSensitiveText(text).redacted ||
        /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text)) { omitted++; return }
    items.push({ type, label, text: text.replace(/\s+/gu, ' ') })
  }
  const approved = await resolveApprovedCriteria(run, artifacts)
  for (const item of approved?.items ?? []) append('criterion', item.id, item.text)
  let evidenceKey: unknown
  let reviewUnavailable = false
  let commit: string | undefined
  if (stage === 'test') {
    const reports = testEvidence.filter(e => e.runId === run.id && e.projectId === run.projectId && e.nodeId === node.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const report = reports[0]
    if (!report || report.id !== target.evidenceId || !['failed', 'timed_out'].includes(report.status) ||
      report.createdAt === reports[1]?.createdAt) throw Error(stale)
    evidenceKey = [report.id, report.createdAt, report.status]
    append('issue', '上轮测试', (report.status === 'failed' ? '测试失败' : '测试超时') +
      (report.exitCode === null ? '' : '，退出码 ' + report.exitCode) + '。请核对复现步骤与测试环境。')
  } else {
    if (target.evidenceId) throw Error(invalid)
    const matches = githubDeliveryIntents.filter(i => i.status === 'completed' && i.runId === run.id &&
      i.localProjectId === run.projectId && i.organizationId === pairing?.organizationId &&
      i.teamProjectId === pairing?.projectId && i.redacted && i.completion?.redacted && i.completion.draft &&
      i.completion.pullRequestUrl === run.pullRequestUrl)
    if (run.pullRequestUrl && matches.length !== 1) throw Error(stale)
    commit = matches[0]?.expectedCommitSha
    if (commit && !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(commit)) throw Error(stale)
    const bundles = artifacts.filter(a => a.runId === run.id && a.nodeId === node.id && a.kind === 'acceptance' && node.artifactIds.includes(a.id))
    const reviews = agentReviews.filter(r => r.runId === run.id && r.projectId === run.projectId && r.nodeId === node.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const review = reviews[0]
    if (review && review.createdAt !== reviews[1]?.createdAt && bundles.length === 1 && bundles[0]!.updatedAt <= review.createdAt &&
        (await assessAgentReviewFreshness({ review, run, node, artifacts: [...artifacts], events: [...(state.events ?? [])] })).status === 'current') {
      review.missingEvidence.forEach((text, index) => {
        if (review.feedback?.some(f => f.kind === 'false_positive' && f.missingEvidenceIndex === index) ||
            review.missingEvidenceDetails?.some(f => f.index === index && !f.requiresReview)) return
        append('issue', '审查意见 ' + (index + 1), text)
      })
      review.risks.forEach((text, index) => append('issue', '待核对风险 ' + (index + 1), text))
    } else if (review) reviewUnavailable = true
    evidenceKey = [matches[0]?.id, matches[0]?.intentDigest, bundles.map(a => [a.id, a.updatedAt]), review?.id, review?.createdAt]
  }
  const title = redactSensitiveText(run.title).redacted ? '核对交付行为' : run.title
  const stamp = digest([run.id, run.projectId, run.version, node.id, run.status, node.status, title, actor?.key,
    pairing?.role, materialized?.workRequestId, evidenceKey, commit, approved?.revisionDigest, items, omitted, reviewUnavailable])
  return {
    stamp,
    plan: { stage, route: pairing ? 'team' : 'local', projectId: pairing?.projectId ?? run.projectId, runId: run.id,
      ...(approved ? { approvalDigest: approved.revisionDigest } : {}),
      version: run.version, title, revision: stamp.slice(0, 12), items, ...(reviewUnavailable ? { reviewUnavailable } : {}), ...(commit ? { commit } : {}), ...(omitted ? { omitted } : {}) },
  }
}

/** Called inside the serialized local-store writer. Exporting a team brief
 * never creates or claims a team request. A local correction starts at 01. */
export async function workflowRepairAction(
  input: RepairInput, state: Source, store: Pick<LocalStore, 'getRun' | 'createWorkflow'>,
): Promise<RepairResult> {
  const { plan, stamp } = await prepareRepairPlan(input.target, state)
  if (input.type === 'preview') return { type: 'preview', plan, stamp }
  if (input.stamp !== stamp) throw Error(stale)
  const brief = composeRepairRequest(plan, input.selection)
  if (plan.route === 'team') return { type: 'handoff', projectId: plan.projectId, brief }
  const key = digest([stamp, brief.request])
  const runId = 'run-repair-' + key.slice(0, 32)
  const existing = await store.getRun(runId)
  if (!existing) {
    const creation = createWorkflowRunFromRequest({
      title: brief.title, request: brief.request, creatorId: state.run.creatorId, projectId: state.run.projectId,
      runId, branchName: 'devflow/repair-' + key.slice(0, 16), now: new Date().toISOString(),
    })
    if (!(await store.createWorkflow(creation)).created) throw Error(stale)
  }
  const run = existing ?? await store.getRun(runId)
  if (!run || run.projectId !== state.run.projectId || run.request !== brief.request || run.creatorId !== state.run.creatorId)
    throw Error(stale)
  return { type: 'created', run }
}
