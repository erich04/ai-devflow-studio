import type { DiscussionMaterial } from '../app/discussion-reference'
import { NativeExecutionFacts, NativeOperation } from './NativeExecutionFacts'
import { NativeReviewDesk } from './NativeReviewDesk'
import { ReviewDialog } from '../components/ReviewDialog'
import { RegressionOffer, RegressionResult, RegressionProof } from './NativeCodingRegression'
import { DelegateSummary, DelegateDetails, IndependentReview } from './NativeCodingCollaboration'
import { useCallback, useEffect, useRef, useState } from 'react'
import { nativePolicyLabel } from '@ai-devflow/shared'
import type { CodingSandboxNetwork, NativeCodingEscalation, CodingHarnessCommand, CodingHarnessSnapshot, CodingHarnessStatus, CodingHarnessDetail, CodingModelRetryReason, CodingPermissionMode } from '@ai-devflow/shared'
import { ipcErrorMessage } from '../app/ipc-error'
import type { DevFlowDesktopApi } from '../desktop-api'
import { CodingExperience } from './CodingExperience'
import { requestCalibration } from './request-calibration'
import './NativeCodingHarnessPanel.css'

type Action<T> = T extends CodingHarnessCommand ? Omit<T, 'protocolVersion' | 'codingRunId' | 'commandId' | 'expectedVersion'> : never
const labels: Record<CodingHarnessStatus, string> = { ready: '准备继续', running: '正在调查与实现', waiting_input: '等待你的回答', waiting_task: '等待子任务（可在下方回答其问题）', waiting_permission: '等待执行授权', review: '等待最终改动审查', paused: '已暂停', reconciling: '需要核对中断的操作', applying: '正在应用已批准修订', verifying: '正在独立验证', completed: '技术验证完成', cancelled: '已取消', failed: '执行失败', delivery_conflict: '交付内容有冲突' }
const stepAdvice: Record<NonNullable<CodingHarnessSnapshot['development']>['next'], string> = {
  clarify: '确认互相冲突的要求', investigate: '定位入口、调用方和用例', implement: '依据已读代码开始修改',
  verify: '检查调用方并运行回归测试', propose: '核对遗漏后提交审查', refresh: '重新读取文件，再应用修改',
  inspect_types: '检查单文件类型提示',
  repair_import: '核对新增测试中导入的文件后缀',
  repair_implementation: '核对同名方法的两处实现',
  repair_syntax: '检查报错行附近的语法', repair_behavior: '追踪失败断言对应的调用', inspect_environment: '核对依赖和执行环境',
  narrow_check: '缩小超时检查的范围', diagnose: '从失败日志定位原因', add_regression: '补充能复现问题的测试',
  replan: '换一个假设核对重复失败的原因', reconcile: '先核对上次命令的状态',
}
const escalationReasons: Record<NativeCodingEscalation['reason'], string> = {
  multi_file: '需要同时修改多个文件',
  multiple_sources: '已读取多个文件，需要核对它们之间的关系',
  more_context: '需要进一步调查',
  needs_tools: '需要执行命令或使用更多工具',
  investigation_limit: '快速调查未能确定改法',
  repair_limit: '一次返修后仍需继续处理',
  edit_failed: '候选修改无法通过快速检查',
}
const pauseReasons: Record<string, string> = {
  payload_bytes: '请求体超过单次上限，本次没有发送。请缩小工具读取范围或精简必需材料。',
  token_window: '保留必要信息后仍超出模型窗口，本次没有发送。请精简任务或选择更大的模型窗口。',
  task_bytes: '任务剩余的请求字节不足，本次没有发送。请缩小范围或核对任务预算。',
  task_calls: '任务允许的请求次数已用完，本次没有发送。请核对任务预算。',
  fast_investigation_limit: 'Fast 已用完快速调查次数。请补充目标文件和修改范围后继续，或用 Agent 开始新任务。',
  review_after_renewal: '执行授权已续签。点“继续”核对原修订，重新批准后才能验收。',
  fast_verification_interrupted: '本次验收超时或被取消，工作区已恢复，返修次数不变。排查后点“继续”可重新查看原修订，再次批准后才会重新验收。',
  fast_needs_tools: '当前需要运行检查。请排查验收环境，或用 Agent 继续调查。',
  fast_repair_limit: 'Fast 已用完一次返修机会。请检查失败记录，补充说明后继续，或用 Agent 开始新任务。',
  fast_edit_failed: 'Fast 未能完成局部修改。请核对改动和文件内容后补充说明。',
  project_memory_stale: '本次查询引用的项目记忆已修改、删除或不再可用。请取消旧任务，核对记忆和配对后重新开始。',
  provider_insufficient_balance: '模型服务账户余额不足（HTTP 402），任务已暂停。请到模型服务商充值后点“继续”。',
  provider_authentication_failed: '模型服务拒绝了当前 API Key（HTTP 401），任务已暂停。请在「设置／模型与执行方式」中检查这个 Provider 的 API Key，更新后重启应用，再点“继续”。',
  provider_unavailable: '模型服务暂时不可用（限流、过载或服务出错），自动重试已用完或服务端要求等待更久，任务已暂停。请稍后点“继续”。',
  invalid_tool_batch: '模型连续两轮返回无效的工具调用，任务已暂停。可以补充说明后点“继续”。',
  output_length: '最近一次输出超长被截断，未执行残缺的调用。可补充说明，要求缩小单次编辑或分批补充测试，再点“继续”。',
  no_progress: '提醒过一次之后，模型仍在重复相同的操作且没有新结果，任务已暂停。可以补充说明后点“继续”。',
  independent_verification_plan_invalid: '未能生成有效的独立验收检查，编码尚未继续。请核对需求是否明确、能否自动验证，再补充说明或继续尝试。',
  independent_verification_preflight_unavailable: '独立验收的预检环境未能运行，编码尚未继续。请检查依赖安装和执行记录。',
  independent_verification_invalid: '验收检查自身出错，尚不能判断实现是否正确。候选修改已保留，交付内容已恢复；请先排查检查程序。',
  independent_verification_repair_limit: '独立验收仍未通过，两轮自动返修已用完。请检查未通过的验收条目后再决定是否继续。',
}
const retryReasons: Record<CodingModelRetryReason, string> = { rate_limited: '模型服务限流（HTTP 429）', overloaded: '模型服务过载（HTTP 503）', server_error: '模型服务出错（HTTP 5xx）', connection_not_sent: '未能连接模型服务，请求没有发出' }

