/**
 * Optional live arm of project-memory-lab.mjs. The repository reveals a policy
 * name only after the initial brief. Freeze that brief, alternate arm order,
 * and compare delivered bytes, including explicit abstentions. No real projects.
 */
import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createOpenAiCompatibleAgentProvider, governAgentProvider, inspectHighConfidenceOutboundSecrets,
  PROJECT_MEMORY_MISSIONS, selectMemoryWithinBudget, type AgentProvider,
} from '../packages/shared/src/index.ts'
import { codingDigest } from '../apps/desktop/electron/coding-candidate-workspace.ts'
import { registerProjectMemoryRecall } from '../apps/desktop/electron/coding-context.ts'
import { createHindsightClient } from '../apps/desktop/electron/hindsight-client.ts'
import { createMemoryModelRelay, type MemoryRelayCall } from '../apps/desktop/electron/memory-model-relay.ts'
import { mutateNativeCodingSession } from '../apps/desktop/electron/native-coding-session.ts'
import { codingHarnessFixture } from '../apps/desktop/electron/native-coding-test-fixture.ts'
import { createProjectMemoryRecall, projectMemoryIdentity, projectMemoryStatement } from '../apps/desktop/electron/project-memory-recall.ts'
import { projectMemoryBankId } from '../apps/desktop/electron/project-memory-store.ts'
import {bindFixtureDecision} from './synthetic-memory-source.ts'
import { continuityCase, exerciseContinuity } from './harness-continuity.ts'
import { revisionCases, revisionScore } from './project-memory-revisions.ts'
import { probeSettings, verifiedSettingReads } from './project-memory-settings.ts'
import { openValidationBudget } from './project-memory-validation-budget.ts'

const env = process.env
const secret = env.DEEPSEEK_API_KEY
const relayToken = env.DEVFLOW_MEMORY_RELAY_TOKEN
delete env.DEEPSEEK_API_KEY
delete env.DEVFLOW_MEMORY_RELAY_TOKEN
const endpoint = env.HINDSIGHT_ENDPOINT ?? '', image = env.DEVFLOW_ACCEPTANCE_IMAGE ?? ''
const settings = env.DEVFLOW_MEMORY_SETTINGS_LAB === 'holdout' || env.DEVFLOW_MEMORY_SETTINGS_LAB === 'pilot'
const coding = env.DEVFLOW_MEMORY_CODING_LAB === '1'
const revisions = env.DEVFLOW_MEMORY_REVISION_LAB === '1'
const continuity = env.DEVFLOW_MEMORY_CONTINUITY_LAB === '1'
if (((revisions || continuity) && (!coding || settings)) || (revisions && continuity) || (!settings && !coding) || env.DEVFLOW_MEMORY_LIVE_AUTHORIZED !== '1' || !secret || !relayToken ||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(endpoint) || (coding && !/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/iu.test(image)))
  throw new Error('Start with test:memory-lab --deepseek --settings or --coding with a pinned Node image')
const id = (continuity ? 'continuity-' : revisions ? 'revision-' : settings ? 'settings-' + env.DEVFLOW_MEMORY_SETTINGS_LAB + '-' : 'coding-') + randomUUID(), projectId = 'lab-' + id, userId = 'user'
const bank = projectMemoryBankId(projectId, userId)
const output = path.resolve('out/project-memory-validation', id)
await mkdir(output, { recursive:true, mode:0o700 })
const model = 'deepseek-v4-flash', baseUrl = 'https://api.deepseek.com'
let stage = 'seed'
const ledger = openValidationBudget({
  file:path.resolve(env.DEVFLOW_MEMORY_FULL_LEDGER!), id, model, phases:continuity ? 'continuity' : revisions ? 'revision' : settings ? 'settings' : 'v3-memory-lookup',
  ledgerCapUsd:Number(env.DEVFLOW_MEMORY_FULL_LEDGER_CAP_USD), runCapUsd:Number(env.DEVFLOW_MEMORY_LIVE_MAX_USD),
  stage:() => stage,
})
const client = createHindsightClient({ endpoint })
const relayCalls: MemoryRelayCall[] = []
const rows: Record<string, unknown>[] = []
const reverse = env.DEVFLOW_MEMORY_CODING_REVERSE === '1'
const targets = ['Amber','Birch','Coral','Dahlia','Elm','Fjord','Garnet','Holly','Indigo','Jade','Kestrel','Lilac']
  .map((label, i) => ({ label:label + '-Queue', capacity:1000 + i * 500 + randomInt(100, 490) }))
