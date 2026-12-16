import { experienceAdvice } from './harness/experience'
import { comparisonRunner } from './harness/regression-scope'
import { testSelection } from './harness/extra-tests'
import { comparisonOffer, visibleComparison } from './native-coding-regression-history'
import { reviewSource } from './coding-review-source'
import { peerReview, reviewOffer } from './native-coding-peer-review'
import { activeDelegation, childFindings, childRole } from './native-coding-delegation'
import { countsAsRepair } from './harness/verification-outcome'
import { developmentState } from './harness/development'
import { currentCodingPlan } from './harness/plan'
import { projectMemoryChecks } from './native-coding-memory-check'
import { codingPolicy } from './harness/policy'
import { buildChangeSetDiffView, markNewRows, redactSensitiveText, type CodingHarnessSnapshot, type CodingHarnessPage, type ModelCostRecord } from '@ai-devflow/shared'
import type { LocalStore } from './local-store'
import type { NativeCodingSession } from './native-coding-session'
import { CodingCandidateWorkspace, isBinaryContent, snapshotCodingTree } from './coding-candidate-workspace'
import { codingActiveMilliseconds } from './coding-activity-clock'
import { pendingCodingPermission } from './harness/permissions'
import type { CodingExecutionProfile } from './coding-command-runner'
import { codingRetentionPolicy } from './native-coding-retention'
import { codingSandboxAvailability } from './coding-os-sandbox'
import { currentApprovedVerification, currentIndependentChecks, nodePreflightOffer } from './native-coding-independent-verification'
import { codingAcceptanceWorkers } from './native-coding-acceptance-worker'

export function markCodingDeliveryConflict(view: CodingHarnessSnapshot): void {
  view.status = 'delivery_conflict'
  view.controlUnavailableReason = '结算前无法确认交付内容仍与验收时一致，工作流尚未推进。原验收记录保留；请核对外部改动或不可访问的工作区，恢复已批准的内容后重新检查运行或重启应用结算，系统不会覆盖外部改动。'
}

export async function currentCodingDeliveryDigest(directory: string, excludedPaths: string[]): Promise<string | null> {
  try { return (await snapshotCodingTree(directory, excludedPaths)).digest }
  catch { return null } // Unavailable live files never erase readable historical evidence.
}

/** Historical records never need a model, API key or the project's current executor. */
export function latestCodingRequest(session: NativeCodingSession): CodingHarnessSnapshot['requestBudget'] {
  const latest = session.attempts.at(-1)
  const value = session.capacityBlock ?? latest?.capacity
  if (!value) return
  const usage = !session.capacityBlock && latest?.status === 'completed' ? latest.usage : undefined
  const reported = usage?.usageCompleteness !== 'partial' && !usage?.missingUsageCount ? usage?.inputTokens : undefined
  const { measurement, windowSource, tokens, windowTokens, outputTokens, safetyTokens, inputBudget, softThreshold,
    bytes, payloadLimit, payloadSource, remainingBytes, remainingCalls, blockedBy } = value
  return { measurement, windowSource, tokens, windowTokens, outputTokens, safetyTokens, inputBudget, softThreshold,
    bytes, payloadLimit, payloadSource, remainingBytes, remainingCalls, blockedBy, pressure: value.tokenPressure,
    ...(measurement === 'generic-estimate-v1' ? { fallbackReason: value.fallbackReason }
      : { breakdown: { content: value.contentTokens, schema: value.schemaTokens, protocol: value.protocolTokens } }),
    reportedTokens: reported !== undefined && Number.isSafeInteger(reported) && reported >= 0 ? reported : null,
    summaries: session.compactions.filter(c => !c.projection).length,
    projectedTools: session.compactions.reduce((n, c) => n + (c.projection?.receipt.compactedToolResults ?? 0), 0),
  }
}

/** Keep previous source in the host. A missing or masked historical blob must not prevent
 * inspection of the current revision or cause all additions to be presented as new.
 */
