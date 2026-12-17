import { useEffect, useState } from 'react'
import type { CodingHarnessSnapshot } from '@ai-devflow/shared'

function Deadline({ expiresAt }: { expiresAt: string }) {
  const end = Date.parse(expiresAt)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!Number.isFinite(end) || end <= now) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(end - now, end - now > 300000 ? end - now - 300000 : 15000, 60000))
    return () => clearTimeout(timer)
  }, [end, now])
  if (!Number.isFinite(end)) return null
  const minutes = Math.ceil((end - now) / 60000)
  const time = new Date(end).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  return <span className={minutes <= 5 ? 'native-expiring' : undefined}>
    {minutes <= 0 ? '执行授权已到期，请核对任务状态' : minutes <= 5 ? `执行授权还剩 ${minutes} 分钟 · ${time} 到期` : `执行授权至 ${time}`}
  </span>
}

export function NativeExecutionFacts({ snapshot, finished }: { snapshot: CodingHarnessSnapshot; finished: boolean }) {
  const { execution, cost } = snapshot
  return <div className="native-facts">
    <span>目标 v{snapshot.objectiveVersion}</span>
    {execution?.model && <span>模型 · {execution.model}</span>}
    <span>{cost.costUsd === null ? '费用待核定' : '已用 $' + cost.costUsd.toFixed(4)}{execution?.maxCostUsd != null && ' · 上限 $' + execution.maxCostUsd}</span>
    {snapshot.status === 'waiting_permission' && !snapshot.permission && execution?.maxTokens !== undefined &&
      <span>任务上限 {execution.maxTokens.toLocaleString('en-US')} tokens</span>}
    {!!cost.pendingSettlements && <span>{cost.pendingSettlements} 笔待结算</span>}
    {!finished && execution?.authorizationExpiresAt && <Deadline expiresAt={execution.authorizationExpiresAt} />}
  </div>
}

export function NativeOperation({ permission, child }: {
  permission: NonNullable<CodingHarnessSnapshot['permission']>; child: boolean
}) {
  const risk = {
    command: '项目脚本可能写入文件或启动其他进程。请核对命令、参数、执行目录和权限范围。',
    dependencies: '安装依赖可能访问网络并执行安装脚本。请核对来源和安装范围。',
    mcp: '外部工具可能读取数据或改变外部状态。请核对调用目标和参数。',
    network: '此操作可能向外部服务发送数据。请核对目标和内容。',
    test_inputs: '这次操作会改变用于验证的测试输入。请先确认原有断言仍然有效。',
  }
  return <>
    <h4>{permission.title}</h4>
    <pre aria-label="待授权操作原文">{permission.details}</pre>
    <p>{permission.kind ? risk[permission.kind] : '操作可能更改文件或访问外部服务。请先核对操作原文。'}</p>
    <p className="meta">单次允许仅限本次请求。{child ? '本子任务' : '本任务'}内允许可复用到相同操作。</p>
  </>
}
