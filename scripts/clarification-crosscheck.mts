// Paired review of conflicting and resolved requirements using only synthetic artifacts.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  AgentProviderRequestError,
  buildAgentReviewContext,
  createOpenAiCompatibleAgentProvider,
  runKnowledgeReviewAgent,
} from '../packages/shared/src/agent-review.ts'
import { artifacts, runs } from '../packages/shared/src/fixtures.ts'
import { clarificationScenarios, inspectHighConfidenceOutboundSecrets } from '../packages/shared/src/index.ts'

const model = 'deepseek-flash',
  baseUrl = 'https://api.deepseek.com'
const key = process.env.DEEPSEEK_API_KEY
delete process.env.DEEPSEEK_API_KEY
const deliberate = process.argv.includes('--thinking')
const max = deliberate ? 6144 : 1600
const fresh = process.argv.includes('--transfer')
const live = process.argv[2] === '--deepseek'
const former = process.argv.includes('--first-protocol')
const third = process.argv.includes('--third-protocol')
const earlier = process.argv.includes('--second-protocol')
const protocols = [
  'Cross-check acceptance criteria in pairs before returning a clarification. First apply all explicit rule exceptions, priorities and fallbacks to obtain the effective rules. A default and its overriding exception are compatible. For each interacting pair simulate one reachable sequence including an intervening action (e.g. cancellation, retry, permission or visibility change). Check the final state: can both guarantees still hold, including any target or precondition either depends on? For an actual incompatibility only, put the concrete counterexample, both outcomes and the decision owner in ONE important missingEvidence entry assessed conflicting_decision. Cite exactly two disjoint verbatim clauses, one from each incompatible rule, using BOTH lines from the current artifact if both appear there, even with the same sourceId. A brief original request need not repeat every detail. Missing specificity alone is a gap. If an explicit priority resolves the interaction, just describe how to test it under suggestedTests. Do not treat the existence of a priority as a conflict.',
]
assert([earlier, former, third].filter(Boolean).length <= 1)
const firstProtocol =
  'Cross-check acceptance criteria in pairs before finalizing the clarification. Walk through a reachable initial state, trigger, intervening event and final state. Check whether the effects of one rule invalidate a precondition, target or guarantee of another. Include cancellation, concurrent changes and retries where relevant. Look for a stated priority or fallback first. If the two obligations remain mutually exclusive, describe a concrete counterexample, both incompatible outcomes, and who must decide which takes priority in one important missingEvidence finding with assessment conflicting_decision. Provide exactly two disjoint, verbatim, uniquely locatable quotes from the competing rules, including at least one from the current subject. They may share a source. Add a regression scenario to suggestedTests. Do not invent conflicts or choose the priority. When an explicit exception resolves the case, test the exception instead of reporting a conflict.'
assert(
  process.argv.length === (live ? 3 : 2) + Number(former || earlier || third) + Number(fresh) + Number(deliberate) &&
    (!live || key),
)
assert(!(fresh && (former || earlier || third)))
const cases = fresh
  ? ([
      [
        'catalog',
        '图库允许检查单张照片，检查员可在查看时给照片标为私密。访客不能看到私密照片。',
        '退出检查时必须返回先前选中项并使其保持高亮。',
        '退出检查时必须隐藏刚被改为私密的条目，检查后列表一直处于访客视角。',
        '若原行不再可见则改用其后的可见条目，列表为空时聚焦标题。',
      ],
      [
        'offline',
        '移动端允许离线填写巡检表，只有用户手机保存未上传的数据。',
        '每次注销都应在退出前彻底清除本地记录。',
        '未上传的表单必须保留，以便下次登录时无损恢复。',
        '注销是保留策略的唯一例外，此时直接清空且不恢复。',
      ],
      [
        'ledger',
        '后台记账服务。网络断线时，对于未收到响应的交易会原样重新提交，业务编号不变。',
        '每个业务编号最多生成一条账目。',
        '每次提交都要新建一条账目，重试也一样。',
        '同一编号的重试改为查询首次落账的结果，此规则优先于一般新增规则。',
      ],
    ] as const)
  : ([
      [
        'focus',
        '任务列表允许编辑标题、按完成状态筛选，并支持键盘取消。未完成项不出现在已完成列表中。',
        '编辑结束后，焦点回到原行的编辑按钮。',
        '编辑期间拦截筛选请求，保存或放弃后立即应用所选筛选。',
        '若筛选后原行消失，焦点改为落在当前选中的筛选按钮。',
      ],
      [
        'handoff',
        '生成客服工单回复。草稿只存放在本地，处理人可在编辑期间被撤销访问权限。',
        '访问权被撤销时必须立即清空该工单的所有本地数据。',
        '未发送的回复在任何中断后均须原样保留，重新获得访问权时可以继续编辑。',
        '权限撤销优先于草稿保留，重新授权后草稿为空。',
      ],
      [
        'refund',
        '退款走线上渠道。每次业务操作会分配唯一的操作号。断流后客户端会重试。',
        '同一操作号无论收到几次都只能产生一笔退款。',
        '每次收到有效的退款请求都必须新建一笔独立的退款，包括断流后的同号重试。',
        '同号重试是新建规则的唯一例外，一律返回原退款记录且不新增退款。',
      ],
    ] as const)