function explainFailure(failure: unknown, fallback: string) {
  const message = ipcErrorMessage(failure, fallback)
  return Object.hasOwn(pauseReasons, message) ? pauseReasons[message]! : message
}

type PanelProps = {
  onDiscuss?: ((material: DiscussionMaterial) => void) | undefined
  codingRunId: string
  api: Pick<DevFlowDesktopApi, 'codingHarness' | 'onCodingHarnessUpdated'>
  onStatus?: (current: Pick<CodingHarnessSnapshot, 'codingRunId' | 'status'>) => void
}

function RequestBudget({ data }: { data: NonNullable<CodingHarnessSnapshot['requestBudget']> }) {
  const method = data.measurement === 'deepseek-v4.1-bpe-estimate' ? 'DeepSeek V4.1 离线分词'
    : data.measurement === 'deepseek-v4-bpe-estimate' ? 'DeepSeek V4 离线分词'
    : data.fallbackReason === 'meter-unavailable' ? '分词不可用，采用通用估算' : '通用估算'
  const observed = data.blockedBy ? '未发送' : data.reportedTokens === null ? '回执未知' : '回执输入 ' + data.reportedTokens
  const calibration = requestCalibration(data)
  return <details open={Boolean(data.blockedBy || calibration?.underestimatedPressure)}>
    <summary>主任务最近一次请求 · 估算输入 {data.tokens} tokens · {observed}</summary>
    {calibration && <p>
      {calibration.delta === 0 ? '回执与估算一致'
        : '回执比估算' + (calibration.delta > 0 ? '多 ' : '少 ') + Math.abs(calibration.delta) + ' 个 token' +
          (calibration.relativePct === null ? '' : '，占回执输入的 ' + Math.abs(calibration.relativePct) + '%')}。
      {calibration.measured === 'hard' ? '实际用量超出预留后的输入预算，下一次请求应先缩短上下文。'
        : calibration.measured === 'soft' ? '实际用量达到压缩参考线。' : '实际用量低于压缩参考线。'}
    </p>}
    <p>{method} · {data.windowSource === 'deepseek-2026-10-10' ? '模型能力配置' : '窗口未经核实，使用回退配置'}</p>
    <p>模型窗口 {data.windowTokens}，输出预留 {data.outputTokens}，安全余量 {data.safetyTokens}。可用输入 {data.inputBudget}，达到 {data.softThreshold} tokens 时考虑压缩。</p>
    {data.breakdown ? <p>消息正文 {data.breakdown.content} · 工具定义 {data.breakdown.schema} · 协议及工具调用 {data.breakdown.protocol} tokens</p> : null}
    <p>请求体 {data.bytes} / {data.payloadLimit ?? '未指定'} 字节 · {data.payloadSource === 'client-guard' ? '客户端保护上限' : data.payloadSource === 'configured' ? '请求配置上限' : '无已知上限'}</p>
    {data.remainingCalls !== null ? <p>检查时任务还可发送 {data.remainingCalls} 次，共剩 {data.remainingBytes} 字节。</p> : null}
    {data.summaries !== undefined ? <p>累计摘要 {data.summaries} 次，已缩短 {data.projectedTools} 条工具结果。完整记录保留在本地。</p> : null}
  </details>
}

export function NativeCodingHarnessPanel(props: PanelProps) {
  // A late response for a different run must not populate this review.
  return <TaskPanel key={props.codingRunId} {...props} />
}

