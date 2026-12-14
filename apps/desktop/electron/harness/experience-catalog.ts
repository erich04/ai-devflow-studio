import type { CodingHarnessSnapshot } from '@ai-devflow/shared'

import { relatedIncident, symbolIntent } from './related-incident'

type Probe = NonNullable<CodingHarnessSnapshot['experience']>['probes'][number]
type Scenario = {
  risk: Probe['risk']
  task: RegExp
  incident: RegExp
  mitigation: RegExp
  code: RegExp
  intent: string
  experiment: string
}

// These are possible counterexamples. The current objective and current code always
// decide applicability. Only fixed catalog text is re-emitted after compression.
export const scenarios: readonly Scenario[] = [
  {
    risk: 'out_of_order',
    task: /搜索|输入联想|异步请求|自动补全|异步加载|\b(?:search|typeahead|autocomplete|suggestions?|async load|live filter)\b/iu,
    incident:
      /异步(?:请求|响应)(?:返回时|错误地|意外)?覆盖(?:了)?(?:更新的|最新的?|新)(?:结果|内容|数据)|(?:晚到|晚返回|过期|旧(?:请求|响应|结果)|乱序).{0,55}(?:覆盖|污染|回写|显示|替换)|(?:out.of.order|older|late|stale).{0,65}(?:overwr|replac|clobber|reappear|wins|regression)/iu,
    mitigation:
      /请求序号|忽略(?:旧|过期)|只接收最新|取消旧请求|(?:ignore|discard|drop).{0,40}(?:stale|late|out.of.order)|generation (?:guard|counter)|request sequence/iu,
    code: /\b(?:async|await|Promise|fetch|subscribe|race|abort|then|onload|launch|Future|go|goroutine)\b/iu,
    intent: '异步搜索 旧请求覆盖新结果 乱序 故障与已验证修复 search stale response regression',
    experiment:
      '分别触发两次加载，先完成第二次。再让第一次成功或失败，检查新结果、错误和加载状态。使用可控的完成顺序。',
  },
  {
    risk: 'duplicate_effect',
    task: /提交(?!\s*(?:候选|改动|修订|修改|代码|补丁|拉取请求|PR\b))|下单|创建订单|幂等|扣款|支付|重放|回调|\b(?:checkout|submission\w*|submit(?!\s+(?:(?:the|a)\s+)?(?:candidate|changes?|code|patch|pull request|PR)\b)\w*|payment|billing|webhook|redelivery|idempoten\w*)\b/iu,
    incident:
      /重复(?:写入|提交|下单|创建|扣款|消费|执行)|(?:duplicat\w*|double).{0,32}(?:order|write|submit|charge|process|effect)|(?:charged|executed|applied) twice/iu,
    mitigation: /幂等键|唯一约束|去重成功|idempotency (?:key|token)|unique constraint|deduplicat\w* retr/iu,
    code: /submit|commit|order|insert|write|transaction|create|payment|checkout|dedup|idempoten|publish|enqueue/iu,
    intent: '重复提交 并发重放 幂等故障与修复 duplicate effect retry incident',
    experiment:
      '同一业务操作并发提交两次，模拟首次成功后回复丢失，再用同一标识重试。核对实际副作用次数，并验证不同操作仍能完成。',
  },
  {
    risk: 'scope_mixup',
    task: /租户|切换项目|切换账号|缓存键|跨项目|\b(?:tenant|workspace switch|switch accounts?|cache key|multi.tenant)\b/iu,
    incident:
      /(?:租户|切换|项目).{0,35}(?:串用|串读|泄漏|上个|上一个|另一|越权)|cross.tenant|previous (?:tenant|workspace|account)|(?:mixed|wrong).{0,15}scope/iu,
    mitigation:
      /按(?:项目|租户|用户)隔离|隔离缓存键|(?:partition|scope).{0,28}(?:cache|tenant|key)|tenant.scoped/iu,
    code: /cache|tenant|projectId|scope|actor|account|namespace|session|workspace/iu,
    intent: '切换项目或租户 缓存隔离历史故障与修复 cross tenant cache incident',
    experiment: '用两个隔离的测试身份和相同业务键先后读写，切换后核对可见数据及旧的异步回调。',
  },
  {
    risk: 'revoked',
    task: /撤权|权限|授权|成员移除|禁用用户|令牌|凭据|\b(?:access|grant|authorization|permissions?|revok\w*|membership)\b/iu,
    incident:
      /(?:撤销|移除|失效|过期).{0,35}(?:仍|继续|允许|越权)|(?:revok\w*|expired|removed).{0,45}(?:still|continue|allowed|wrote|accepted)/iu,
    mitigation:
      /写入前重验|提交前复核|权限版本校验|(?:recheck|revalidate).{0,40}(?:grant|access|permission|authorization)/iu,
    code: /authoriz|permission|membership|grant|credential|role|token|scope|authority/iu,
    intent: '撤销授权后在途写入 历史故障与修复 revoked permissions pending write',
    experiment: '使用测试身份先授权再暂停写入，在恢复前撤权。验证没有写入，并对照权限仍有效的正常路径。',
  },
  {
    risk: 'retry_limit',
    task: /重试|退避|超时|限流|\b(?:retries|retry|deadline|backoff|timeout|rate limit)\b/iu,
    incident:
      /无限重试|重试风暴|超过重试|重复重试|耗尽后仍|(?:endless|infinite|excessive|unbounded).{0,24}retr|retry storm/iu,
    mitigation: /退避上限|限制重试|重试预算|(?:capped|bounded) backoff|retry (?:limit|budget)/iu,
    code: /retry|deadline|timeout|backoff|delay|attempt|wait|sleep|timer/iu,
    intent: '超时重试 预算耗尽 历史故障与修复 retry storm budget incident',
    experiment: '用受控时钟模拟持续失败及最后一次成功。核对尝试次数、总时长、取消后是否停止。',
  },
  {
    risk: 'disposal',
    task: /订阅|监听|断开|断连|销毁|定时器|卸载|重连|流式|\b(?:subscribe|events?|stream|unmount|timer|listener|reconnect)\b/iu,
    incident:
      /重复监听|重复订阅|监听器泄漏|未清理|卸载后仍|(?:leak\w*|duplicate).{0,32}(?:listener|subscription|timer)|after unmount/iu,
    mitigation: /取消订阅|解绑监听|清理定时器|removeEventListener|dispose on|unsubscribe on/iu,
    code: /listener|handler|timer|interval|setTimeout|subscribe|dispose|onclose|useEffect|stream/iu,
    intent: '重复订阅 退出后未清理 历史故障与修复 listener leak on reconnect',
    experiment: '多次启动、停止、重连，统计回调和活动资源。停止后主动触发事件，观察是否仍产生副作用。',
  },
]

export const experienceIntent = (request: string) =>
  scenarios.find((s) => s.task.test(request.slice(0, 8000)))?.intent ?? symbolIntent(request)
export function matchingExperiences(request: string, statements: readonly string[]) {
  const selected: Omit<Probe, 'read'>[] = []
  for (const scenario of scenarios) {
    if (!scenario.task.test(request.slice(0, 8000))) continue
    let incident = false,
      mitigation = false
    for (const text of statements.slice(0, 32)) {
      const value = text.slice(0, 8000)
      incident ||= scenario.incident.test(value)
      mitigation ||= scenario.mitigation.test(value)
    }
    if (incident || mitigation)
      selected.push({ risk: scenario.risk, incident, mitigation, experiment: scenario.experiment })
    if (selected.length === 2) break
  }
  if (!selected.length) {
    const incident = relatedIncident(request, statements)
    if (incident) selected.push(incident)
  }
  return selected
}
