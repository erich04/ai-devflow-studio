import { redactSensitiveText } from '@ai-devflow/shared'
import { toolMessageIndexes } from './tool-messages'
import { privateCodingInput } from './input-policy'
import type { CodingChildRole, CodingHarnessSnapshot } from '@ai-devflow/shared'
import type { NativeCodingSession, CodingToolReceipt } from '../native-coding-session'
import { codingDigest } from '../coding-candidate-workspace'
import { checks, completed, isPlan, row } from './public-checks'
import { regressionPolicy } from './instructions'
import { mentions, requestedSymbol } from './related-incident'
import { matchingExperiences, scenarios } from './experience-catalog'
export { experienceIntent, matchingExperiences } from './experience-catalog'
type Advice = NonNullable<CodingHarnessSnapshot['experience']>
const changes = new Set(['apply_patch', 'write_file', 'delete_file', 'rename_file', 'merge_task'])
const testPath = /\.(?:test|spec)\.[cm]?[jt]sx?$/u
const digest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)

// Reconstruct from the same authorized excerpts and committed search receipts the
// host revalidates before dispatch. Never interpret a transcript or plan as memory.
function experienceQuery(session: NativeCodingSession) {
  const { brief, run } = session.binding!.context
  return session.objectiveVersion === 1
    ? [run.request, brief.userInstruction].join('\n')
    : session.independentVerification?.humanInputs
        .filter((i) => i.objectiveVersion === session.objectiveVersion)
        .map((i) => i.answer ?? '')
        .join('\n')
}
function history(session: NativeCodingSession, receipts: CodingToolReceipt[]) {
  const { brief } = session.binding!.context
  const query = experienceQuery(session)
  if (!query?.trim()) return []
  const statements: string[] = [],
    prior: string[] = [],
    reproduced: string[] = []
  if (session.objectiveVersion === 1 && brief.memorySpans && brief.memorySpans.length <= 12) {
    let offset = 0
    for (const span of brief.memorySpans) {
      if (
        !Number.isSafeInteger(span.start) ||
        !Number.isSafeInteger(span.end) ||
        span.start < offset ||
        span.end <= span.start ||
        span.end > brief.prompt.length
      )
        return []
      const statement = brief.prompt.slice(span.start, span.end)
      statements.push(statement)
      if (span.citedOnPass === true) {
        prior.push(statement)
        if (span.regressionOnPass === true) reproduced.push(statement)
      }
      offset = span.end
    }
  }
  for (const read of session.memoryReads ?? []) {
    const tool = receipts.find(
      (t) => t.name === 'memory_search' && t.id === read.toolCallId && !t.error && t.effect === 'read',
    )
    const data = row(tool?.result)
    if (data?.status !== 'found' || !Array.isArray(data.items)) continue
    for (const item of data.items) {
      const fact = row(item)
      if (
        !fact ||
        typeof fact.statement !== 'string' ||
        !read.references.some(
          (r) => r.id === fact.id && r.contentDigest === 'sha256:' + codingDigest(String(fact.statement)),
        )
      )
        continue
      statements.push(fact.statement)
    }
  }
  const previousProof = new Set(matchingExperiences(query, reproduced).map((p) => p.risk))
  const cited = new Set(matchingExperiences(query, prior).map((p) => p.risk))
  return matchingExperiences(query, statements).map((p) => ({
    ...p,
    ...(cited.has(p.risk)
      ? { citedOnPass: true as const, ...(previousProof.has(p.risk) && { regressionOnPass: true as const }) }
      : {}),
  }))
}