function TaskPanel({ codingRunId, api, onStatus, onDiscuss }: PanelProps) {
  const decisionRef = useRef<HTMLDivElement>(null)
  const [snapshot, setSnapshot] = useState<CodingHarnessSnapshot | null>(null), [draft, setDraft] = useState({ key: '', text: '' }), [error, setError] = useState(''), [pending, setPending] = useState(0)
  const draftKey = JSON.stringify([snapshot?.sessionId, snapshot?.objectiveVersion, snapshot?.question?.id, snapshot?.status === 'review' ? snapshot.revision?.digest : undefined])
  const text = draft.key === draftKey ? draft.text : ''
  const setText = (value: string) => setDraft({ key: draftKey, text: value })
  const [manualMode, setManualMode] = useState(false), [manualPlan, setManualPlan] = useState('')
  const [includeNewTests, setIncludeNewTests] = useState(false)
  const [verifyRegression, setVerifyRegression] = useState(false)
  const busy = pending > 0
  // Send only the visible root task's phase. Child panels have no callback.
  const status = snapshot?.status
  useEffect(() => {
    if (status) onStatus?.({ codingRunId, status })
  }, [codingRunId, status, onStatus])
  const [permissionMode, setPermissionMode] = useState<CodingPermissionMode>('ask')
  const [profile, setProfile] = useState<'os_sandbox' | 'trusted_local' | 'container'>('os_sandbox'), [network, setNetwork] = useState<CodingSandboxNetwork>('none')
  const canIncludeNew = !manualMode && profile === 'os_sandbox' && network !== 'enabled' && snapshot?.execution?.canIncludeNewTests
  useEffect(() => {
    setIncludeNewTests(false)
  }, [codingRunId, snapshot?.objectiveVersion, snapshot?.execution?.testCommand, canIncludeNew])
  const canCompare = canIncludeNew && includeNewTests && network === 'none' && snapshot?.execution?.canVerifyRegression
  useEffect(() => {
    setVerifyRegression(false)
  }, [codingRunId, snapshot?.objectiveVersion, snapshot?.execution?.testCommand, canCompare])
  const accept = useCallback((next: CodingHarnessSnapshot) => setSnapshot(previous => previous?.codingRunId === next.codingRunId && previous.version > next.version ? previous : next), [])
  const refresh = useCallback(async () => {
    if (!api.codingHarness) return
    try { accept(await api.codingHarness({ protocolVersion: 2, type: 'get', codingRunId })) } catch (failure) { setError(explainFailure(failure, '无法读取任务')) }
  }, [api, codingRunId, accept])
  useEffect(() => {
    setSnapshot(null); setError(''); void refresh()
    const unsubscribe = api.onCodingHarnessUpdated?.(id => { if (id === codingRunId) void refresh() })
    return () => unsubscribe?.()
  }, [api, codingRunId, refresh])
  const command = async (action: Action<CodingHarnessCommand>) => {
    if (!snapshot || snapshot.controlUnavailableReason || !api.codingHarness || (busy && !['cancel', 'pause', 'steer', 'stop_comparison'].includes(action.type))) return
    setPending(value => value + 1); setError('')
    try {
      const input = { protocolVersion: 2, codingRunId, commandId: crypto.randomUUID(), expectedVersion: snapshot.version, ...action } as CodingHarnessCommand
      accept(await api.codingHarness(input)); if (action.type === 'reply' || action.type === 'steer' || action.type === 'reject') {
        setDraft(current => current.key === draftKey && current.text === text ? { key: '', text: '' } : current)
      }
    } catch (failure) { setError(explainFailure(failure, '操作未完成')); await refresh() }
    finally { setPending(value => value - 1) }
  }
  const page = async (kind: 'historyOffset' | 'revisionOffset', offset: number | null) => {
    if (offset === null || !api.codingHarness) return
    try { accept(await api.codingHarness({ protocolVersion: 2, codingRunId, type: 'get', [kind]: offset })) } catch (failure) { setError(explainFailure(failure, '无法读取任务记录')) }
  }
  const detail = async (value: CodingHarnessDetail) => {
    if (!api.codingHarness) return
    const { kind, id, offset, revisionDigest } = value
    try { accept(await api.codingHarness({ protocolVersion: 2, codingRunId, type: 'get', ...(snapshot?.historyPage ? { historyOffset: snapshot.historyPage.offset } : {}), ...(snapshot?.revisionPage ? { revisionOffset: snapshot.revisionPage.offset } : {}), detail: { kind, id, offset, ...(revisionDigest ? { revisionDigest } : {}) } })) } catch (failure) { setError(explainFailure(failure, '无法读取详情')) }
  }
  if (!snapshot) return <div aria-live="polite">{error || '正在读取 Native 任务…'}</div>
  const finished = ['completed', 'cancelled', 'failed'].includes(snapshot.status)
  const policy = snapshot.policy
  const title = snapshot.parent ? (snapshot.parent.mode==='read_only'?'只读子任务':'隔离编码子任务') : policy ? nativePolicyLabel(policy) : 'v3'
  const pendingRetry = snapshot.modelRetries?.recent.find(item => item.pending)
  const viewingExperience = snapshot.detail?.kind === 'message' && snapshot.experience?.proof &&
    [snapshot.experience.proof.before, snapshot.experience.proof.after].includes(snapshot.detail.id)
  const viewingMemoryCheck = !viewingExperience && snapshot.detail?.kind === 'message' &&
    snapshot.memoryChecks?.items.some(item => item.messageId === snapshot.detail?.id)
  const syntax = snapshot.development?.syntax
  const detailPanel = snapshot.detail ? <section aria-label="完整内容分页"><h4>{snapshot.detail.kind === 'diff' ? '改动全文' : '记录全文'} · {snapshot.detail.id}</h4><pre>{snapshot.detail.text}</pre><p>字符 {snapshot.detail.offset}–{snapshot.detail.offset + snapshot.detail.text.length} / {snapshot.detail.total}</p><button disabled={snapshot.detail.previous === null} onClick={() => void detail({ ...snapshot.detail!, offset: snapshot.detail!.previous! })}>上页内容</button><button disabled={snapshot.detail.next === null} onClick={() => void detail({ ...snapshot.detail!, offset: snapshot.detail!.next! })}>下页内容</button></section> : null
  const reviewing = Boolean(snapshot.status === 'review' && snapshot.revision && !snapshot.parent)
  const editor = <label>{reviewing ? '补充返修说明（可选）' : '补充说明或回答'}<textarea aria-label={reviewing ? '补充返修说明（可选）' : '补充说明或回答'} value={text} onChange={event => setText(event.target.value)} /></label>
  return <section className="agent-evidence-card native-coding-harness" aria-label="Native 编码任务">
    <div className="section-heading native-title"><strong>Native {title} · {snapshot.status === 'completed' && snapshot.manualValidationPlan ? '人工验收完成（无自动测试）' : snapshot.parent && snapshot.status==='review'?'已返回结果':labels[snapshot.status]}</strong><span>{snapshot.steps} 轮 · 活跃 {Math.ceil(snapshot.activeMilliseconds / 1000)} 秒</span></div>
    <NativeExecutionFacts snapshot={snapshot} finished={finished} />
    {error ? <p role="alert">{error}</p> : null}
    {policy?.mode === 'auto' && !policy.escalation && snapshot.status === 'waiting_permission' && !snapshot.permission
      ? <p>先用 Fast 做局部修改。需要更多调查时可转入 Agent，命令、网络和费用仍受本次授权限制。</p> : null}
    {policy?.escalation ? <p role="status">第 {policy.escalation.step} 步从 Fast 转入 Agent，{escalationReasons[policy.escalation.reason]}。沿用原授权和剩余预算。</p> : null}
    {snapshot.pauseReason ? <p>{pauseReasons[snapshot.pauseReason] ?? snapshot.pauseReason}</p> : null}
    {pendingRetry ? <p>{retryReasons[pendingRetry.reason]}。约 {Math.ceil(pendingRetry.delayMs / 1000)} 秒后自动重新发送（第 {pendingRetry.number}/{pendingRetry.limit} 次{pendingRetry.retryAfterMs !== undefined ? '，等待时间由模型服务指定' : ''}；重试不计入步数）。</p> : null}
    {snapshot.controlUnavailableReason ? <p role="status">{snapshot.controlUnavailableReason}</p> : null}
    {snapshot.independentVerification ? <p>{snapshot.independentVerification.status === 'preparing' ? '编码前将先生成并冻结独立验收检查。' : `已冻结 ${snapshot.independentVerification.criteriaCount} 条独立验收检查。自动返修 ${snapshot.independentVerification.repairRounds}/${snapshot.independentVerification.repairLimit ?? 2} 轮。`}{snapshot.independentVerification.lastResult === 'passed' ? '独立验收已通过。' : snapshot.independentVerification.lastResult === 'failed' ? '独立验收未通过。' : snapshot.independentVerification.lastResult === 'invalid' ? '验收检查自身出错，尚不能判断实现是否正确。' : ''}</p> : null}
    {snapshot.independentVerification?.baseline && <p>
      {snapshot.independentVerification.baseline.failed
        ? `原始代码预检有 ${snapshot.independentVerification.baseline.failed} 项未通过，另有 ${snapshot.independentVerification.baseline.passed} 项通过。已核对每项的预期结果，仍需验证最终修订。`
        : '这些检查在原始代码上全部通过，可以发现已有行为的回归，无法单独证明新增要求已实现。'}
    </p>}
    {snapshot.development && <p aria-label="开发建议">
      下一步建议先{stepAdvice[snapshot.development.next]}。已读 {snapshot.development.reads} 个文件，编辑涉及 {snapshot.development.changedFiles} 个文件。
      {snapshot.development.risks > 0 && <>有 {snapshot.development.risks} 个边界场景可供核对。</>}
    </p>}
    {syntax && <div className="syntax-finding" role="note" aria-label="写入时的语法诊断">
      <div><strong>写入时发现语法错误</strong><code>{syntax.code === 'invalid_regexp' ? '正则表达式无效' : 'TS' + syntax.code}</code></div>
      <div><code>{syntax.path}</code><span>第 {syntax.line} 行第 {syntax.column} 列</span></div>
      {syntax.pendingFiles !== undefined && syntax.pendingFiles > 1 && <p>
        还有 {syntax.pendingFiles} 个文件存在语法错误。{syntax.repeats > 1 ? '优先显示重复报错最多的文件。' : '当前显示最近报错的文件。'}
      </p>}
      {syntax.repeats > 1 && <p>该文件连续 {syntax.repeats} 次写入都在附近报错，请检查这一行和前后的代码。</p>}
    </div>}
    {!snapshot.controlUnavailableReason && snapshot.status === 'waiting_permission' && !snapshot.permission ? <div className="coding-permission-card native-preflight">
      <h4>允许这次任务在候选目录中工作</h4>
      <p>允许搜索、读取和修改候选文件，运行以下测试和安装计划。最多并行委派 3 个子任务，编码子任务各用独立目录。最终改动另行批准。</p>
      <p>总上限 {snapshot.execution?.maxTokens ?? '未知'} tokens / ${snapshot.execution?.maxCostUsd ?? '未知'}，包含子任务和上下文压缩。缓存命中的输入不计入 token 上限。</p>
      {snapshot.independentVerification && !manualMode && <p>
        自动验收会根据任务生成独立检查，费用计入总额度。批准修订后会执行最终验证。
        {profile === 'container' && snapshot.independentVerification.offlineNodeChecks
          ? '本次授权包括先用原始代码的独立副本，在断网容器内预检生成的 Node 检查。'
          : null}
        {profile === 'os_sandbox' && network === 'none' && snapshot.independentVerification.sandboxNodeChecks
          ? '本次授权包括先用原始代码的独立副本，在断网系统沙箱中预检生成的 Node 检查。'
          : null}
      </p>}
      <p>源文件与新增文件将纳入快照。新任务排除 .env、.env.*、.aws、.ssh、credentials、依赖和缓存目录，其他文件仍可能含有敏感信息。</p>
      <details className="native-id"><summary>基线与输入快照 · {snapshot.execution?.baseline?.slice(0, 12)}</summary>
        <p>基线 <code>{snapshot.execution?.baseline}</code></p>
        <p>输入摘要 <code>{snapshot.execution?.inputDigest}</code></p>
      </details>
      {snapshot.execution?.dirtyPaths?.length ? <details open><summary>这次一并纳入的现有改动（授权即确认此输入）</summary><pre>{snapshot.execution.dirtyPaths.join('\n')}</pre></details> : null}
      <label><input type="checkbox" checked={manualMode} onChange={event => setManualMode(event.target.checked)} />本任务没有适用的自动测试，事先选择人工验收</label>
      {manualMode ? <label>人工验收计划<textarea aria-label="人工验收计划" value={manualPlan} onChange={event => setManualPlan(event.target.value)} /><small>写明检查步骤与预期结果。最终需填写实际检查依据；不会产生自动测试通过记录，工作流的测试门禁仍保留。</small></label> : <pre>{snapshot.execution?.testCommand || '尚无自动测试命令；请选择明确的人工验收计划。'}</pre>}
      {snapshot.execution?.dependencyCommand ? <p>依赖准备（可能联网并运行安装脚本）：<code>{snapshot.execution.dependencyCommand}</code>。候选和最终验证各自安装。</p> : null}
      <div className="native-settings"><div><label>命令执行方式 <select value={profile} onChange={event => setProfile(event.target.value as typeof profile)}>
        {snapshot.execution?.profiles.map(item => <option key={item.kind} value={item.kind} disabled={!item.available}>{item.kind === 'os_sandbox' ? '系统沙箱（默认）' : item.kind === 'trusted_local' ? '本机可信执行' : '受管容器'}</option>)}
      </select></label>
      <p>{snapshot.execution?.profiles.find(item => item.kind === profile)?.reason}</p></div>
      <div><label>额外操作权限 <select value={permissionMode} onChange={event => setPermissionMode(event.target.value as CodingPermissionMode)}><option value="ask">逐条确认</option><option value="sandbox_rules">沙箱内按规则放行</option><option value="unattended">无人值守（需要确认时拒绝）</option></select></label>
      <p>规则按命令和参数逐项匹配，复合命令需确认。</p></div></div>
      {profile === 'os_sandbox' && snapshot.execution?.profiles.some(item => item.kind === profile && item.npmRegistry) && <label>
        <input type="checkbox" checked={network === 'npm_registry'} onChange={event => setNetwork(event.target.checked ? 'npm_registry' : 'none')} />
        仅允许查询和下载公共 npm 包（包名会发送到 registry.npmjs.org，其他地址仍断网）
      </label>}
      {profile === 'os_sandbox' ? <label><input type="checkbox" checked={network === 'enabled'} onChange={event => setNetwork(event.target.checked ? 'enabled' : 'none')} />允许本任务沙箱命令联网（完整网络，默认关闭，含安装脚本和子任务）</label> : null}
      {canIncludeNew && <label>
        <input type="checkbox" checked={includeNewTests} onChange={event => setIncludeNewTests(event.target.checked)} />
        在候选验证中追加本次新建的测试文件（最多 8 个）
        <small>提交前使用保存的命令运行新测试代码，并要求候选命令通过。最终验收仍会单独运行原测试。</small>
      </label>}
      {canCompare && <label>
        <input type="checkbox" checked={verifyRegression} onChange={event => setVerifyRegression(event.target.checked)} />
        提交前复现原问题（适用于修复缺陷）
        <small>每次提交时会额外准备四个断网副本，用报告器核对原有测试和新增测试。需保留原有测试与依赖，至少一项新增断言在原版稳定失败、在候选版通过。会增加执行时间。</small>
      </label>}
      <button className="confirm-revision" disabled={busy || !snapshot.execution?.profiles.find(item => item.kind === profile)?.available || (manualMode ? !manualPlan.trim() : !snapshot.execution?.testCommand.trim())} onClick={() => void command({ type: 'authorize', profile, permissionMode, ...(profile === 'os_sandbox' ? { network } : {}), ...(canIncludeNew && includeNewTests ? {includeNewTests: true as const} : {}), ...(canCompare && verifyRegression ? {verifyRegression:true as const} : {}), ...(manualMode ? { manualValidationPlan: manualPlan } : {}) })}>授权并开始</button>
    </div> : null}
    {!snapshot.controlUnavailableReason && snapshot.permission ? <div className="coding-permission-card native-operation"><NativeOperation permission={snapshot.permission} child={Boolean(snapshot.parent)} />
      <button disabled={busy} onClick={() => void command({ type: 'permission', permissionId: snapshot.permission!.id, decision: 'approved' })}>允许这次操作</button>
      <button disabled={busy} onClick={() => void command({ type: 'permission', permissionId: snapshot.permission!.id, decision: 'approved', scope: 'task' })}>{snapshot.parent ? '本子任务内允许' : '本任务内允许'}</button>
      <button disabled={busy} onClick={() => void command({ type: 'permission', permissionId: snapshot.permission!.id, decision: 'rejected' })}>拒绝</button>
    </div> : null}
    {snapshot.question ? <div className="agent-evidence-card native-question"><h4>需要你的回答</h4><p>{snapshot.question.text}</p>
      {snapshot.question.options.map(option => <button key={option} disabled={busy} onClick={() => setText(option)}>{option}</button>)}
    </div> : null}
    {snapshot.memoryChecks?.items.length ? <section aria-label="初始记忆核对" className="agent-evidence-card agent-evidence-card--warn memory-checks">
      <h4>{finished ? '读取时的记忆差异' : '请核对初始记忆与代码'}</h4>
      <p>读取时发现以下差异。请结合后续记录核对配置名与原值。</p>
      {snapshot.memoryChecks.items.map(check => <div className="memory-check" key={check.messageId}>
        <div><strong>{check.kind === 'similar_identifier_only' ? '仅名称相近' : '时长不符'}</strong>
        <p><code>{check.path}</code> · 第 {check.lines.join('、')} 行</p></div>
        <button type="button" aria-pressed={snapshot.detail?.kind === 'message' && snapshot.detail.id === check.messageId} aria-label={'查看 ' + check.path + ' 的读取记录'}
          onClick={() => void detail({kind:'message',id:check.messageId,offset:0})}>查看读取记录</button>
      </div>)}
      {snapshot.memoryChecks.total > snapshot.memoryChecks.items.length
        ? <small>共 {snapshot.memoryChecks.total} 处，显示最近 {snapshot.memoryChecks.items.length} 处。其他记录可在任务对话中查看。</small> : null}
      {viewingMemoryCheck ? detailPanel : null}
    </section> : null}
    {snapshot.revision && <NativeReviewDesk
      key={JSON.stringify([snapshot.sessionId, snapshot.objectiveVersion, snapshot.revision.digest, snapshot.status === 'review'])}
      revision={snapshot.revision}
      editable={snapshot.status === 'review' && !snapshot.parent && !snapshot.controlUnavailableReason}
      feedback={text}
      onDecide={() => { decisionRef.current?.scrollIntoView({ block: 'nearest' }); decisionRef.current?.focus({ preventScroll: true }) }}
      onDiscuss={onDiscuss}
      onRead={path => void detail({ kind: 'diff', id: path, revisionDigest: snapshot.revision!.digest, offset: 0 })}
      tools={<>
      {snapshot.revisionPage && snapshot.revisionPage.total > 30 ? <p>文件 {snapshot.revisionPage.offset + 1}–{snapshot.revisionPage.offset + snapshot.revision.files.length} / {snapshot.revisionPage.total} <button disabled={snapshot.revisionPage.previous === null} onClick={() => void page('revisionOffset', snapshot.revisionPage!.previous)}>上一页文件</button><button disabled={snapshot.revisionPage.next === null} onClick={() => void page('revisionOffset', snapshot.revisionPage!.next)}>下一页文件</button></p> : null}
      {snapshot.revision.regression && <RegressionProof proof={snapshot.revision.regression} review={snapshot.status === 'review'} />}
      {snapshot.peerReview && <IndependentReview review={snapshot.peerReview}/>}
      {snapshot.testComparison && <RegressionResult result={snapshot.testComparison}
        stop={snapshot.controlUnavailableReason ? undefined : () => void command({
          type: 'stop_comparison', revisionDigest: snapshot.testComparison!.revisionDigest, objectiveVersion: snapshot.objectiveVersion,
        })} />}
      </>}>
      {feedback => !snapshot.controlUnavailableReason && snapshot.status === 'review' && !snapshot.parent ?
        <div ref={decisionRef} tabIndex={-1} aria-label="审查决定"><RevisionApproval
          key={JSON.stringify([snapshot.sessionId, snapshot.objectiveVersion, snapshot.revision!.digest,
            snapshot.acceptance, snapshot.manualValidationPlan, snapshot.memoryChecks, snapshot.peerReview, snapshot.testComparison])}
          snapshot={snapshot} digest={snapshot.revision!.digest} feedback={feedback} editor={editor} note={text.trim()} busy={busy} command={command} /></div> : null}
    </NativeReviewDesk>}
    {snapshot.detail?.kind === 'diff' && detailPanel}
    {snapshot.children.some(child => child.status === 'waiting_permission') ? <p role="status">子任务需要授权，请在下方核对并处理。</p> : null}
    {snapshot.children.map(child => <details key={child.id} open={child.status === 'waiting_permission' || child.status === 'waiting_input'}><DelegateSummary child={child}/><DelegateDetails child={child}/><NativeCodingHarnessPanel codingRunId={child.id} api={api} /></details>)}
    {snapshot.controlUnavailableReason ? null : snapshot.parent?.role==='reviewer' ? (
      ['ready','running'].includes(snapshot.status)?<button disabled={busy} onClick={()=>void command({type:'cancel'})}>停止本次审查</button>:null
    ) : !finished ? <>
      {!reviewing && editor}
      {snapshot.status === 'reconciling' && snapshot.pauseReason === 'model_delivery_unknown' ? <p>上一次请求可能已经产生费用，无法确认是否收到完整结果。<button disabled={busy} onClick={() => void command({ type: 'retry_unknown' })}>知情授权一次新请求（可能重复计费）</button></p> : null}
      {snapshot.status === 'paused' && snapshot.pauseReason === 'task_limit' && snapshot.limits && !snapshot.parent ? <p>金额与 token 总额度保持原授权。<button disabled={busy} onClick={() => void command({ type: 'extend_limits', maxSteps: Math.min(10000, snapshot.limits!.maxSteps + 40), maxActiveMilliseconds: Math.min(24 * 60 * 60_000, snapshot.limits!.maxActiveMilliseconds + 30 * 60_000) })}>增加 40 步与 30 分钟</button></p> : null}
      {snapshot.status === 'paused' && snapshot.pauseReason === 'authorization_expired' && !snapshot.parent ? <p>原有工具范围和金额上限不变。<button disabled={busy} onClick={() => void command({ type: 'renew_authorization' })}>续签 24 小时执行授权</button></p> : null}
      <div>{!reviewing && <button disabled={!text.trim() || (busy && Boolean(snapshot.question))} onClick={() => void command(snapshot.question ? { type: 'reply', questionId: snapshot.question.id, objectiveVersion: snapshot.objectiveVersion, text } : { type: 'steer', text })}>{snapshot.question ? '回答并继续' : '补充任务说明'}</button>}
        {snapshot.status === 'paused' ? <button disabled={busy} onClick={() => void command({ type: 'resume' })}>继续</button> : <button disabled={!['running', 'applying', 'verifying'].includes(snapshot.status)} onClick={() => void command({ type: 'pause' })}>暂停</button>}
        <button onClick={() => void command({ type: 'cancel' })}>取消任务</button>
      </div>
    </> : <p>{snapshot.status === 'completed' ? snapshot.manualValidationPlan ? '已保存人工验收依据，未执行自动测试；后续测试与业务门禁仍按工作流规则执行。' : '代码技术验证已完成；业务验收仍由工作流的人工门禁决定。' : '已保留任务记录与恢复证据。'}</p>}
    {snapshot.experience && <CodingExperience data={snapshot.experience} completed={finished}
      active={viewingExperience ? snapshot.detail?.id : undefined} inspect={id => void detail({kind:'message',id,offset:0})}>
      {viewingExperience ? detailPanel : null}
    </CodingExperience>}
    {snapshot.plan ? <section aria-label="任务计划" className="native-plan">
      <h4>任务计划</h4>
      <p>已完成 {snapshot.plan.nodes.filter(node => node.status === 'done').length} / {snapshot.plan.nodes.length} 项 · 计划版本 {snapshot.plan.version}</p>
      <ol>{snapshot.plan.nodes.map(node => <li key={node.id}>
        <strong>{node.title}</strong> · {{ pending: '待处理', in_progress: '进行中', done: '已完成', dropped: '已放弃' }[node.status]}{node.owner === 'host' ? '（宿主验收）' : ''}
        {node.dependsOn.length ? <small> · 依赖 {node.dependsOn.map(id => snapshot.plan!.nodes.find(item => item.id === id)?.title ?? id).join('、')}</small> : null}
        {node.dropReason ? <p>{node.dropReason}</p> : null}
        {node.evidenceRefs.length ? <small> · 证据 {node.evidenceRefs.join('、')}</small> : null}
      </li>)}</ol>
    </section> : null}
    <details><summary>用量与费用明细</summary>
    {snapshot.requestBudget ? <RequestBudget data={snapshot.requestBudget} /> : null}
    <p className="meta">任务累计输入 {snapshot.cost.inputTokens ?? '未知'} / 输出 {snapshot.cost.outputTokens ?? '未知'} tokens · 费用 {snapshot.cost.costUsd === null ? '待权威账本核定' : `${snapshot.cost.costUsd.toFixed(4)}`} · {snapshot.cost.pendingSettlements} 笔待结算 · {snapshot.cost.unknownAttempts} 笔用量待核对</p>
    {snapshot.cost.costUsd === null && snapshot.cost.knownCostUsd !== undefined ? <p>已确认费用小计 ${snapshot.cost.knownCostUsd.toFixed(4)}；另有 {snapshot.cost.unknownCostCount} 笔金额未确认。</p> : null}
    </details>
    {snapshot.evidence.map(evidence => <p key={evidence.id}>{evidence.status} · {evidence.summary}</p>)}
    {snapshot.permissionPolicy ? <details><summary>权限规则与记录 · 已询问 {snapshot.permissionPolicy.humanPrompts} 次，自动判定 {snapshot.permissionPolicy.automaticDecisions} 次</summary><p>{snapshot.permissionPolicy.mode === 'ask' ? '逐条确认' : snapshot.permissionPolicy.mode === 'sandbox_rules' ? '沙箱内按规则放行' : '无人值守'}。拒绝优先于询问，询问优先于允许。任务授权在修改目标或到期后失效。</p>{snapshot.permissionPolicy.rules.length ? snapshot.permissionPolicy.rules.map((rule, index) => <p key={index}>{rule.decision} · <code>{JSON.stringify(rule.prefix)}</code></p>) : <p>尚未配置命令规则，额外操作默认需要确认。</p>}</details> : null}
    {snapshot.modelRetries ? <details><summary>模型请求自动重试（{snapshot.modelRetries.total} 次）</summary>{snapshot.modelRetries.recent.map(item => <p key={item.attemptId}>第 {item.step} 步 · {retryReasons[item.reason]} · 第 {item.number}/{item.limit} 次 · 等待 {Math.ceil(item.delayMs / 1000)} 秒{item.retryAfterMs !== undefined ? '（模型服务指定）' : ''}</p>)}</details> : null}
    {snapshot.diagnostics ? <details><summary>恢复诊断与资料保留</summary><p>检查点 {snapshot.diagnostics.checkpoint} · 目标版本 {snapshot.diagnostics.objectiveVersion} · {snapshot.diagnostics.profile === 'os_sandbox' ? '系统沙箱' : snapshot.diagnostics.profile === 'container' ? '受管容器' : '本机可信执行'} · {snapshot.diagnostics.writerActive ? '执行单元尚未退出' : '当前无执行单元'}</p><p>未确定操作：{snapshot.diagnostics.uncertainTotal}。未知请求不会自动重发，未知工具效果须先对账。</p>{snapshot.diagnostics.uncertainOperations.map(item => <p key={item.id}>{item.kind} · {item.id} · {item.status}</p>)}<p>{snapshot.storage?.reason}</p>{!snapshot.controlUnavailableReason && snapshot.storage?.cleanupAllowed ? <button disabled={busy} onClick={() => void command({ type: 'cleanup_scratch' })}>清理可重建工作副本，保留全部证据</button> : null}</details> : null}
    <details><summary>任务对话与工具记录（{snapshot.historyPage?.total ?? snapshot.messages.length}）</summary>{snapshot.messages.map(message => <div key={message.id}><strong>{message.role === 'user' ? '你' : message.role === 'assistant' ? 'Native' : '工具结果'}</strong><pre>{message.text}</pre>{message.truncated ? <button onClick={() => void detail({ kind: 'message', id: message.id, offset: 0 })}>记录较长，逐页查看全文</button> : null}</div>)}
      {snapshot.historyPage ? <p><button disabled={snapshot.historyPage.previous === null} onClick={() => void page('historyOffset', snapshot.historyPage!.previous)}>更早记录</button><button disabled={snapshot.historyPage.next === null} onClick={() => void page('historyOffset', snapshot.historyPage!.next)}>后续记录</button></p> : null}
    </details>
    {!viewingMemoryCheck && !viewingExperience && snapshot.detail?.kind !== 'diff' && detailPanel}
  </section>
}

