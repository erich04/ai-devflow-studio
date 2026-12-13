import {
  isValidTraceId,
  parseModelCapability,
  gatewayOutcomes,
  type GatewayOutcome,
  executionOperations,
  maxTraceOperations,
  type ExecutionJob,
  type ExecutionOperation,
} from '@ai-devflow/shared'

const labels: Record<ExecutionOperation, string> = {
  container_acquire: '获取容器',
  container_release: '释放容器',
  run_command: '执行命令',
  model_request: '模型请求',
  acceptance: '业务验收',
  prepare_delivery: '准备交付',
  recall: '检索记忆',
  read_file: '读取文件',
  write_file: '写入文件',
  list_files: '浏览文件',
  read_history: '读取历史',
  set_plan: '更新计划',
  verify_container: '容器验证',
  model_route: '模型路由',
  model_backoff: '请求退避',
}

const outcomes: Record<GatewayOutcome, string> = {
  ok: '正常',
  unavailable: '不可用',
  timeout: '超时',
  throttled: '限流',
  invalid_response: '响应无效',
  ignored: '不计入健康状态',
}

export function ExecutionTrace({ job }: { job: ExecutionJob }) {
  const { traceId, leaseEpoch, resultSummary: summary } = job
  if (!isValidTraceId(traceId)) return null
  const matches = summary?.traceId === traceId
  const omitted = matches ? summary.omittedOperations : 0
  const routes =
    matches && Array.isArray(summary.gatewayRoutes)
      ? summary.gatewayRoutes.slice(-32).flatMap((raw, i) => {
          if (
            !raw ||
            typeof raw !== 'object' ||
            Array.isArray(raw) ||
            raw.leaseEpoch !== leaseEpoch ||
            raw.traceId !== traceId ||
            typeof raw.probe !== 'boolean' ||
            (raw.choice !== 'primary' && raw.choice !== 'fallback')
          )
            return []
          const outcome = gatewayOutcomes.find((s) => s === raw.outcome)
          if (!outcome) return []
          try {
            const { model } = parseModelCapability({ providerId: raw.providerId, model: raw.model })
            return [
              <li key={i}>
                <span>
                  {raw.choice === 'primary' ? '主模型' : '备用模型'}
                  {raw.probe && ' · 恢复探测'}
                </span>
                <code>{model}</code>
                <span>{outcomes[outcome]}</span>
              </li>,
            ]
          } catch {
            return []
          }
        })
      : []
  const seen = new Set<string>()
  const spans =
    matches && Array.isArray(summary.operations)
      ? summary.operations.slice(0, maxTraceOperations).flatMap((op) => {
          if (
            !op ||
            typeof op !== 'object' ||
            Array.isArray(op) ||
            op.traceId !== traceId ||
            op.leaseEpoch !== leaseEpoch ||
            typeof op.spanId !== 'string' ||
            seen.has(op.spanId) ||
            !/^\d+\.[1-9]\d{0,9}$/.test(op.spanId) ||
            !op.spanId.startsWith(leaseEpoch + '.') ||
            typeof op.durationMs !== 'number' ||
            !Number.isSafeInteger(op.durationMs) ||
            op.durationMs < 0 ||
            (op.status !== 'ok' && op.status !== 'error') ||
            typeof op.startedAt !== 'string' ||
            op.startedAt.length > 32 ||
            !Number.isFinite(Date.parse(op.startedAt))
          )
            return []
          const name = executionOperations.find((name) => name === op.operation)
          if (!name) return []
          seen.add(op.spanId)
          return [
            <li key={op.spanId}>
              <time dateTime={new Date(op.startedAt).toISOString()}>{new Date(op.startedAt).toLocaleTimeString()}</time>
              <strong>{labels[name]}</strong>
              <span>
                {op.durationMs} ms · {op.status === 'ok' ? '完成' : '失败'}
              </span>
            </li>,
          ]
        })
      : []
  return (
    <details>
      <summary>执行追踪 · 第 {leaseEpoch} 次租约</summary>
      <p>
        Trace ID <code style={{ overflowWrap: 'anywhere' }}>{traceId}</code>
      </p>
      {!!routes.length && (
        <>
          <h4>模型路由记录</h4>
          {typeof summary?.omittedRoutes === 'number' && summary.omittedRoutes > 0 && <p>仅显示最近 32 次路由。</p>}
          <ol>{routes}</ol>
        </>
      )}
      {spans.length > 0 && (
        <>
          <p>按完成顺序显示。部分操作同时进行，耗时不能直接相加。</p>
          {typeof omitted === 'number' && Number.isSafeInteger(omitted) && omitted > 0 && (
            <p>已省略 {omitted} 条中间记录。</p>
          )}
          <ol>{spans}</ol>
        </>
      )}
    </details>
  )
}
