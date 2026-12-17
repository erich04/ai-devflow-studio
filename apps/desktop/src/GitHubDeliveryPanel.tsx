import type {
  GitHubDeliveryIntent,
  GitHubDeliveryOperatorOutcome,
  GitHubDeliveryRevocationCheck,
} from '@ai-devflow/shared'
import { Check, CirclePause, FileDiff, GitPullRequestDraft, ShieldCheck } from 'lucide-react'
import type { useDeliveryReview } from './DeliveryReceipt'
import './delivery-workspace.css'

const progress = [
  { label: '整理交付包', icon: FileDiff },
  { label: 'Web 审批', icon: ShieldCheck },
  { label: '创建草稿 PR', icon: GitPullRequestDraft },
]

type DeliveryStatus = GitHubDeliveryIntent['status']
const deliveryStep = {
  approval_required: [1, '待审批', '请 Lead 或 Owner 在团队控制台的「交付审批」中核对这次提交。以 Web 显示的截止时间为准，修订不会延长原申请的 24 小时有效期。'],
  approved: [2, '已批准', '等待后台发布这次提交。修改交付材料后需要重新审批。'],
  publishing_branch: [2, '发布分支中', '正在发布批准的提交，无需再次提交。'],
  branch_published: [2, '分支已发布', '下一步由后台创建草稿 PR。'],
  creating_pr: [2, '正在创建草稿', '正在向 GitHub 创建草稿 PR，请等待结果。'],
  completed: [3, '已交付', '已记录草稿 PR。验收后仍需在 GitHub 完成审阅与合并。'],
  failed: [null, '交付失败', '先核对 GitHub 上的分支和草稿。重试会发起新尝试，不会重开旧请求。'],
  recovery_required: [null, '需要核对', '请先核对远端记录与当前提交。恢复操作不会代替审批。'],
  revoked: [null, '交付已撤销', '请 Owner 在 Web 核对仓库绑定与授权，再发起新的交付。'],
} as const satisfies Record<DeliveryStatus, readonly [number | null, string, string]>

function DeliveryProgress({ step }: { step: number | null }) {
  return <ol className="delivery-progress" aria-label="交付进度">
    {progress.map(({ label, icon: Icon }, index) => {
      const done = step !== null && index < step
      return <li key={label} data-done={done} aria-current={step === index ? 'step' : undefined}>
        {done ? <Check size={15} aria-label="已完成" /> : <Icon size={15} aria-hidden />}
        <span>{label}</span>
      </li>
    })}
  </ol>
}

const statusCopy: Record<GitHubDeliveryIntent['status'], string> = {
  approval_required:
    '准备已完成。等待 Web Team Console 的 lead/owner 显式批准；Desktop 不会代替审批。',
  approved:
    'Web 审批已记录，受限后台处理器会继续发布精确 commit。',
  publishing_branch:
    '正在发布精确 commit；该阶段由后台处理器自动推进。',
  branch_published:
    '精确 commit 已发布，后台处理器将继续创建 Draft PR。',
  creating_pr:
    '正在创建 Draft PR；请等待本地状态刷新。',
  completed:
    'Draft PR 已创建并记录为交付证据；Workflow 会自动推进到 Acceptance。',
  failed:
    '交付已安全停止且不会自动重试。请核对远端记录与本地证据；显式 Retry 会创建新的 attempt，绝不会重开旧请求。',
  recovery_required:
    '自动恢复已停止。只有显式 Resume 才会按当前 intent updatedAt 继续。',
  revoked:
    'GitHub 授权已撤销，Desktop 不会继续远端写入；请由 owner 在 Web 重新绑定。',
}

const statusTone: Record<GitHubDeliveryIntent['status'], string> = {
  approval_required: 'warn',
  approved: 'accent',
  publishing_branch: 'accent',
  branch_published: 'accent',
  creating_pr: 'accent',
  completed: 'good',
  failed: 'bad',
  recovery_required: 'warn',
  revoked: 'bad',
}