function RevisionApproval({ snapshot, digest, feedback, busy, command, editor, note }: {
  note: string
  editor: React.ReactNode
  feedback: string
  snapshot: CodingHarnessSnapshot
  digest: string
  busy: boolean
  command: (action: Action<CodingHarnessCommand>) => Promise<void>
}) {
  const [rejecting, setRejecting] = useState(false)
  const [steering, setSteering] = useState(false)
  const [confirmedCriteria, setConfirmedCriteria] = useState<string[]>([])
  const [manualEvidence, setManualEvidence] = useState('')
  const complete = snapshot.acceptance?.every(c => confirmedCriteria.includes(c.id)) ?? true
  const identity = { revisionDigest:digest, objectiveVersion:snapshot.objectiveVersion }
  const proof = manualEvidence.trim()
  const [override, setOverride] = useState('')
  const offer = snapshot.reviewOffer
  const review = snapshot.peerReview
  const comparison = snapshot.testComparison
  const waiting = review?.verdict === 'pending' || comparison?.status === 'running'
  const reviewConcern = review && review.verdict !== 'ready'
  const comparisonConcern = comparison && comparison.status !== 'changed'
  const needsReason = !waiting && (reviewConcern || comparisonConcern)
  return <div className="revision-approval">
    <div className="native-opinions">
    {snapshot.comparisonOffer && <RegressionOffer offer={snapshot.comparisonOffer} disabled={busy || waiting}
      compare={() => void command({ type: 'compare_tests', ...identity })}/>}
    {offer && !review && <div className="native-peer-review">
      <h4>需要第二份意见？</h4>
      <p>让同一模型用独立会话只读核对任务、验收条目和这版代码。最多 {offer.maxSteps} 步、{offer.maxTokens} tokens、${offer.maxCostUsd}，共用剩余额度。</p>
      {!!offer.reservedSteps && <p>为可能的返修预留 {offer.reservedSteps} 步，实际仍受总额度限制。</p>}
      <button disabled={busy} onClick={()=>void command({type:'request_review',...identity})}>请求独立审查</button>
    </div>}
    </div>
    {needsReason&&<label>保留当前修改的依据
      <textarea aria-label="保留当前修改的依据" value={override} maxLength={2000} onChange={event=>setOverride(event.target.value)}/>
      <small>可以直接退回修改。若决定批准，请说明如何核对审查意见、测试结果或弥补缺失的证据。</small>
    </label>}
    {snapshot.acceptance?.length ? <fieldset>
      <legend>核对已确认需求中的验收条目</legend>
      {snapshot.acceptance.map(criterion => <label key={criterion.id}>
        <input type="checkbox" checked={confirmedCriteria.includes(criterion.id)}
          onChange={event => {
            const checked = event.currentTarget.checked
            setConfirmedCriteria(current => checked ? [...current, criterion.id] : current.filter(id => id !== criterion.id))
          }}/>
        <span>{criterion.text}<small title={criterion.sourceRef}>来自 {criterion.sourceRef.length > 52 ? criterion.sourceRef.slice(0, 24) + '…' + criterion.sourceRef.slice(-12) : criterion.sourceRef}</small></span>
      </label>)}
    </fieldset> : <p>没有结构化验收条目。自动测试以外的业务要求仍需人工验收。</p>}
    {snapshot.manualValidationPlan ? <div>
      <p>事先选定的人工验收计划为 {snapshot.manualValidationPlan}</p>
      <label>实际人工检查依据<textarea aria-label="实际人工检查依据" value={manualEvidence}
        onChange={event => setManualEvidence(event.target.value)}/></label>
      <p>请确认已检查这份冻结修订。宿主会核对交付字节，不运行自动测试。</p>
    </div> : null}
    {editor}
    {feedback.length > 8000 && <p role="alert">返修意见最多 8,000 字，请精简。</p>}
    {feedback && <p className="meta">还有待处理的意见。确认退回会把清单和补充说明一起交给 Agent。若想批准，请先移出意见并清空补充说明。</p>}
    <div className="revision-actions">
      <button className="confirm-revision" disabled={busy || waiting || Boolean(feedback) || (needsReason&&!override.trim()) || !complete || Boolean(snapshot.manualValidationPlan && !proof)}
        onClick={() => void command({ type:'approve', ...identity, confirmedCriteria,...(reviewConcern && { reviewOverride: override.trim() }),
          ...(comparisonConcern && { comparisonOverride: override.trim() }),
          ...(snapshot.manualValidationPlan ? { manualValidationEvidence: proof } : {}) })}>
        {snapshot.manualValidationPlan ? '确认人工验收并批准' : '批准最终改动'}
      </button>
      <button disabled={busy || waiting} onClick={() => setRejecting(true)}>退回继续改进</button>
      {note && <button type="button" disabled={busy || waiting || note !== feedback || note.length > 32000}
        onClick={() => setSteering(true)}>修改任务目标</button>}
      {note && note !== feedback && <p className="meta">修改目标会替换当前审查，若要另改目标，请先处理清单里的意见。</p>}
      {steering && <ReviewDialog title="确认修改任务目标" confirmLabel="确认修改目标"
        disabled={busy || waiting || note !== feedback || !note || note.length > 32000} onCancel={() => setSteering(false)}
        onConfirm={() => { setSteering(false); void command({ type: 'steer', text: note }) }}>
        <p>将更新目标 v{snapshot.objectiveVersion}，停止旧目标的活动子任务，当前修订将失效。继续执行可能产生模型费用。</p>
        <pre className="workflow-confirm-text">{note}</pre>
        <p className="meta">只想对这一版提意见时，请返回选择“退回继续改进”。</p>
      </ReviewDialog>}
      {rejecting && <ReviewDialog title="确认返修内容" confirmLabel="确认退回"
        disabled={busy || waiting || feedback.length > 8000} onCancel={() => setRejecting(false)}
        onConfirm={() => {
          setRejecting(false)
          void command({ type: 'reject', ...identity, ...(feedback && { feedback }) })
        }}>
        <p>目标 v{snapshot.objectiveVersion} · 修订 <code>{digest.slice(0, 12)}</code></p>
        {feedback ? <pre className="workflow-confirm-text">{feedback}</pre> : <p>未填写补充意见。Agent 将依据已有记录继续调查和改进。</p>}
        {feedback.length > 8000 && <p role="alert">最多 8,000 字，请返回精简。</p>}
        <p className="meta">继续执行会共用本任务的剩余预算，可能产生模型费用。下一版需要重新批准。</p>
      </ReviewDialog>}
    </div>
  </div>
}