let attempts = 0
for (const [i, [task, request, first, second, priority]] of cases.entries())
  for (const resolved of [false, true]) {
    const content = ['## 验收条件', first, second, resolved ? '## 规则例外\n' + priority : ''].join('\n')
    const run = { ...runs[0]!, request }
    delete run.pullRequestUrl
    const node = run.nodes.find((n) => n.id === 'n-clarify-gate')!
    const subject = { ...artifacts[0]!, content, summary: '本次验收条件', title: '需求澄清' }
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts: [subject],
      testEvidence: [],
      knowledgeDocuments: [],
      knowledgeChunks: [],
    })
    assert(context.subjectArtifacts.length === 1 && context.subjectArtifacts[0]!.content === content)
    for (const guided of deliberate ? [true] : (i + Number(resolved)) % 2 ? [true, false] : [false, true]) {
      const receipts: { source: string; input: number; output: number; cacheRead: number }[] = []
      const failures: { attempt: number; code: string; reason: string; billing: string | undefined; delivery: string | undefined }[] = []
      let retryBlocked = false
      let usage: { input: number | undefined; output: number | undefined } | undefined,
        digest = '',
        stream = false,
        attended = false
      const provider = createOpenAiCompatibleAgentProvider({
        id: 'deepseek',
        apiKey: 'synthetic',
        model,
        baseUrl,
        thinking: deliberate ? { mode: 'enabled', effort: 'high' } : { mode: 'disabled' },
        reviewOutputLimit: max,
        fetcher: async (url, init) => {
          // An automatic retry may have a different allowance. Keep the paired trial to one real dispatch.
          if (attended) {
            retryBlocked = true
            throw new AgentProviderRequestError({
              code: 'cancelled_by_user',
              deliveryState: 'not_sent',
              billingState: 'not_incurred',
              retryable: false,
              sanitizedCause: 'trial_dispatch_limit',
            })
          }
          const body = String(init?.body)
          const data = JSON.parse(body)
          assert(
            String(url) === baseUrl + '/chat/completions' &&
              data.model === model &&
              data.max_tokens === max &&
              !attended &&
              attempts < (deliberate ? 6 : 12) &&
              Buffer.byteLength(body) <= 32000 &&
              !inspectHighConfidenceOutboundSecrets(body).matchCount &&
              !body.includes(key || 'absent-key-value'),
          )
          attended = true
          attempts++
          digest = createHash('sha256').update(body).digest('hex')
          if (!live)
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        conclusion: 'fixture',
                        summary: 'synthetic',
                        risks: [],
                        missingEvidence: [],
                        suggestedTests: [],
                        confidence: 0.5,
                      }),
                    },
                    finish_reason: 'stop',
                  },
                ],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              }),
            )
          stream = data.stream === true
          return fetch(url, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
            redirect: 'error',
            body,
            signal: AbortSignal.timeout(72000),
          })
        },
      })
      const review = provider.reviewKnowledge
      provider.reviewKnowledge = async (input) => {
        const lines = input.prompt.split('\n'),
          base = lines.filter((l) => !l.startsWith('Cross-check acceptance criteria in pairs'))
        assert(base.length === lines.length - 1)
        const line = lines.find((l) => l.startsWith('Cross-check acceptance criteria in pairs'))!
        const r = await review({
          ...input,
          prompt: guided
            ? former
              ? input.prompt.replace(line, firstProtocol)
              : earlier
                ? input.prompt.replace(line, protocols[0]!)
                : third
                  ? input.prompt.replace(
                      line,
                      'Cross-check acceptance criteria in pairs. 把需求与本次澄清合并理解，先应用所有明确例外和优先级，再验证有效规则。生成 suggestedTests 时请给出一条同时触发两个条件的完整回归用例，写清初态、操作、插入的另一个事件和最终可观察结果。特别核对后一个动作改变状态后，前一条义务的对象或前置条件是否仍成立。若同一可达场景下确实无法兼顾，两项规则均无优先级或例外，必须列一项重要的 missingEvidence，说明反例、无法同时得到的两个结果和需要谁决定。用 conflicting_decision 并分别摘录两条冲突规则，当前材料中同时存在时务必引用同一材料的两处完整原句 (exactly two disjoint literal quotes)。默认规则与明确例外组成一条分支规则，即使默认句含「任何」「必须」等词，例外也优先。若已有可执行的例外，把它作为预期结果放到 suggestedTests，勿再报告此矛盾或要求二次确认。不要仅因需求简介未逐条重述细节就报告冲突。',
                    )
                  : input.prompt
            : base.join('\n'),
        })
        if (r.usage) usage = { input: r.usage.inputTokens, output: r.usage.outputTokens }
        return r
      }
      const trial = {
        receipts,
        failures,
        task,
        resolved,
        guided,
        live,
        fresh,
        deliberate,
        ...(!(former || earlier || third) && { local: clarificationScenarios(content).map((c) => [c.kind, c.mode]) }),
      }
      try {
        const result = await runKnowledgeReviewAgent({
          context,
          provider,
          onAttemptUsage: async ({ source, inputTokens, outputTokens, cacheReadTokens }) => {
            receipts.push({ source, input: inputTokens, output: outputTokens, cacheRead: cacheReadTokens })
          },
          onAttemptFailure: async ({ attempt, code, reason, billingState, deliveryState }) => {
            failures.push({
              attempt,
              code,
              reason: [
                'trial_dispatch_limit',
                'output_length',
                'invalid_json',
                'invalid_schema',
                'provider_server_failure',
                'caller_abort_signal',
                'provider_timeout',
                'incomplete_response',
              ].includes(reason)
                ? reason
                : 'other',
              billing: billingState,
              delivery: deliveryState,
            })
          },
          request: {
            id: 'probe-' + task,
            projectId: run.projectId,
            runId: run.id,
            nodeId: node.id,
            requestedBy: 'synthetic',
            runtime: 'electron',
          },
        })
        const details = result.review.missingEvidenceDetails ?? []
        const conflicts = details.filter((d) => d.assessment === 'conflicting_decision')
        const matches = (quote: string, text: string) => text.includes(quote) || quote.includes(text)
        const exact = conflicts.some((d) =>
          [first, second].every((t) => d.citations.some((c) => c.sourceId === subject.id && matches(c.quote, t))),
        )
        const evidence = conflicts.map((d) =>
          d.citations.map((c) => ({
            source: c.sourceId === subject.id ? 'current' : 'request',
            rule: [first, second, priority].findIndex((t) => matches(c.quote, t)),
            start: c.start,
            end: c.end,
          })),
        )
        const advisory = result.review.gateAdvisory
        assert(!advisory.blocksApproval && !!digest)
        console.log(
          JSON.stringify({
            ...trial,
            digest,
            stream,
            usage,
            findings: result.review.missingEvidence.length,
            conflicts: conflicts.length,
            paired: exact,
            evidence,
            unverified: details.filter((d) => d.assessment === 'unverified').length,
          }),
        )
      } catch (error) {
        console.log(
          JSON.stringify({
            ...trial,
            digest,
            stream,
            usage,
            retryBlocked,
            error: error instanceof AgentProviderRequestError ? 'AgentProviderRequestError' : 'unknown',
          }),
        )
        process.exitCode = 1
        if (!live) throw error
        if (!attended) process.exit(1)
      }
    }
  }
assert(attempts === (deliberate ? 6 : 12))
