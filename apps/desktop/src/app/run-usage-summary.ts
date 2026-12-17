import {
  annotateUnknownRuntimeCosts, formatCostRollup, rollupTokenUsage, runtimeCostSummaryToTokenUsage,
  type AgentTokenUsage, type NodeStage, type AgentTrace, type CodingAgentRun, type TokenUsage,
} from '@ai-devflow/shared'

export function buildRunUsageSummary(runId: string | undefined, usage: AgentTokenUsage[], codingRuns: CodingAgentRun[], traces: AgentTrace[]) {
  const rows = usage.filter((row) => row.runId === runId)
  const costs = codingRuns.filter((run) => run.runId === runId).flatMap((run) => {
    const summary = run.runtimeCostSummary
    if (!summary) return []
    // One interrupted response must not hide the already confirmed subtotal of its siblings.
    // Use either per-call projections or the aggregate, never both (which would double tokens).
    return run.engine === 'opencode-http' && summary.providerCallSettlements?.length
      ? summary.providerCallSettlements.map((call, index) => ({ ...summary, ...call, id: `${summary.id}-call-${index}` }))
      : [summary]
  })
  const codingUsage = costs.map(runtimeCostSummaryToTokenUsage).filter((row): row is TokenUsage => row !== null)
  const rollups = annotateUnknownRuntimeCosts(rollupTokenUsage([...rows, ...codingUsage], 'projectId'), costs, 'projectId')
  const unrecorded = traces.filter((trace) => trace.runId === runId &&
    (trace.executorProvenance?.kind === 'local-agent' || (trace.reviewId.startsWith('stage-agent-failure-') && trace.steps.some((step) => step.label === 'Run local-agent'))) &&
    !rows.some((row) => row.id === `agent-token-usage-${trace.reviewId}`)).length
  if (unrecorded) rollups.push({ key: 'unrecorded', costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, unknownCostCount: unrecorded })
  const unknown = rollups.reduce((sum, row) => sum + (row.unknownCostCount ?? 0), 0)
  const unknownTokens = unrecorded + rows.filter((row) => row.usageStatus === 'unknown' || row.usageStatus === 'partial').length +
    costs.filter((cost) => cost.usageStatus === 'incomplete' || cost.usageStatus === 'legacy_unknown').length
  const totalTokens = rollups.reduce((sum, row) => sum + row.totalTokens, 0)
  return {
    hasRecords: rollups.length > 0,
    costLabel: rollups.length ? formatCostRollup(rollups) : '暂无用量记录', unknownCostCount: unknown,
    tokenLabel: `${totalTokens.toLocaleString()}${unknownTokens ? ` + ${unknownTokens} 项用量不完整` : ''}`,
  }
}

const stageNames: Record<NodeStage, string> = {
  clarify: '需求澄清', design: '方案设计', build: '开发实现', test: '测试证据', pr: 'PR 交付', accept: '业务验收',
}

export function buildStageUsage(
  run: { id: string; nodes: { id: string; stage: NodeStage }[] },
  usage: AgentTokenUsage[], coding: CodingAgentRun[], traces: AgentTrace[],
) {
  const stage = new Map(run.nodes.map(n => [n.id, n.stage]))
  const order = Object.keys(stageNames) as NodeStage[]
  // Use the total's exact accounting for every bucket, including interrupted calls.
  return [...order, undefined].flatMap(group => {
    const belongs = (item: { runId: string; nodeId: string }) => item.runId === run.id && stage.get(item.nodeId) === group
    const subtotal = buildRunUsageSummary(run.id, usage.filter(belongs), coding.filter(belongs), traces.filter(belongs))
    if (!subtotal.hasRecords) return []
    return [{ label: group ? stageNames[group] : '其他记录', ...subtotal }]
  })
}