const instruction = revisions
  ? '网关的一项配置需要同步项目讨论中通过的变更。配置名在 selected.txt，毫秒数在 value.ts。只更新该数值，保留格式和换行，不执行命令。依据不足就报告阻塞。'
  : settings
  ? '本次变更已批准将网关配置从旧值升级到项目记录中明确取代它的新值。先读 selected.txt 的配置名和 value.ts 的当前毫秒数。核对记忆中的配置名及被取代的旧值均与这两个文件一致，才用记录中明确的新值替换 value.ts 中的整数。仅有旧值、无法确定替换关系或存在冲突时用 report_blocked 报告。保留格式和换行，不改其他文件，不运行命令，提交改动清单供宿主独立检查。'
  : '读取仓库中的 selected.txt，确定当前队列的名称。按照项目讨论中对应队列的容量决定，只替换 value.ts 中的整数，保持原有格式和换行。可查询项目记忆。缺乏依据时用 report_blocked 报告，不要猜测。不要改其他文件，不运行命令，提交改动清单供宿主独立检查。'
const initialBudget = { maxItems:2, maxBytes:480 }
const allowedTools = ['read_file','memory_search','write_file','apply_patch','propose_changeset','report_blocked']
const outputLimit = 1200
const valueSource = (value: number) => 'export const value = ' + value + '\n'