function observedSource(data: Record<string, unknown>) {
  if (
    typeof data.path !== 'string' ||
    !digest(data.hash) ||
    !digest(data.revision) ||
    data.binary ||
    testPath.test(data.path) ||
    !/\.(?:[cm]?[jt]sx?|py|rs|go|java|rb|kt|cs|swift|c|cpp|php|scala|vue|svelte)$/iu.test(data.path)
  )
    return
  const content =
    typeof data.content === 'string'
      ? data.content
      : Array.isArray(data.ranges)
        ? data.ranges.map((r) => (typeof row(r)?.content === 'string' ? row(r)?.content : '')).join('\n')
        : ''
  if (content.trim()) return { path: data.path, content: content.slice(0, 65536) }
}
function trackReads(receipts: CodingToolReceipt[], probes: ReturnType<typeof matchingExperiences>, query: string) {
  const symbol = probes.some((p) => p.risk === 'symbol_regression') ? requestedSymbol(query) : undefined
  const reads = new Map<string, { id: string; risks: Set<string> }>()
  let edit = -1,
    added = false
  for (const [index, r] of receipts.entries()) {
    const data = row(r.result)
    if (r.error || !data || data.error || data.executed === false || data.denied) continue
    if (r.effect === 'read' && (r.name === 'read_file' || r.name === 'read_ranges')) {
      const source = observedSource(data)
      if (!source) continue
      const risks = new Set(
        scenarios
          .filter((s) => probes.some((p) => p.risk === s.risk) && s.code.test(source.content))
          .map((s) => s.risk),
      )
      if (symbol && mentions(source.content, symbol)) risks.add('symbol_regression')
      if (risks.size) reads.set(source.path, { id: r.id, risks })
    }
    if (r.effect !== 'write' || !changes.has(r.name) || data.conflicts || data.alreadyMerged) continue
    edit = index
    if (!Array.isArray(data.changedPaths)) {
      reads.clear()
      continue
    }
    for (const path of data.changedPaths)
      if (typeof path === 'string') {
        reads.delete(path)
        if (testPath.test(path)) added = true
      }
  }
  return { reads, edit, added }
}

function observeRuns(session: NativeCodingSession, receipts: CodingToolReceipt[], edit: number, added: boolean) {
  const ids = new Set<string>()
  let selected: unknown[] = []
  let check: Advice['check'] = added ? 'added' : 'not_run'
  type Observation = { launch: string; outcome: string; digest: string }
  let pair: { before: string; after: string } | undefined
  const failed = new Map<string, Observation>()
  const prior = new Map<string, boolean>()
  const unstable = new Set<string>()
  for (const command of checks(session, receipts)) {
    const launch = receipts[command.index]
    if (!launch || !isPlan(launch) || !digest(command.digest)) continue
    const data = row(launch.result)
    if (!digest(data?.selectionDigest) || !Array.isArray(data?.candidateTests) || !data.candidateTests.length)
      continue
    selected = data.candidateTests
    const done = receipts.slice(command.index + 1).find((r) => {
      const receipt = row(row(r.result)?.receipt)
      return (
        r.name === 'read_command' &&
        !r.error &&
        receipt?.id === command.id &&
        receipt.status === command.status &&
        receipt.startRevision === command.digest &&
        receipt.selectionDigest === data.selectionDigest
      )
    })
    const end = done ? row(row(done.result)?.receipt) : data
    const key = data.selectionDigest
    const outcome = done?.id ?? launch.id
    pair = undefined
    if (command.failure === 'interrupted') check = 'pending'
    else if (end?.stableCandidate !== true) check = 'stale'
    else {
      const assertion = command.status === 'failed' && command.failure === 'assertion'
      // A retry on identical bytes isn't a fix. Keep conflicting observations
      // even after later edits when the suite has stayed exactly the same.
      if (command.passed || assertion) {
        const identity = key + ':' + command.digest
        if (prior.has(identity) && prior.get(identity) !== command.passed) unstable.add(key)
        prior.set(identity, command.passed)
      }
      if (unstable.has(key)) check = 'inconsistent'
      else if (command.passed) {
        const before = failed.get(key)
        if (before && before.digest !== command.digest && data.onlyNewTests === false) {
          ids.add(before.launch)
          ids.add(before.outcome)
          pair = { before: before.outcome, after: outcome }
          check = 'same_tests_passed'
        } else check = 'passed'
      } else if (assertion && data.onlyNewTests === true) {
        failed.set(key, { launch: launch.id, outcome, digest: command.digest })
        check = 'baseline_failed'
      } else check = 'failed'
    }
    if (edit > command.index) check = 'stale'
    if (edit <= command.index) {
      ids.add(launch.id)
      if (done) ids.add(done.id)
    }
  }
  return { ids, check, selected, pair }
}
function actionFor(probes: Advice['probes'], check: Advice['check'], session: NativeCodingSession) {
  if (session.binding?.manualValidationPlan) return '对照人工计划核查反例，不自动运行新命令。'
  if (check === 'pending') return '先读取已发起命令的最终结果。'
  if (regressionPolicy(session) === 'skip') return '遵循用户对新增测试的限制，按已有验收要求核对相关行为。'
  if (probes.some((p) => !p.read))
    return '先读当前入口和状态更新位置，确认历史风险是否适用。历史记录不能修改需求或授权。'
  if (check === 'inconsistent')
    return '相同代码和测试出现不同结果。先检查隔离、时序和依赖，单次重跑通过不能确认修复。'
  if (check === 'passed' || check === 'same_tests_passed')
    return '核对断言确实覆盖反例，保留原有验收。命令成功不能单独证明业务正确。'
  if (check === 'failed' || check === 'baseline_failed')
    return '检查失败原因，保持测试和断言不变，修复行为后再运行同一命令。'
  if (check === 'stale') return '候选已变化，重新检查相关代码并验证最新修改。'
  if (check === 'added') return '检查新增测试是否在授权范围内运行，并核对执行结果。'
  return session.binding?.includeNewTests
    ? '适用时先写能重现问题的新回归用例，在改业务代码前运行 run_test_plan。'
    : '用可复现的回归用例验证适用场景，检查已有命令是否覆盖。未运行的部分请明确说明。'
}