async function comparedLines(workspace: CodingCandidateWorkspace, path: string, before: string, after: string, priorHash?: string) {
  if (before.split('\n').length + after.split('\n').length > 1498) return
  let previous = ''
  if (priorHash) {
    const blob = await workspace.blob(priorHash).catch(() => undefined)
    if (!blob || blob.length > 64000 || isBinaryContent(blob)) return
    const source = reviewSource(path, blob.toString())
    if (source.masked || source.regexLiterals || source.value.split('\n').length > 750) return
    previous = source.value
  }
  const current = [{ path, before, after }]
  const view = buildChangeSetDiffView(current)
  if (view.additions + view.deletions > 500) return
  const rows = markNewRows(view, { current, previous: [{ path, before, after: previous }] }).files[0]!.rows
  return {
    added: rows.flatMap(r => r.kind === 'add' && r.isNew ? [r.newLine] : []),
    removed: rows.flatMap(r => r.kind === 'del' && r.isNew ? [r.oldLine] : []),
  }
}

export async function codingHarnessSnapshot(session: NativeCodingSession, host: {
  store: Pick<LocalStore, 'getNativeCodingSession' | 'listCodingAgentRuns'>; containerProfile?: Extract<CodingExecutionProfile, { kind: 'container' }>; runtimeUnavailableReason?: string
  costRecords?(projectId: string): Promise<ModelCostRecord[]>
}, page?: CodingHarnessPage): Promise<CodingHarnessSnapshot> {
    const binding = session.binding!
    const displayModel = /^[\w][\w./:-]{0,119}$/u.test(session.model) && !/^(?:sk-|gh[opsu]_)/iu.test(session.model) &&
      !session.model.includes('://') && !redactSensitiveText(session.model).redacted
    const nodeChecks = nodePreflightOffer(binding.independentVerificationVersion, binding.context.project.testCommand)
    const independentPlan = currentIndependentChecks(session)
    const approved = currentApprovedVerification(session)
    const preflight = independentPlan && session.independentVerification?.drafts?.some(
      draft => draft.preflightStatus === 'valid' && draft.plan?.digest === independentPlan.digest)
    const baseline = preflight && independentPlan ? {
      failed: independentPlan.checks.filter(check => check.baselineExpectation === 'fail').length,
      passed: independentPlan.checks.filter(check => check.baselineExpectation === 'pass').length,
    } : undefined
    const objectiveRevisions = new Set(session.revisions.filter(item => item.objectiveVersion === session.objectiveVersion).map(item => item.digest))
    const objectiveEvidence = session.deliveryEvidence.filter(item => objectiveRevisions.has(item.revisionDigest))
    const repairLimit = session.mode === 'fast' ? 1 : 2
    const childSessions = await Promise.all(session.children.map(async child => { const found = await host.store.getNativeCodingSession(child.sessionId); if (!found) throw new Error('Missing delegated session'); return found }))
    const review=peerReview(session,childSessions)
    const testComparison = visibleComparison(session)
    const compare = review?.verdict === 'pending' ? undefined : comparisonOffer(session)
    const offer = testComparison?.status === 'running' ? undefined : reviewOffer(session)
    const acceptanceWorkers = await codingAcceptanceWorkers(host.store, session)
    const attempts = [...session.attempts, ...childSessions.flatMap(child => child.attempts), ...acceptanceWorkers.flatMap(worker => worker.attempts)].filter(attempt => attempt.status !== 'not_sent')
    const sum = (field: 'inputTokens' | 'outputTokens') => attempts.every(attempt => typeof attempt.usage?.[field] === 'number') ? attempts.reduce((total, attempt) => total + attempt.usage![field]!, 0) : null
    const ledger = await host.costRecords?.(session.localProjectId).catch(() => undefined)
    const costs = attempts.map(attempt => ledger?.find(row => row.sourceKind === 'model_call' && row.sourceId === attempt.id)?.costUsd ?? null)
    const historyOffset = Math.min(page?.historyOffset ?? Math.max(0, session.transcript.length - 40), Math.max(0, session.transcript.length - 1))
    const messageText = (message: NativeCodingSession['transcript'][number]) => {
      if (message.role === 'tool') {
        const read = session.memoryReads?.find(item => item.toolCallId === message.tool_call_id)
        if (read) return '已读取项目记忆 · ' + read.references.length + ' 条'
      }
      return redactSensitiveText(message.role === 'assistant' ? [message.content ?? '', ...(message.tool_calls ?? []).map(call => `${call.function.name} ${call.function.arguments}`)].filter(Boolean).join('\n') : message.content).value
    }
    const plan = currentCodingPlan(session)
    const memoryChecks = projectMemoryChecks(session)
    const requestBudget = latestCodingRequest(session)
    const permission = pendingCodingPermission(session)
    const advice = !session.parent && !session.privateAcceptanceFor && ['running', 'ready', 'waiting_input', 'paused'].includes(session.status)
      ? developmentState(session, session.limits.maxSteps - (session.rootStepAttempts?.length ?? session.steps),'desktop') : undefined
    const experience = advice ? advice.experience : experienceAdvice(session,'desktop')
    const result: CodingHarnessSnapshot = { protocolVersion: 2, ...(experience && { experience }), ...(requestBudget && { requestBudget }), ...(session.mode ? { policy: codingPolicy(session) } : {}), sessionId: session.id, codingRunId: session.codingRunId, status: session.status, version: session.version,
      ...(review && { peerReview: review }),
      ...(offer && { reviewOffer: offer }),
      ...(testComparison && { testComparison }),
      ...(compare && { comparisonOffer: compare }),
      objectiveVersion: session.objectiveVersion, ...(session.pauseReason ? { pauseReason: session.pauseReason } : {}), steps: session.rootStepAttempts?.length ?? session.steps, activeMilliseconds: session.parent ? session.activeMilliseconds : codingActiveMilliseconds(session.activity),
      ...(session.parent ? { parent: { codingRunId: session.parent.codingRunId, mode: session.parent.mode, role: childRole(session.parent) } } : {}),
      messages: session.transcript.slice(historyOffset, historyOffset + 40).map((message, index) => ({ id: `message-${historyOffset + index}`, role: message.role, text: messageText(message).slice(0, 16000), truncated: messageText(message).length > 16000 })),
      historyPage: { offset: historyOffset, total: session.transcript.length, previous: historyOffset > 0 ? Math.max(0, historyOffset - 40) : null, next: historyOffset + 40 < session.transcript.length ? historyOffset + 40 : null },
      limits: { maxSteps: session.limits.maxSteps, maxActiveMilliseconds: session.limits.maxActiveMilliseconds },
      ...(plan ? { plan } : {}),
      ...(advice && { development: {
        next: advice.next, reads: advice.reads, changedFiles: advice.changedFiles, risks: advice.counterexamples?.length ?? 0,
        ...(advice.syntax && { syntax: {
          path: redactSensitiveText(advice.syntax.path).value, line: advice.syntax.line, column: advice.syntax.column,
          code: advice.syntax.code, repeats: advice.syntax.repeats,
          ...(advice.syntax.pendingFiles && { pendingFiles: advice.syntax.pendingFiles }),
        } }),
      } }),
      ...(memoryChecks && { memoryChecks }),
      acceptance: session.acceptance.map(({ id, text, sourceRef, resolution }) => ({ id, text, sourceRef, resolution })),
      ...(binding.manualValidationPlan ? { manualValidationPlan: binding.manualValidationPlan } : {}),
      ...(binding.permissionPolicy ? { permissionPolicy: { mode: binding.permissionPolicy.mode, rules: binding.permissionPolicy.rules, humanPrompts: [session, ...childSessions].reduce((sum, s) => sum + s.permissions.filter(p => p.source !== 'rule').length, 0), automaticDecisions: [session, ...childSessions].reduce((sum, s) => sum + s.permissions.filter(p => p.source === 'rule').length, 0) } } : {}),
      ...(binding.independentVerificationRequired && !binding.manualValidationPlan && !session.parent ? { independentVerification: {
        ...(baseline && {baseline}),
        ...(!approved && nodeChecks.container && host.containerProfile?.network === 'none' && {offlineNodeChecks:true as const}),
        ...(!approved && nodeChecks.sandbox && {sandboxNodeChecks:true as const}),
        status: independentPlan || approved ? 'frozen' as const : 'preparing' as const, criteriaCount: approved?.tests.expectedTests ?? independentPlan?.criteria.length ?? session.acceptance.length,
        repairLimit, repairRounds: Math.min(repairLimit, objectiveEvidence.filter(countsAsRepair).length),
        ...(objectiveEvidence.at(-1)?.result?.independentVerification ? { lastResult: objectiveEvidence.at(-1)!.result!.independentVerification!.status } : {}),
      } } : {}),
      ...(session.question ? { question: { id: session.question.id, text: session.question.text, options: session.question.options } } : {}),
      ...(permission ? { permission: { id: permission.id, kind: permission.kind, title: '需要额外执行授权', details: permission.details } } : {}),
      execution: { testCommand: binding.context.project.testCommand,
        ...(displayModel ? { model: session.model } : {}),
        ...(binding.input?.hasBaseAcceptance ? { requiredChecks: 'offline_container' as const } :
          binding.approvedVerification ? { requiredChecks: 'approved_tests' as const } : {}),
        ...(binding.executionGranted && binding.authorizationExpiresAt ? { authorizationExpiresAt: binding.authorizationExpiresAt } : {}),
        ...(!session.parent && !session.privateAcceptanceFor && testSelection(binding.context.project.testCommand) ? { canIncludeNewTests:true } : {}),
        ...(!session.parent && !session.privateAcceptanceFor && comparisonRunner(binding.context.project.testCommand) ? { canVerifyRegression:true } : {}),
        ...(binding.verifyRegression ? {verifyRegression:true as const} : {}),
        ...(binding.includeNewTests ? {includeNewTests:true as const} : {}), dependencyCommand: binding.dependencyPlan?.command ?? '', baseline: binding.context.workspace.baseCommitSha ?? 'unknown', ...(binding.input ? { inputDigest: binding.input.digest, dirtyPaths: binding.input.dirtyPaths } : {}), ...(session.taskBudget ? { maxTokens: session.taskBudget.maxTokens, maxCostUsd: session.taskBudget.maxCostUsd } : {}), profiles: [
        { kind: 'os_sandbox', ...await codingSandboxAvailability() },
        { kind: 'trusted_local', available: true, reason: '在独立候选/验证目录中以当前用户权限执行，非操作系统沙箱。' },
        { kind: 'container', ...(host.containerProfile && { network: host.containerProfile.network }), available: Boolean(host.containerProfile), reason: host.containerProfile ? '使用已配置且固定镜像摘要的容器，启动前检查镜像。' : '尚未配置受管容器镜像。' },
      ] },
      evidence: session.deliveryEvidence.map(item => ({ id: item.id, status: item.status, summary: item.error ?? item.status })),
      cost: { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), costUsd: costs.every(cost => cost !== null) ? costs.reduce<number>((sum, cost) => sum + cost!, 0) : null,
        knownCostUsd: costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0), unknownCostCount: costs.filter(cost => cost === null).length,
        unknownAttempts: attempts.filter(attempt => !attempt.usage || attempt.status === 'unknown' || attempt.status === 'started').length,
        pendingSettlements: attempts.filter(attempt => attempt.usage?.settlementStatus === 'pending').length }, children: childSessions.map(child => {
        const entry = session.children.find((item) => item.codingRunId === child.codingRunId)!
        const own = child.attempts.filter((attempt) => attempt.status !== 'not_sent')
        const tokens = (field: 'inputTokens' | 'outputTokens') =>
          own.every((a) => typeof a.usage?.[field] === 'number')
            ? own.reduce((total, a) => total + a.usage![field]!, 0)
            : null
        const charges = own.map(
          (a) => ledger?.find((row) => row.sourceKind === 'model_call' && row.sourceId === a.id)?.costUsd ?? null,
        )
        const findings = childFindings(child)
        return {
          id: child.codingRunId,
          title: redactSensitiveText(entry.title).value,
          status: child.status,
          state: entry.state,
          ...(entry.reviewRevision && { reviewRevision: entry.reviewRevision }),
          ...(entry.reviewDecisions?.length && { reviewDecision: entry.reviewDecisions.at(-1)! }),
          ...(entry.stale && { stale: true }),
          ...(entry.mergedChangeSetId && { mergedChangeSetId: entry.mergedChangeSetId }),
          ...(child.parent && { role: childRole(child.parent), sourceDigest: child.parent.baseDigest }),
          attempts: own.length,
          inputTokens: tokens('inputTokens'),
          outputTokens: tokens('outputTokens'),
          costUsd: charges.every((c) => c !== null) ? charges.reduce<number>((t, c) => t + c!, 0) : null,
          ...(child.taskBudget && { maxTokens: child.taskBudget.maxTokens, maxCostUsd: child.taskBudget.maxCostUsd }),
          ...(findings && {
            findings: {
              summary: redactSensitiveText(findings.summary).value,
              sources: findings.sources.map((p) => redactSensitiveText(p).value),
            },
          }),
        }
      }) }
    const setDetail = (text: string) => { const detail = page!.detail!; const offset = Math.min(detail.offset, text.length); result.detail = { ...detail, offset, text: text.slice(offset, offset + 16000), total: text.length, previous: offset > 0 ? Math.max(0, offset - 16000) : null, next: offset + 16000 < text.length ? offset + 16000 : null } }
    if (page?.detail?.kind === 'message') { const message = session.transcript[Number(page.detail.id.slice(8))]; if (!message) throw new Error('Message not found'); setDetail(messageText(message)) }
    const revisions = session.revisions.filter(revision => revision.objectiveVersion === session.objectiveVersion)
    const revision = revisions.at(-1)
    const previous = revisions.at(-2)
    const previousTargets = new Map(previous?.target.files.map(file => [file.path, file]))
    if (revision) {
      const workspace = await CodingCandidateWorkspace.open(binding.workspaceRoot)
      const renames = revision.renames ?? [], operations = revision.operations.filter(operation => !renames.some(rename => rename.sourcePath === operation.path && operation.kind === 'delete'))
      const offset = Math.min(page?.revisionOffset ?? 0, Math.max(0, operations.length - 1))
      result.revisionPage = { offset, total: operations.length, previous: offset ? Math.max(0, offset - 30) : null, next: offset + 30 < operations.length ? offset + 30 : null }
      result.revision = { id: revision.id, digest: revision.digest, summary: revision.summary, ...(revision.regression ? {regression:revision.regression} : {}), files: await Promise.all(operations.slice(offset, offset + 30).map(async operation => {
        const rename = renames.find(rename => rename.path === operation.path), beforeHash = rename?.hash ?? operation.before?.hash
        const before = beforeHash ? await workspace.blob(beforeHash) : Buffer.alloc(0), after = operation.after ? await workspace.blob(operation.after.hash) : Buffer.alloc(0)
        const binary = isBinaryContent(before) || isBinaryContent(after)
        const left=binary?undefined:reviewSource(rename?.sourcePath??operation.path,before.toString())
        const right=binary?undefined:reviewSource(operation.path,after.toString())
        const notation=left?.regexLiterals||right?.regexLiterals?'正则表达式以 ⟦RegExp 模式 · flags=标志⟧ 显示，仅供审查。\n':''
        const rawView = binary ? `二进制：${before.length} → ${after.length} 字节` : (`${notation}--- ${operation.path}\n${left!.value.split('\n').map(line => `-${line}`).join('\n')}\n+++ ${operation.path}\n${right!.value.split('\n').map(line => `+${line}`).join('\n')}`)
        const text = binary ? rawView : redactSensitiveText(rawView).value
        // A redaction can remove whole lines. Never point feedback at a guessed source address.
        const numbered = left && right && !left.masked && !right.masked && !notation &&
          rawView === text && text.length <= 64000 && !/[\r\n]/u.test(operation.path)
        const oldTarget = previousTargets.get(operation.path)
        const changed = oldTarget?.hash !== operation.after?.hash || oldTarget?.mode !== operation.after?.mode
        const newLines = numbered && previous && changed && !rename && previous.base.digest === revision.base.digest
          ? await comparedLines(workspace, operation.path, left!.value, right!.value, oldTarget?.hash) : undefined
        if (page?.detail?.kind === 'diff' && page.detail.id === operation.path) { if (page.detail.revisionDigest !== revision.digest) throw new Error('Revision changed'); setDetail(text) }
        return { path: operation.path, kind: rename ? 'rename' : operation.kind, ...(rename ? { sourcePath: rename.sourcePath } : {}), beforeHash: beforeHash ?? null, afterHash: operation.after?.hash ?? null, binary,
          ...(numbered ? { numbered: true as const } : {}),
          ...(previous ? { changedSinceLastReview: changed } : {}),
          ...(newLines ? { newLines } : {}),
          diff: text.slice(0, 64000), truncated: text.length > 64000 }
      })) }
    }
    if (page?.detail && !result.detail) throw new Error('Content not in selected revision page')
    const codingRun = (await host.store.listCodingAgentRuns()).find(run => run.id === (session.parent?.codingRunId ?? session.codingRunId))
    const pendingSettlement = Boolean(codingRun && !['completed', 'cancelled', 'failed', 'timed_out'].includes(codingRun.status))
    const accepted = session.deliveryEvidence.at(-1)
    if (!session.parent && session.status === 'completed' && revision && accepted) {
      const currentDigest = await currentCodingDeliveryDigest(binding.context.workspace.worktreePath, revision.base.excludedPaths)
      if (currentDigest !== accepted.targetDigest) {
        result.evidence.push({ id: `${accepted.id}-historical`, status: currentDigest === null ? 'historical_content_unavailable' : 'historical_content_changed', summary: '当前交付内容已变化或无法读取；原验收仅作为历史证据，不能据此推进当前工作流。' })
        if (pendingSettlement) markCodingDeliveryConflict(result)
      }
    }
    if (session.parent && !activeDelegation(await host.store.getNativeCodingSession(session.parent.sessionId),session))
      result.controlUnavailableReason = '委派已结束，这里仅保留历史记录。'
    if (pendingSettlement && host.runtimeUnavailableReason) {
      result.controlUnavailableReason = [result.controlUnavailableReason, host.runtimeUnavailableReason].filter(Boolean).join('\n')
      if (result.status !== 'delivery_conflict') result.status = 'paused'
    }
    const uncertain = [...[...session.attempts, ...acceptanceWorkers.flatMap(worker => worker.attempts)].filter(item => ['started', 'unknown'].includes(item.status)).map(item => ({ id: item.id, kind: '模型请求', status: item.status })), ...session.toolReceipts.filter(item => item.status !== 'completed').map(item => ({ id: item.id, kind: item.name, status: item.status }))]
    result.diagnostics = { checkpoint: session.version, objectiveVersion: session.objectiveVersion, writerActive: Boolean(session.writer), uncertainOperations: uncertain.slice(0, 50), uncertainTotal: uncertain.length, profile: binding.profile.kind }
    // Every automatic re-send stays in the attempts; the panel shows the latest ones.
    const retried = [session, ...acceptanceWorkers].flatMap(owner => owner.attempts.flatMap(attempt => attempt.retry ? [{ owner, attempt, retry: attempt.retry }] : []))
    if (retried.length) result.modelRetries = { total: retried.length, recent: retried.slice(-10).map(({ owner, attempt, retry }) => ({ attemptId: attempt.id, step: attempt.step, number: retry.number, limit: retry.limit, reason: retry.reason, delayMs: retry.delayMs,
      ...(retry.retryAfterMs !== undefined ? { retryAfterMs: retry.retryAfterMs } : {}), pending: attempt === owner.attempts.at(-1) && ['ready', 'running'].includes(owner.status) })) }
    result.storage = codingRetentionPolicy(session, [...childSessions, ...acceptanceWorkers], ledger)
    return result
}