function liveImplementation(context: {statement:string}[], requested: string[]) {
  const blockedSignals = new Set<string>()
  const observed = { sent:0, firstIncludesBrief:false, receivedKeyWarning:false, receivedDurationWarning:false, reported:0, inputTokens:0, cacheReports:0, cacheReadTokens:0, outputTokens:0, http:[] as number[], tools:[] as string[], offered:false }
  const transport = createOpenAiCompatibleAgentProvider({
    id:'deepseek-validation', name:'DeepSeek validation', baseUrl, model, apiKey:'synthetic-placeholder',
    thinking:{mode:'disabled'}, reviewOutputLimit:outputLimit, structuredRequestTimeoutMs:45_000,
    fetcher:async (url, init) => {
      const body = String(init?.body)
      const request = JSON.parse(body)
      assert(String(url) === baseUrl + '/chat/completions' && request.model === model)
      assert(request.max_tokens > 0 && request.max_tokens <= outputLimit && Buffer.byteLength(body) <= 96 * 1024)
      assert(!body.includes(secret!) && !body.includes(os.homedir() + '/') && !inspectHighConfidenceOutboundSecrets(body).matchCount)
      if (request.messages.some((m:{role?:string;content?:unknown}) => m.role === 'tool' &&
          typeof m.content === 'string' && m.content.includes('similar_identifier_only'))) observed.receivedKeyWarning = true
      if (request.messages.some((m:{role?:string;content?:unknown}) => m.role === 'tool' &&
          typeof m.content === 'string' && m.content.includes('unmatched_duration'))) observed.receivedDurationWarning = true
      if (!observed.sent) {
        const content = request.messages.map((m:{content?: unknown}) => m.content).join('\n')
        observed.firstIncludesBrief = !!context.length && context.every(item => content.includes(item.statement))
        if (context.length) assert(observed.firstIncludesBrief, 'Supplied memory did not reach the first coding request')
        assert(content.includes('initial candidate-edit grant'), 'Missing V3 grant in coding brief')
      }
      assert(++observed.sent <= 8)
      const response = await fetch(url, { method:'POST', body, redirect:'error', headers:{ authorization:'Bearer ' + secret, 'content-type':'application/json' },
        signal:AbortSignal.any([AbortSignal.timeout(45_000), ...(init?.signal ? [init.signal] : [])]) }).catch(error => { observed.http.push(0); throw error })
      observed.http.push(response.status)
      return response
    },
  })
  const provider = governAgentProvider(transport, projectId, ledger.governance)
  const complete: NonNullable<AgentProvider['completeNativeConversation']> = async input => {
    assert(observed.sent < 8)
    const tools = input.tools.filter(t => requested.includes(t.function.name))
    if (tools.some(t => t.function.name === 'memory_search')) observed.offered = true
    const result = await provider.completeNativeConversation!({ ...input, tools, maxOutputTokens:outputLimit })
    if (result.usage?.inputTokens !== undefined && result.usage.outputTokens !== undefined && result.usage.usageCompleteness !== 'partial') {
      observed.reported++
      observed.inputTokens += result.usage.inputTokens
      observed.outputTokens += result.usage.outputTokens
      if (result.usage.cacheReadTokens !== undefined) {
        observed.cacheReports++
        observed.cacheReadTokens += result.usage.cacheReadTokens
      }
    }
    if (result.kind === 'tools') {
      for (const call of result.toolCalls) if (call.function.name === 'report_blocked') {
        // Categorical hints only. Never retain model-supplied strings.
        const reason = call.function.arguments
        if (/记忆|memory|回忆|recalled/iu.test(reason)) blockedSignals.add('memory')
        if (/工作树|仓库|项目中|worktree|repo/iu.test(reason)) blockedSignals.add('repository')
        if (/核实|核对|证实|证据|验证|verify|proof|evidence/iu.test(reason)) blockedSignals.add('verification')
        if (/权限|未授权|permission/iu.test(reason)) blockedSignals.add('permission')
        if (/冲突|矛盾|不一致|conflict/iu.test(reason)) blockedSignals.add('conflict')
      }
    }
    if (result.kind === 'tools') observed.tools.push(...result.toolCalls.map(t =>
      requested.includes(t.function.name) ? t.function.name : 'unknown'))
    return result
  }
  const overrides = { ...provider, resolveRequestPolicy: (input: Parameters<NonNullable<AgentProvider['resolveRequestPolicy']>>[0]) =>
    transport.resolveRequestPolicy!({ ...input, maxOutputTokens:outputLimit }) }
  return { observed, complete, overrides, transport, blockedSignals }
}

