import { useId, useState } from 'react'
import { MAX_MANUAL_VALIDATION_LENGTH } from '@ai-devflow/shared'
import type { CodingHarnessCommand, CodingHarnessSnapshot, CodingPermissionMode, CodingSandboxNetwork } from '@ai-devflow/shared'

type Grant = Omit<Extract<CodingHarnessCommand, { type: 'authorize' }>,
  'protocolVersion' | 'codingRunId' | 'commandId' | 'expectedVersion'>
type Props = { snapshot: CodingHarnessSnapshot; busy: boolean; authorize(action: Grant): void }
const environments = { os_sandbox: '系统沙箱', trusted_local: '本机可信执行', container: '受管容器' }
const networkLabels = { none: '断网', npm_registry: '仅访问 npm', enabled: '完整网络' }

export function NativePreflight(props: Props) {
  const { codingRunId, objectiveVersion, execution, independentVerification } = props.snapshot
  // Only changes to the proposal being authorized reset the choices. Polling
  // and background token settlements must not erase an in-progress plan.
  return <GrantForm {...props} key={JSON.stringify([codingRunId, objectiveVersion, execution, props.snapshot.policy,
    independentVerification?.offlineNodeChecks, independentVerification?.sandboxNodeChecks])} />
}

function GrantForm({ snapshot, busy, authorize }: Props) {
  const { execution, independentVerification } = snapshot
  const containerOnly = execution?.requiredChecks === 'offline_container'
  const [profile, setProfile] = useState<Grant['profile']>(containerOnly ? 'container' : 'os_sandbox')
  const [network, setNetwork] = useState<CodingSandboxNetwork>('none')
  const [permissionMode, setPermissionMode] = useState<CodingPermissionMode>('ask')
  const [manualMode, setManualMode] = useState(false)
  const [manualPlan, setManualPlan] = useState('')
  const [includeNewTests, setIncludeNewTests] = useState(false)
  const [verifyRegression, setVerifyRegression] = useState(false)
  const delegation = snapshot.parent || snapshot.policy?.mode === 'fast' ? ''
    : snapshot.policy?.strategy === 'fast' ? '升级到 Agent 后可并行委派最多 3 个子任务。'
    : '最多并行委派 3 个子任务。'
  const group = useId()
  const active = execution?.profiles.find(item => item.kind === profile)
  const missingContainer = containerOnly && (!active?.available || active.network !== 'none')
  const canIncludeNew = !manualMode && profile === 'os_sandbox' && network !== 'enabled' && execution?.canIncludeNewTests
  const canCompare = canIncludeNew && includeNewTests && network === 'none' && execution?.canVerifyRegression
  const planTooLong = manualMode && manualPlan.length > MAX_MANUAL_VALIDATION_LENGTH
  const disabled = busy || planTooLong || missingContainer || !active?.available ||
    (manualMode ? !manualPlan.trim() : !execution?.testCommand.trim())
  const clearExtraChecks = () => { setIncludeNewTests(false); setVerifyRegression(false) }
  const submit = () => {
    if (disabled) return
    authorize({ type: 'authorize', profile, permissionMode,
      ...(profile === 'os_sandbox' ? { network } : {}),
      ...(canIncludeNew && includeNewTests ? { includeNewTests: true } : {}),
      ...(canCompare && verifyRegression ? { verifyRegression: true } : {}),
      ...(manualMode ? { manualValidationPlan: manualPlan } : {}) })
  }
  const networkNote = profile === 'trusted_local' ? '使用本机网络和当前用户权限'
    : profile === 'container' ? active?.network === 'none' ? '断网' : active?.network === 'bridge' ? '允许联网' : '网络待核对'
    : networkLabels[network]

  return <section className="coding-permission-card native-preflight" aria-label="开工授权">
    <header>
      <h4>允许这次任务在候选目录中工作</h4>
      <span>授权有效期 24 小时 · 最终改动另行批准</span>
    </header>
    <p>可搜索、读取和修改候选文件，按下方计划验证。{delegation}{delegation && '编码子任务各用独立目录。'}</p>
    <div className="native-input-note">
      <details className="native-id"><summary>快照与预算说明 · {execution?.baseline?.slice(0, 12) || '待核对'}</summary>
        <p>上限包含子任务和上下文压缩。缓存命中的输入不计入 token 上限。</p>
        <p>基线 <code>{execution?.baseline || '未提供'}</code></p>
        <p>输入摘要 <code>{execution?.inputDigest || '未提供'}</code></p>
        <p>新任务排除 .env、.env.*、.aws、.ssh、credentials、依赖和缓存目录。</p>
      </details>
      <p>快照含源文件与新增文件，已排除常见私密配置。请留意其他文件中的敏感信息。</p>
    </div>
    {!!execution?.dirtyPaths?.length && <details open className="native-dirty">
      <summary>这次一并纳入的现有改动（授权即确认此输入） · {execution.dirtyPaths.length} 个文件</summary>
      <pre>{execution.dirtyPaths.join('\n')}</pre>
    </details>}
    {containerOnly && <p className="task-status-reminder">基线要求在断网容器内自动测试。请保留已提交的验收计划。</p>}
    {execution?.requiredChecks === 'approved_tests' && <p>已指定必须执行的自动验收，不能改为人工验收。</p>}
    <div className="native-grant-options">
      <section aria-label="执行环境与权限">
        <h4>执行环境</h4>
        <label>命令执行方式 <select value={profile} disabled={containerOnly} onChange={event => {
          setProfile(event.target.value as Grant['profile'])
          setNetwork('none')
          setPermissionMode('ask')
          clearExtraChecks()
        }}>
          {execution?.profiles.map(p => <option key={p.kind} value={p.kind} disabled={!p.available}>
            {environments[p.kind]}{p.kind === 'os_sandbox' && !containerOnly ? '（默认）' : ''}
          </option>)}
        </select></label>
        {missingContainer ? <p role="alert">需要可用的断网容器。请先核对镜像和网络设置，不会改在本机执行。</p>
          : <p>{active?.reason || '当前执行方式不可用，请核对项目设置。'}</p>}
        {profile === 'os_sandbox' && <>
          <fieldset className="native-network">
            <legend>沙箱命令的网络权限</legend>
            {(['none', 'npm_registry', 'enabled'] as const).filter(n => n !== 'npm_registry' || active?.npmRegistry)
              .map(value => <label key={value} className={network === value ? 'chosen' : ''}>
                <input type="radio" name={group} checked={network === value} onChange={() => {
                  setNetwork(value)
                  clearExtraChecks()
                }} />{networkLabels[value]}
              </label>)}
          </fieldset>
          {network !== 'none' && <p>{network === 'npm_registry'
            ? '仅允许查询和下载公共 npm 包。包名会发送到 registry.npmjs.org，其他地址仍断网。'
            : '允许本任务沙箱命令联网，包含安装脚本和子任务。请先核对命令和来源。'}</p>}
        </>}
        <label>额外操作权限 <select value={permissionMode} onChange={event => setPermissionMode(event.target.value as CodingPermissionMode)}>
          <option value="ask">逐条确认</option>
          {profile !== 'trusted_local' && <option value="sandbox_rules">沙箱内按规则放行</option>}
          <option value="unattended">无人值守（需要确认时拒绝）</option>
        </select></label>
        {profile === 'trusted_local' && <p>本机可信执行不会按沙箱规则自动放行命令。</p>}
        {permissionMode !== 'ask' && <p>{permissionMode === 'sandbox_rules'
          ? '按命令和参数逐项匹配规则，复合命令需确认。' : '需要你确认的操作会被拒绝，任务可能因此暂停。'}</p>}
      </section>
      <section aria-label="执行与验证计划">
        <h4>验证计划</h4>
        {!execution?.requiredChecks && <label><input type="checkbox" checked={manualMode} onChange={event => {
          setManualMode(event.target.checked)
          clearExtraChecks()
        }} />本任务没有适用的自动测试，事先选择人工验收</label>}
        {manualMode ? <label>人工验收计划<textarea aria-label="人工验收计划" aria-invalid={planTooLong} value={manualPlan}
          onChange={event => setManualPlan(event.target.value)} />
          {planTooLong && <span role="alert">计划最多 {MAX_MANUAL_VALIDATION_LENGTH.toLocaleString('en-US')} 字，请精简后授权。</span>}
          <small>写明检查步骤与预期结果。最终需填写实际检查依据，不会产生自动测试通过记录。测试门禁仍保留。</small>
        </label> : execution?.testCommand.trim() ? <pre aria-label="将运行的测试命令" data-raw-material>{execution.testCommand}</pre>
          : <p role="alert">请先在项目中保存自动测试命令{!execution?.requiredChecks && '，或选择人工验收'}。</p>}
        {execution?.dependencyCommand && <p>依赖准备 <code data-raw-material>{execution.dependencyCommand}</code>。候选和最终验证分别安装，可能运行安装脚本。</p>}
        {independentVerification && !manualMode && <p>
          {execution?.requiredChecks === 'approved_tests' ? '批准修订后会执行已指定的最终验证。'
            : '编码前先生成并固定独立检查，费用计入总额度。批准修订后会执行最终验证。'}
          {profile === 'container' && independentVerification.offlineNodeChecks &&
            '将用原始代码副本，在断网容器内预检生成的 Node 检查。'}
          {profile === 'os_sandbox' && network === 'none' && independentVerification.sandboxNodeChecks &&
            '将用原始代码副本，在断网系统沙箱中预检生成的 Node 检查。'}
        </p>}
        {canIncludeNew && <label>
          <input type="checkbox" checked={includeNewTests} onChange={event => {
            setIncludeNewTests(event.target.checked)
            setVerifyRegression(false)
          }} />在候选验证中追加本次新建的测试文件（最多 8 个）
          <small>提交前使用保存的命令运行新测试代码，并要求候选命令通过。最终验收仍会单独运行原测试。</small>
        </label>}
        {canCompare && <label>
          <input type="checkbox" checked={verifyRegression} onChange={event => setVerifyRegression(event.target.checked)} />
          提交前复现原问题（适用于修复缺陷）
          <small>每次提交额外准备四个断网副本。需保留原测试与依赖，至少一项新增断言要在原版稳定失败、在候选版通过。会增加执行时间。</small>
        </label>}
      </section>
    </div>
    <footer>
      <button className="confirm-revision" disabled={disabled} onClick={submit}>授权并开始</button>
      <span>{environments[profile]} · {networkNote} · {manualMode ? '人工验收' : '自动验证'}</span>
    </footer>
  </section>
}
