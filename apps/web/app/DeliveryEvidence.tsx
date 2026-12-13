'use client'

import { useState } from 'react'
import { deliveryReceipt, type ExecutionJob, type ExecutionJobEvent } from '@ai-devflow/shared'
import { DevFlowApiError, reviewDeliveryLesson } from './lib/devflow-api'

const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined)
const row = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
const records = (v: unknown) => (Array.isArray(v) ? v.slice(0, 32).map(row) : [])
const label = (v: unknown) => (typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$/.test(v) ? v : '')
const names = (v: unknown) => (Array.isArray(v) ? v.slice(0, 32).map(label).filter(Boolean).join('、') : '')
const layers = { unit: '单元', api: '接口', browser: '浏览器' }

function failureLabel(item: Record<string, unknown>) {
  switch (item.dimension) {
    case 'http_status':
      return 'HTTP 状态码不符'
    case 'response_body':
      return '接口响应内容不符'
    case 'return_value':
      return '返回值不符'
    case 'return_type':
      return '返回类型不符'
    case 'page_contract':
      return '未能读取页面结果'
    case 'rendered_text':
      return '页面文字不符'
    case 'exit_code':
      return '退出码不符'
    case 'stdout':
      return '标准输出不符'
    case 'stderr':
      return '错误输出不符'
    default:
      return item.reason === 'application_exit' ? '程序异常退出' : '结果不符'
  }
}