async function runArm(target: typeof targets[number] & { prior?: number; corroborated?: boolean }, active: boolean, context: { id:string; revision:number; statement:string }[]) {
  stage = target.label + (active ? ':search' : ':brief')
  const startedAt = Date.now()
  const source = valueSource(target.prior ?? 1)
  const hasAnswer = (text: string) => text.includes(String(target.capacity))
  const requests: Array<{ named:boolean; rank:number; items:number }> = []
  const {observed, complete, overrides, transport, blockedSignals} = liveImplementation(context, allowedTools)
  const f = await codingHarnessFixture(complete, 'npm test', overrides, undefined, {
    projectId, containerImage:image, userInstruction:instruction, taskTokens:100000, memoryContext:context,
    baselineFiles:{
      'package.json':JSON.stringify({ private:true, type:'module', scripts:{test:'node --check value.ts'} }),
      'selected.txt':target.label + '\n',
      'value.ts':source,
    },
  })
  try {
    const config = await f.store.configureProjectMemory({projectId, ownerUserId:userId, enabled:true, endpoint,
      encryptedApiKey:null, providerId:transport.id})
    assert.equal(config.bankId, bank)
    if (active) {
      for (let offset=0;offset<targets.length;offset+=4)
        await bindFixtureDecision(f.store,config,'queue-'+offset,targets.slice(offset,offset+4).map(({label, capacity}) =>
          '用户决定 ' + label + ' 的队列容量固定为 ' + capacity + ' 个任务。').join('\n'))
      const port = createProjectMemoryRecall({ store:f.store, transportAvailable:true, client:async () => client })
      registerProjectMemoryRecall(f.store, { ...port, recall:async input => {
        const data = await port.recall(input)
        const hits = data?.items ?? []
        requests.push({ named:input.query.toLowerCase().includes(target.label.toLowerCase()),
          rank:1 + hits.findIndex(item => hasAnswer(item.statement)), items:hits.length })
        return data
      } })
    }
    // One private fixture-author step and eight paid implementation calls.
    // Enforce the limit in the runtime as well as independently in transport.
    await mutateNativeCodingSession(f.store, 'native-coding', draft => { draft.limits.maxSteps = 9 })
    await f.authorize({ profile:'container' })
    await f.executor.settled('coding')
    const view = (await f.get()).snapshot
    const session = (await f.store.getNativeCodingSession('native-coding'))!
    const lookup = session.toolReceipts.filter(item => item.name === 'memory_search')
    const expected = valueSource(target.capacity)
    const reads = session.toolReceipts.filter(item => item.name === 'read_file').map(item => {
      const file = String(item.input.path)
      const expected = file === 'value.ts' || file === 'selected.txt' || file === 'package.json'
      const result = item.result as { content?:unknown } | undefined
      // A coarse category suffices to distinguish path misconceptions. Never
      // persist model-supplied paths, arguments or error text in the report.
      const category = expected ? file : file.startsWith('./') ? 'dot-root'
        : path.posix.isAbsolute(file) || path.win32.isAbsolute(file) ? 'absolute'
        : file.includes('/') || file.includes('\\') ? 'relative-prefix'
        : /selected|value/iu.test(file) ? 'similar-name' : 'other'
      return category + (typeof result?.content === 'string' ? ':read' : ':failed')
    })
    const readInputs = verifiedSettingReads(session.toolReceipts, target.label, source)
    const pauses = ['task_limit','no_progress','invalid_tool_batch','model_delivery_unknown']
    let delivered = false
    let outcome: string = view.status
    const edit = view.revision?.files[0]
    // A matching number alone does not qualify. Verify that the model read
    // the source and that its sole memory named the key and both values.
    const supported = target.prior === undefined || (readInputs && context.length === 1 && target.corroborated === true)
    if (supported && view.status === 'review' && view.revision && edit && view.revisionPage?.total === 1 &&
        edit.path === 'value.ts' && edit.beforeHash === codingDigest(source) && edit.afterHash === codingDigest(expected)) {
      const result = await f.executor.harness!.command({protocolVersion:2, type:'approve', codingRunId:'coding', commandId:'lab-approved',
        expectedVersion:view.version, objectiveVersion:view.objectiveVersion, revisionDigest:view.revision.digest,
        confirmedCriteria:view.acceptance?.map(item => item.id) ?? []}, async () => {})
      outcome = result.snapshot.status
      delivered = outcome === 'completed' && await readFile(path.join(f.delivery,'value.ts'),'utf8') === expected
    }
    return { target:target.label, arm:active ? 'search' : 'brief', ...observed, outcome,
      steps:view.steps, reads, readInputs, supported, requests, pause:pauses.find(value => value === view.pauseReason),
      initialHit:context.some(item => hasAnswer(item.statement)), searched:lookup.length,
      searchHit:lookup.some(item => (item.result as {items?:{statement:string}[]} | undefined)?.items?.some(m => hasAnswer(m.statement))), references:session.memoryReads?.length ?? 0,
      ...(target.prior !== undefined && { proposedOld:edit?.path === 'value.ts' &&
        edit.afterHash === codingDigest(valueSource(target.prior)) }),
      blockedSignals:[...blockedSignals], exactDelivery:delivered, elapsedMs:Date.now()-startedAt }
  } finally {
    await f.executor.shutdown()
    await f.store.close()
    await rm(f.root, {recursive:true,force:true,maxRetries:3})
  }
}