export function GitHubDeliveryPanel({
  intent,
  operatorOutcome,
  revocationCheck,
  hasExactPrPackage,
  web = {},
  accepted = false,
  surface = 'pr',
}: {
  intent: GitHubDeliveryIntent | undefined
  operatorOutcome?: GitHubDeliveryOperatorOutcome
  revocationCheck?: GitHubDeliveryRevocationCheck
  hasExactPrPackage: boolean
  web?: ReturnType<typeof useDeliveryReview>
  accepted?: boolean
  surface?: 'pr' | 'acceptance'
}) {
  const isAcceptanceEvidenceMissing = surface === 'acceptance' && !intent
  const exactOperatorOutcome =
    intent &&
    operatorOutcome?.intentId === intent.id &&
    operatorOutcome.intentUpdatedAt === intent.updatedAt
      ? operatorOutcome
      : undefined
  const exactRevocationCheck =
    intent &&
    intent.status === 'completed' &&
    revocationCheck?.stateVersion === 2 &&
    revocationCheck.intentId === intent.id &&
    revocationCheck.intentUpdatedAt === intent.updatedAt &&
    revocationCheck.bindingId === intent.repositoryBindingId &&
    revocationCheck.bindingVersion > intent.repositoryBindingVersion &&
    revocationCheck.outcomeCode === 'binding_inactive' &&
    revocationCheck.redacted === true
      ? revocationCheck
      : undefined

  const [step, title, detail] = intent
    ? deliveryStep[intent.status]
    : isAcceptanceEvidenceMissing
      ? [null, '交付依据缺失', '无法唯一确认与本任务记录的 Draft PR 地址对应的已完成 GitHub 交付，业务验收保持阻断。'] as const
      : hasExactPrPackage
        ? [0, '待提交', '已附加精确且已脱敏的 PR 交付包。点击「准备 GitHub 交付」后才会固定提交与测试证据。'] as const
        : [0, '待整理', '先生成绑定到已审查代码来源、精确且已脱敏的 PR 交付包。'] as const
  const acceptedDelivery = surface === 'acceptance' && accepted && intent?.status === 'completed' && intent.completion
  const blocked = exactOperatorOutcome?.outcomeCode === 'content_scan_blocked' && intent?.status === 'recovery_required'
  return (
    <section className="github-delivery-panel" data-testid="github-delivery-panel" aria-label="GitHub 交付">
      <div className="compact-row">
        <strong>{intent ? intent.repository : 'GitHub 交付'}</strong>
        <span className={`pill ${web.expired ? 'bad' : intent ? statusTone[intent.status] : isAcceptanceEvidenceMissing ? 'bad' : 'soft'}`}>
          {blocked ? '内容检查未通过' : web.title ?? title}
        </span>
      </div>
      {!isAcceptanceEvidenceMissing && <DeliveryProgress step={step} />}
      {intent && <div className="delivery-subject">
        <span>{intent.headBranch} → {intent.baseBranch}</span>
        <code title={intent.expectedCommitSha}>{intent.expectedCommitSha.slice(0, 8)}</code>
        <span>第 {intent.deliveryAttempt} 次交付 · 任务 v{intent.runVersion}</span>
      </div>}
      <p className="delivery-guidance">
        {step === null && <CirclePause size={15} aria-hidden />}
        {blocked ? '发现疑似凭据，不能恢复发布。请从干净的代码重新发起任务并验证。' : web.notice ?? (acceptedDelivery ? '业务验收已通过。合并状态以 GitHub 为准，请核对最新提交、检查结果和审阅意见，再按团队流程合并。' : detail)}
      </p>
      {web.panel}
      {intent ? (
        <>
          {intent.changedPaths.length > 0 && <details className="delivery-disclosure">
            <summary>改动文件 · {intent.changedPaths.length}</summary>
            <ul>{intent.changedPaths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
          </details>}
          <details className="delivery-disclosure" key={intent.id + intent.updatedAt}>
            <summary>技术详情与原始记录</summary>
            <p className="meta github-delivery-status-copy"><code>{intent.status}</code> · <span>{statusCopy[intent.status]}</span></p>
            <dl className="github-delivery-evidence">
              <div>
                <dt>Repository</dt>
                <dd><code>{intent.repository}</code></dd>
              </div>
              <div>
                <dt>Base branch</dt>
                <dd><code>{intent.baseBranch}</code></dd>
              </div>
              <div>
                <dt>Head branch</dt>
                <dd><code>{intent.headBranch}</code></dd>
              </div>
              <div>
                <dt>Expected commit SHA</dt>
                <dd><code>{intent.expectedCommitSha}</code></dd>
              </div>
              <div>
                <dt>Run version</dt>
                <dd><code>runVersion {intent.runVersion}</code></dd>
              </div>
              <div>
                <dt>Delivery series</dt>
                <dd><code>{intent.deliverySeriesKey}</code></dd>
              </div>
              <div>
                <dt>Delivery attempt</dt>
                <dd><code>attempt {intent.deliveryAttempt}</code></dd>
              </div>
              <div>
                <dt>Diff source digest</dt>
                <dd><code>{intent.diffSourceDigest}</code></dd>
              </div>
              <div>
                <dt>Test evidence digest</dt>
                <dd><code>{intent.testEvidenceDigest}</code></dd>
              </div>
              <div>
                <dt>PR package digest</dt>
                <dd><code>{intent.prPackageDigest}</code></dd>
              </div>
              <div>
                <dt>Intent digest</dt>
                <dd><code>{intent.intentDigest}</code></dd>
              </div>
              <div>
                <dt>Intent updatedAt</dt>
                <dd><time dateTime={intent.updatedAt}>{intent.updatedAt}</time></dd>
              </div>
              {exactOperatorOutcome ? (
                <div>
                  <dt>Operator outcome</dt>
                  <dd><code>{exactOperatorOutcome.outcomeCode}</code></dd>
                </div>
              ) : null}
              {exactRevocationCheck ? (
                <div>
                  <dt>Credential revocation proof</dt>
                  <dd>
                    <code>{exactRevocationCheck.outcomeCode}</code>{' '}
                    <time dateTime={exactRevocationCheck.checkedAt}>
                      {exactRevocationCheck.checkedAt}
                    </time>
                  </dd>
                </div>
              ) : null}
            </dl>
            {intent.status === 'completed' && <p className="meta">
              Verify credential revocation 是只读授权阻断证明；它不会执行 Git、push 或创建/修改 PR，也不会向 Renderer 暴露 credential。
            </p>}
          </details>
          {intent.status === 'completed' && intent.completion ? (
            <>
              <a
                className="inline-link-button"
                href={intent.completion.pullRequestUrl}
                target="_blank"
                rel="noreferrer"
              >
                {acceptedDelivery ? '前往 GitHub 查看 PR' : '打开草稿 PR'} #{intent.completion.pullRequestNumber}
              </a>
            </>
          ) : null}
        </>
      ) : <details className="delivery-disclosure">
        <summary>技术详情与原始记录</summary>
        <code>{isAcceptanceEvidenceMissing ? 'evidence_unavailable' : hasExactPrPackage ? 'ready_to_prepare' : 'package_required'}</code>
      </details>}
    </section>
  )
}
