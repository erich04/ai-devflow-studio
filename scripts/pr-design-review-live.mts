/** Three independent, non-publishing PR reviews. Only public template topology and invented material. */
import { scoreReview } from './review-markers.mjs'
import assert from 'node:assert/strict'
import { runs } from '../packages/shared/src/fixtures.ts'
import {
  buildDesignRevisionIdentity,
  buildAgentReviewContext,
  runKnowledgeReviewAgent,
  type Artifact,
  type AgentEvent,
} from '../packages/shared/src/index.ts'
import { syntheticFlash } from './synthetic-flash.mts'

const { provider, usage } = syntheticFlash('pr-review')
const results = []
try {
  for (const scenario of ['unsigned', 'signed', 'conflict']) {
    const run = structuredClone(runs[0]!)
    const pr = run.nodes.find((n) => n.kind === 'pr')!
    const gate = run.nodes.find((n) => n.kind === 'gate' && n.stage === 'design')!
    const updatedAt = '2026-12-12T12:00:00.000Z'
    run.id = 'trial'
    run.projectId = 'synthetic'
    run.title = '筛选列表'
    run.request =
      '列表支持待办和完成筛选。刷新必须回到全部。按正式方案实现改名提示及快速切换校验。提交交付包前必须附上通过的浏览器回归结果。请用中文审查。'
    run.branchName = 'local'
    delete run.pullRequestUrl
    run.currentNodeId = pr.id
    pr.status = 'running'
    pr.subtitle = '提交前评审'
    gate.status = 'success'
    const design: Artifact = {
      id: 'design-v3',
      runId: run.id,
      nodeId: run.edges.find((e) => e.target === gate.id)!.source,
      kind: 'design',
      title: '正式方案',
      summary: '已确定提示文案、切换校验和刷新行为。',
      redacted: true,
      updatedAt,
      content:
        '## 边界\n改名超长提示“不能超过 200 个字符”。新增保持“任务内容不能超过 200 个字符”。\n' +
        (scenario === 'conflict' ? '刷新后必须保留上次筛选。' : '刷新后必须回到全部。') +
        '\n## 验证\n连续点击待办和完成筛选。每次点击都立即断言中间状态。最后同时验证高亮、可见行和焦点。',
    }
    const delivery: Artifact = {
      ...design,
      id: 'delivery-current',
      nodeId: pr.id,
      kind: 'pr',
      title: 'PR 交付包',
      summary: '旧版评审遗留疑点，改名提示未定稿，切换检验和刷新行为未定稿。',
      content:
        '## 变更\n列表新增两个筛选，支持改名。\n## 证据\n单元测试已通过。浏览器回归尚未执行。\n## 历史\n早期评审曾要求给出明确文案，定义逐次切换断言和刷新行为。',
    }
    gate.artifactIds = [design.id]
    pr.artifactIds = [delivery.id]
    const event: AgentEvent = {
      id: 'signed',
      runId: run.id,
      nodeId: gate.id,
      sequence: 7,
      kind: 'approval',
      timestamp: updatedAt,
      message: 'PRIVATE_EVENT',
      designAudit: {
        ...(await buildDesignRevisionIdentity(design)),
        actorId: 'PRIVATE_ACTOR',
        version: 1,
        action: 'approved',
      },
    }
    const context = await buildAgentReviewContext({
      run,
      node: pr,
      artifacts: [delivery, design],
      events: scenario === 'unsigned' ? [] : [event],
      testEvidence: [],
      knowledgeDocuments: [],
      knowledgeChunks: [],
    })
    assert.equal(context.manifest.approvedDesign?.status, scenario === 'unsigned' ? 'unverified' : 'included')
    assert(!JSON.stringify(context).includes('PRIVATE_'))
    let counts: { index: number; assessment: string; submitted: number }[] = []
    const { review } = await runKnowledgeReviewAgent({
      provider: {
        ...provider,
        async reviewKnowledge(input) {
          const output = await provider.reviewKnowledge(input)
          if (Array.isArray(output.missingEvidenceDetails))
            counts = output.missingEvidenceDetails.map((d) => ({
              index: d?.index,
              assessment:
                typeof d?.assessment === 'string' &&
                /^(gap|explicit_non_goal|conflicting_decision|unverified)$/.test(d.assessment)
                  ? d.assessment
                  : 'unknown',
              submitted: Array.isArray(d?.citations) ? d.citations.length : 0,
            }))
          return output
        },
      },
      context,
      request: {
        providerId: provider.id,
        id: 'review-' + scenario,
        runId: run.id,
        projectId: run.projectId,
        nodeId: pr.id,
        runtime: 'electron',
        requestedBy: 'synthetic',
      },
    })
    const findings = review.missingEvidence.map((text, i) => {
      const detail = review.missingEvidenceDetails?.find((d) => d.index === i)
      return { text, assessment: detail?.assessment, sources: detail?.citations.map((c) => c.sourceId) }
    })
    const { observed, ok } = scoreReview(scenario, findings)
    results.push({ scenario, summary: review.summary, findings, counts, observed, ok })
    console.error(scenario, ok ? 'ok' : 'check findings')
  }
  if (results.some((r) => !r.ok) || usage().reported !== usage().attempts || usage().attempts < 3) process.exitCode = 1
} finally {
  console.log(JSON.stringify({ ...usage(), results }))
}