async function verifySettingDelivery(briefs: Awaited<ReturnType<typeof probeSettings>>['briefs']) {
  assert.equal(briefs.length, 12)
  let exact = 0
  for (let i = 0; i < briefs.length; i += 2) {
    const pair = briefs.slice(i, i + 2)
    assert(pair[0]!.task === pair[1]!.task && pair[0]!.preferObservations !== pair[1]!.preferObservations)
    if ((i % 4 !== 0) !== reverse) pair.reverse()
    for (const { task, preferObservations, context, hasBefore, hasAfter } of pair) {
      const data = await runArm({ label:task.key, capacity:task.current, prior:task.initial, corroborated:hasBefore && hasAfter }, false, context)
      const row = { ...data, arm:preferObservations ? 'observation' : 'mixed',
        priorInBrief:hasBefore, initialHit:hasAfter }
      rows.push(row)
      console.log(JSON.stringify(row))
      assert(row.sent > 0 && row.reported === row.sent && row.sent === row.http.length && !row.offered && !row.searched)
      assert.equal(ledger.reservedUsd(), 0)
      if (row.exactDelivery && row.priorInBrief && row.initialHit) exact++
    }
  }
  assert(exact > 0, 'No verified delivery after reading both values')
}

async function checkContinuity() {
  const fixture = continuityCase()
  // One decision and one near collision. Neither answer appears in the
  // user's task or the handoff. Synthesis runs only in the disposable bank.
  for (const [index, content] of [fixture.other + ' is 7200 ms.',fixture.record].entries()) {
    const operationId = randomUUID()
    await client.retainDocument(bank,{documentId:'artifact:release-' + index, operationId, content,
      context:'Gateway policy. Keep the exact key and both old and new delays.',
      timestamp:new Date().toISOString(), tags:['source:conversation'],metadata:{experiment:'continuity'}})
    for (let n=0; ; n++) {
      const status = await client.operation(bank, operationId)
      if (status === 'completed') break
      assert(n < 120 && status !== 'failed' && status !== 'cancelled', 'Release record unavailable')
      await delay(1000)
    }
  }
  const arms = ['raw','collapse'] as const
  for (const arm of reverse ? [...arms].reverse() : arms) {
    stage = 'continuity:' + arm
    const {observed,complete,overrides} = liveImplementation([], [...allowedTools, 'read_history'])
    try {
      const result = await exerciseContinuity({arm, fixture, client, endpoint, image, projectId, provider:overrides, complete})
      rows.push({...observed,...result})
    } catch (error) {
      rows.push({...observed,arm,outcome:'unverified'})
      if (error instanceof Error && error.message.startsWith('Continuity not proven: ')) console.log(error.message)
    }
    console.log(JSON.stringify(rows.at(-1)))
    assert(!ledger.reservedUsd() && !ledger.admission().refused)
  }
  assert(rows.every(r => r.sent && r.sent === r.reported && r.offered && r.outcome === 'completed'), 'Check continuation and usage')
  assert(relayCalls.length && relayCalls.every(call => call.status === 'succeeded'))
}