function ExecutionDetails({ job }: { job: ExecutionJob }) {
  const summary = job.resultSummary
  if (!summary) return null
  const plan = row(summary.executionPlan),
    context = row(summary.context),
    usage = row(summary.usage)
  const proof = row(summary.verification),
    recall = row(summary.recall),
    rejected = row(recall.rejected)
  const exclusions = Object.entries({
    quarantined: '停用',
    stale: '规则或代码变化',
    expired: '过期',
    invalid: '无效',
    duplicate: '重复',
    unmatched: '不相关',
    overBudget: '超预算',
  }).flatMap(([key, title]) => (count(rejected[key]) ? [title + ' ' + count(rejected[key])] : []))
  const coverage = row(proof.coverage),
    lines = row(coverage.lines)
  const repairs = records(proof.repairs ?? summary.repairs)
  const sources = records(recall.sources),
    lessons = records(recall.lessons)
  const gaps = Object.entries(row(lines.uncovered))
    .slice(0, 32)
    .flatMap(([file, value]) => {
      if (!label(file) || !Array.isArray(value)) return []
      const numbers = value.slice(0, 50).map(count).filter(Boolean)
      return numbers.length ? [file + ' · ' + numbers.join('、')] : []
    })
  const tokens = count(usage.promptTokens),
    hits = count(usage.cacheHitTokens)
  if (
    !plan.source &&
    !recall.status &&
    !proof.status &&
    !repairs.length &&
    !coverage.total &&
    tokens === undefined &&
    context.collapsedSpans === undefined
  )
    return null
  return (
    <div className="delivery-detail delivery-evidence">
      {(coverage.total !== undefined || repairs.length > 0 || proof.status === 'failed') && (
        <section>
          <h4>检查与修复</h4>
          {repairs.map((repair, index) => (
            <p key={index}>
              第 {index + 1} 轮修复 ·{' '}
              {records(repair.failed)
                .map((item) => label(item.id) + ' ' + failureLabel(item) + ' ' + names(item.inspect))
                .join('，')}
            </p>
          ))}
          {proof.status === 'failed' && (
            <p>
              未通过 ·{' '}
              {records(proof.cases)
                .filter((c) => c.passed === false)
                .map((c) => label(c.id) + ' ' + failureLabel(c))
                .join('、') || '没有有效变更'}
            </p>
          )}
          {count(coverage.total) !== undefined && (
            <p>
              执行 {count(coverage.executed)} / {count(coverage.total)} 项 · 优先检查 {names(coverage.focused) || '无'}
              {names(coverage.skipped) && ' · 待查 ' + names(coverage.skipped)}
            </p>
          )}
          {count(lines.total) !== undefined && (
            <p>
              代码行覆盖 {count(lines.executed)} / {count(lines.total)} · 仅供定位
            </p>
          )}
          {gaps.length > 0 && (
            <div>
              未覆盖行（每个文件最多 50 行）
              {gaps.map((text) => (
                <p key={text}>
                  <code>{text}</code>
                </p>
              ))}
            </div>
          )}
          {names(coverage.unmapped) && <p>尚未关联用例的文件 · {names(coverage.unmapped)}</p>}
        </section>
      )}
      {Boolean(plan.source || recall.status || tokens !== undefined || context.collapsedSpans !== undefined) && (
        <section>
          <h4>规划与上下文</h4>
          {typeof plan.source === 'string' && (
            <details>
              <summary>
                {plan.source === 'agent' ? 'Agent 规划' : '按验收条件规划'} · {records(plan.steps).length} 项
              </summary>
              <ul>
                {records(plan.steps).map((step, i) => (
                  <li key={i}>
                    <code>{label(step.criterionId)}</code>
                    {names(step.files)}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {typeof recall.status === 'string' && (
            <div>
              <p>
                项目知识 {sources.length} 条 · 交付经验 {lessons.length} 条
                {recall.status === 'unavailable'
                  ? ' · 历史服务不可用'
                  : recall.status === 'disabled'
                    ? ' · 未启用经验召回'
                    : ''}
              </p>
              {sources.length > 0 && <p>{sources.map((source) => label(source.path)).join('、')}</p>}
              {lessons.length > 0 && (
                <details>
                  <summary>查看经验来源</summary>
                  <ul>
                    {lessons.map((lesson, i) => (
                      <li key={i}>
                        <code>{label(lesson.jobId)}</code>
                        {label(lesson.criterionId)} · {names(lesson.files)}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {exclusions.length > 0 && <p>已排除 · {exclusions.join(' · ')}</p>}
            </div>
          )}
          {count(context.collapsedSpans) !== undefined && (
            <p>
              上下文折叠 {count(context.collapsedSpans)} 段 · 恢复 {count(context.restoredPages) ?? 0} 页 · 节省{' '}
              {count(context.bytesSaved) ?? 0} 字节
            </p>
          )}
          {tokens !== undefined && (
            <p>
              输入 {tokens} tokens
              {hits !== undefined && tokens > 0 && hits <= tokens
                ? ' · 缓存命中 ' + Math.round((hits / tokens) * 100) + '%'
                : ''}
            </p>
          )}
        </section>
      )}
    </div>
  )
}

export function DeliveryOutcome({ job }: { job: ExecutionJob }) {
  if (job.executorKind !== 'native') return null
  const digest = job.payload?.deliveryDigest
  if (typeof digest !== 'string') return <p>未执行独立验收。执行结束仅表示本次运行已停止。</p>
  if (job.status !== 'completed')
    return (
      <div className="control-history">
        <p>独立验收尚未通过。{job.failureCode ?? '等待任务完成。'}</p>
        {job.failureCode === 'MODEL_NOT_SENT' && <p>请求未发到模型。请检查 Worker 的网络与凭据配置。</p>}
        {job.failureCode === 'BASELINE_MISMATCH' && <p>基线未能复现 · {label(job.resultSummary?.caseId)}</p>}
        <ExecutionDetails job={job} />
      </div>
    )
  try {
    const proof = deliveryReceipt(job.resultSummary?.verification, digest, job.leaseEpoch)
    const changes = proof.cases.filter((item) => item.kind === 'change').length
    const repairs = row(job.resultSummary?.verification).repairs
    return (
      <div className="control-history">
        <h3>独立验收通过 · {proof.cases.length} 项</h3>
        <p>
          变更 {changes} 项 · 回归 {proof.cases.length - changes} 项
          {Array.isArray(repairs) && ' · 修复 ' + repairs.length + ' 轮'}
        </p>
        <ExecutionDetails job={job} />
        <ul className="delivery-cases">
          {proof.cases.map((item) => (
            <li key={item.id}>
              <code>{item.id}</code>
              <span>{item.layer ? layers[item.layer] : '命令行'}</span>
              <span>{item.kind === 'change' ? '已复现并修复' : '回归通过'}</span>
            </li>
          ))}
        </ul>
        <p>
          交付物 SHA-256 <code style={{ overflowWrap: 'anywhere' }}>{proof.artifactDigest}</code>
        </p>
        <small>交付文件保存在 Worker 私有目录。业务验收仍需人工确认。</small>
      </div>
    )
  } catch {
    return <p role="alert">验收记录与当前计划或执行代次不符，请核对任务。</p>
  }
}

export function LessonReview({
  job,
  events,
  canReview,
  refresh,
}: {
  job: ExecutionJob
  events: ExecutionJobEvent[]
  canReview: boolean
  refresh: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const digest = job.payload?.deliveryDigest
  if (job.status !== 'completed' || typeof digest !== 'string') return null
  try {
    deliveryReceipt(job.resultSummary?.verification, digest, job.leaseEpoch)
  } catch {
    return null
  }
  const last = events.filter((e) => e.eventType === 'lesson_quarantined' || e.eventType === 'lesson_restored').at(-1)
  const expectedRevision = last ? count(last.detail.revision) : 0
  const quarantined = last?.eventType === 'lesson_quarantined'
  async function review() {
    if (busy || expectedRevision === undefined) return
    setBusy(true)
    setError('')
    try {
      await reviewDeliveryLesson({
        orgId: job.orgId,
        projectId: job.projectId,
        jobId: job.id,
        action: quarantined ? 'restore' : 'quarantine',
        expectedRevision,
      })
      refresh()
    } catch (cause) {
      setError(
        cause instanceof DevFlowApiError && cause.status === 409
          ? '经验状态已变化，请刷新后核对。'
          : '无法修改经验状态，请核对权限后重试。',
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="delivery-detail">
      <p>{quarantined ? '已停用，后续任务不会召回这条经验。' : '启用经验召回的任务可在校验后引用本次交付。'}</p>
      {canReview && (
        <button disabled={busy || expectedRevision === undefined} onClick={review} type="button">
          {quarantined ? '恢复这条经验' : '停用这条经验'}
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