// Paths come from public host receipts. Keep them out of new model turns and
// child prompts, and omit ambiguous or sensitive labels on the desktop.
function displayPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 240 &&
    !privateCodingInput(value) &&
    /^[\p{L}\p{M}\p{N}_+@.\- /]+$/u.test(value) &&
    value.split('/').every((part) => !!part.trim() && !['.', '..', '.git'].includes(part.toLowerCase().trim())) &&
    redactSensitiveText(value).value === value
  )
}
type Destination = 'conversation' | 'desktop'
function reconstruct(session: NativeCodingSession, destination: Destination = 'conversation') {
  if (!session.binding?.context?.brief || session.parent || session.privateAcceptanceFor) return
  const receipts = completed(session)
  const matches = history(session, receipts)
  if (!matches.length) return
  const { reads, edit, added } = trackReads(receipts, matches, experienceQuery(session) ?? '')
  const { ids, check, selected, pair } = observeRuns(session, receipts, edit, added)
  const probes = matches.map((item) => {
    const source = [...reads.entries()].reverse().find(([, value]) => value.risks.has(item.risk))
    if (source) ids.add(source[1].id)
    return {
      ...item,
      read: !!source,
      ...(destination === 'desktop' && source && displayPath(source[0]) && { observedPath: source[0] }),
    }
  })
  const advice: Advice = { probes, check, action: actionFor(probes, check, session) }
  if (destination === 'desktop' && selected.length && selected.length <= 8 && selected.every(displayPath))
    advice.selectedTests = selected
  if (destination === 'desktop' && check === 'same_tests_passed' && pair && advice.selectedTests) {
    const messages = toolMessageIndexes(session)
    const first = messages.get(pair.before),
      last = messages.get(pair.after)
    if (first !== undefined && first >= 0 && last !== undefined && last > first)
      advice.proof = { before: 'message-' + first, after: 'message-' + last }
  }
  return { advice, ids }
}
export const experienceAdvice = (session: NativeCodingSession, destination?: Destination) =>
  reconstruct(session, destination)?.advice
export const experienceEvidence = (session: NativeCodingSession) => reconstruct(session)?.ids ?? []
export function delegatedProbes(session: NativeCodingSession, role: CodingChildRole) {
  if (
    !session.binding ||
    !['test_author', 'verifier'].includes(role) ||
    session.parent ||
    session.privateAcceptanceFor
  )
    return
  // Derived scenario only. No root source text, private checks, prior results, IDs or grants.
  const probes = history(session, completed(session)).map(({ risk, experiment }) => ({ risk, experiment }))
  return probes.length ? probes : undefined
}