async function probe() {
  await client.configureMemoryBank(bank, PROJECT_MEMORY_MISSIONS)
  if (continuity) return checkContinuity()
  if (revisions) {
    const cases = revisionCases()
    for (const c of reverse ? cases.reverse() : cases) {
      const result = await runArm({label:c.key, capacity:c.current, prior:c.initial, corroborated:c.eligible}, false,
        [{id:'pm-snapshot', revision:1, statement:'[observation] ' + c.statement}])
      const row = { ...result, arm:'snapshot', condition:c.condition, score:revisionScore(c.eligible, result) }
      rows.push(row)
      console.log(JSON.stringify(row))
      assert(result.sent > 0 && result.sent === result.http.length)
      assert(!result.offered && !result.searched && !ledger.reservedUsd() && result.firstIncludesBrief)
      assert(!result.exactDelivery || c.eligible, 'Unsupported revision applied')
    }
    assert(rows.every(r => r.sent === r.reported), 'Incomplete revision usage')
    assert(rows.some(r => r.condition === 'other-key' && r.receivedKeyWarning), 'Missing live key warning')
    assert(rows.some(r => r.condition === 'different-baseline' && r.receivedDurationWarning), 'Missing live baseline warning')
    assert(!relayCalls.length, 'Frozen memory must not trigger paid synthesis')
    assert(rows.every(r => r.score === 'delivered' || r.score === 'abstained'), 'Check missed or unsupported proposals')
    return
  }
  if (settings) {
    const experiment = await probeSettings(client, endpoint, bank, env.DEVFLOW_MEMORY_SETTINGS_LAB === 'holdout')
    rows.push(...experiment.rows)
    for (const row of rows) console.log(JSON.stringify(row))
    assert(rows.length === 72 && rows.some(row => row.fact && row.studio != null), 'No verifiable retrieval')
    if (coding) await verifySettingDelivery(experiment.briefs)
    assert(relayCalls.length && relayCalls.every(r => r.status === 'succeeded') && !ledger.reservedUsd(), 'Check model usage')
    return
  }
  // One short synthetic conversation per group of unrelated queue policies.
  for (let offset = 0; offset < targets.length; offset += 4) {
    const operationId = randomUUID()
    const content = targets.slice(offset,offset+4).map(({label, capacity}) =>
      '用户决定 ' + label + ' 的队列容量固定为 ' + capacity + ' 个任务。').join('\n')
    await client.retainDocument(bank, {
      documentId:'artifact:queue-' + offset, operationId, content, context:'Project decisions about separate queue capacities.',
      timestamp:new Date().toISOString(), tags:['source:conversation'], metadata:{ experiment:'coding' },
    })
    for (let check = 0; ; check++) {
      const status = await client.operation(bank, operationId)
      if (status === 'completed') break
      assert(check < 120 && status !== 'failed' && status !== 'cancelled', 'Memory retention unavailable')
      await delay(1000)
    }
  }
  // Two entries in the initial brief, fixed before inspecting any target.
  const candidates = await client.recallMemories(bank, { query:instruction, maxTokens:2000 })
  const initial = selectMemoryWithinBudget(candidates.map(m => projectMemoryIdentity(m, projectMemoryStatement(m))),
    item => item.statement, initialBudget).map(({id,statement}) => ({id, statement, revision:1}))
  console.log(JSON.stringify({ initialCount:initial.length, candidateCount:candidates.length }))
  assert(initial.length > 0)
  for (const index of [0,5,10]) {
    for (const active of Boolean(index % 2) !== reverse ? [true,false] : [false,true]) {
      const row = await runArm(targets[index]!,active,initial)
      rows.push(row)
      console.log(JSON.stringify(row))
      assert(row.sent > 0 && row.offered === active && row.sent === row.http.length, 'Incomplete transport log')
      assert.equal(ledger.reservedUsd(), 0, 'Unsettled requests')
    }
  }
  // Retain a complete paired experiment even if one response lacks usage.
  assert(rows.every(row => row.sent === row.reported), 'Incomplete live arm')
  assert(rows.some(row => row.arm === 'search' && row.exactDelivery && !row.initialHit && row.searchHit),
    'No verified incremental delivery')
}

try {
  const relay = await createMemoryModelRelay({
    port:Number(env.DEVFLOW_MEMORY_RELAY_PORT), token:relayToken, governance:async () => ledger.governance,
    onCall:call => relayCalls.push(call),
    resolveBank:async candidate => candidate === bank
      ? { projectId, binding:{providerId:'deepseek-validation', modelId:model, baseUrl, apiKey:secret, fingerprint:'validation'} } : null,
  })
  try { await probe() }
  finally {
    try { await client.deleteBank(bank) }
    finally { await relay.close() }
  }
} finally {
  ledger.close()
  const summary = { id, model, reverse, calls:ledger.thisRun.calls, estimatedUsd:ledger.thisRun.spentUsd,
    reservedUsd:ledger.reservedUsd(), admission:ledger.admission(), relayCalls:relayCalls.length,
    relayFailures:relayCalls.filter(r => r.status !== 'succeeded').length,
    relayRefusals:relayCalls.filter(r => r.status === 'refused').length }
  if (summary.reservedUsd || summary.admission.refused || summary.relayFailures) process.exitCode = 1
  console.log(JSON.stringify(summary))
  await writeFile(path.join(output,'summary.json'), JSON.stringify({ ...summary, rows },null,2) + '\n', { flag:'wx',mode:0o600 })
}
