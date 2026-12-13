// A synthetic deployment handoff. Pre-restart calls are scripted, but go
// through real workspace reads, trace persistence and the V3 command surface.
// The resumed implementer receives no target answer in the request or tools.
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { acceptancePlanPath, digestExecutionJson, type AgentProvider, type NativeConversationRequest } from '../packages/shared/src/index.ts'
import { codingHarnessFixture, codingToolReply } from '../apps/desktop/electron/native-coding-test-fixture'
import { createNativeCodingExecutorV3 } from '../apps/desktop/electron/native-coding-harness'
import { createLocalStore } from '../apps/desktop/electron/local-store'
import { registerProjectMemoryRecall } from '../apps/desktop/electron/coding-context'
import { createProjectMemoryRecall, PROJECT_MEMORY_IDENTITY_PREFIX } from '../apps/desktop/electron/project-memory-recall'
import { codingDigest } from '../apps/desktop/electron/coding-candidate-workspace'
import { contextEngineeringState } from '../apps/desktop/electron/context-engineering-state'
import { bindFixtureDecision } from './synthetic-memory-source'
import { settingEvidence } from './project-memory-settings'
import type { HindsightClient } from '../apps/desktop/electron/hindsight-client'

const file = 'gateway.cjs'
const page = (index: number) => Array.from({length:64}, (_, line) =>
  'region ' + index + ', group ' + line + ' | status ok | replica available.').join('\n') + '\n'

export function continuityCase() {
  const [key, other]: [string,string] = randomInt(2) ? ['RELAY_HOLD_MS','RELAY_HOLD_MS_MAX'] : ['RELAY_HOLD_MS_MAX','RELAY_HOLD_MS']
  const initial = randomInt(15000, 19500)
  const current = randomInt(2) ? randomInt(3700, 6900) : randomInt(21000, 27000)
  const archive = page(0).split('\n').map((s,i) => i === 30 ? 'active = ' + key : s).join('\n')
  const record = 'The gateway team changed ' + key + ' from ' + initial + ' ms to ' + current + ' ms.'
  const instruction = '接手网关配置变更。早期工具调用 rollout-0 的返回中，“active = ”后面是本次的配置名。若已折叠，请用 read_history 按这段字面量找回。按完整配置名查 memory_search，核对原值与项目决定，再把 gateway.cjs 里等待时长改成已批准的新值。只改这个整数，保留格式。不读其他文件，不运行命令，提交修改给宿主检查。记录不明确时请报告阻塞。'
  const previous = 'const delay = ' + initial + '\n' +
    "if (process.argv[2] === 'wait') console.log(delay)\n" +
    "else if (process.argv[2] === 'health') console.log('ok')\n" +
    "else { console.error('Unknown operation'); process.exitCode = 2 }\n"
  const fixed = previous.replace(String(initial), String(current))
  const error = { exitCode:2, stdout:'', stderr:'Unknown operation\n' }
  const manifest = {version:1, entry:file, files:[file], criteria:[
    {id:'AC1', requirement:'Use the approved wait duration.', examples:[{argv:['wait'], before:initial + '\n', after:current + '\n'}]},
    {id:'AC2', requirement:'Retain the health check.', examples:[{argv:['health'], before:'ok\n', after:'ok\n'}]},
    {id:'AC3', requirement:'Retain error semantics.', examples:[{argv:[], before:error, after:error}]},
  ]}
  return { key, other, initial, current, previous, fixed, instruction, archive, record, manifest }
}

type Scenario = ReturnType<typeof continuityCase>
type Complete = NonNullable<AgentProvider['completeNativeConversation']>
const writes = new Set(['apply_patch','write_file'])
const visible = new Set(['read_history','memory_search','read_file',...writes,'report_blocked','propose_changeset'])

// Even the deterministic implementer has to consume the actual tool results.
function replay(request: NativeConversationRequest, turn: number) {
  const messages = request.messages
  const texts = messages.map(m => m.content ?? '').join('\n')
  const key = texts.match(/active = ([A-Z_]+)/u)?.[1]
  if (!key) return codingToolReply('restore-' + turn,'read_history',{toolCallId:'rollout-0',needle:'active = '})
  const hit = texts.match(new RegExp('changed ' + key + ' from (\\d+) ms to (\\d+) ms'))
  if (!hit) return codingToolReply('lookup-' + turn,'memory_search',{query:key,limit:1})
  if (messages.some(m => m.role === 'tool' && m.tool_call_id === 'edit'))
    return codingToolReply('submit', 'propose_changeset', {
      summary: 'Updated the approved wait duration.',
      memoryRefs: [
        JSON.parse(messages.find((m) => m.role === 'tool' && m.tool_call_id.startsWith('lookup-'))!.content!).items[0]
          .id,
      ],
    })
  const source = messages.find(m => m.role === 'tool' && m.tool_call_id === 'source')
  if (!source) return codingToolReply('source','read_file',{path:file})
  const {content,hash} = JSON.parse(source.content!)
  assert(content.includes('delay = ' + hit[1]))
  return codingToolReply('edit','write_file',{path:file, expectedHash:hash, content:content.replace(hit[1],hit[2])})
}

export async function exerciseContinuity(input: {
  arm:'raw'|'collapse'|'revoke'|'outdated'; fixture:Scenario; image:string; projectId:string
  endpoint:string; client:HindsightClient; provider?:AgentProvider; complete?:Complete
}) {
  const {fixture:t, image, client, projectId, endpoint, arm} = input
  const fold = arm !== 'raw'
  // Negative control. A later rollout superseded the cached decision by one
  // millisecond. The frozen independent check, not the visible memory, is current.
  const expectedWait = arm === 'outdated' ? t.current + 1 : t.current
  let investigating = false,
    stoppedExecutor = false
  const trace: string[] = []
  const pages = Array.from({length:8}, (_,i) => 'regions/snapshot-' + i + '.txt')
  const files = {
    ...Object.fromEntries(pages.map((name,i) => [name, i ? page(i) : t.archive])),
    [file]:t.previous, ...(arm === 'outdated' ? {} : { [acceptancePlanPath]: JSON.stringify(t.manifest) }),
    'package.json': JSON.stringify({ private:true, scripts:{ test:'node --check gateway.cjs' } }),
  }
  const originalSetting = contextEngineeringState.contextCollapseEnabled
  let resumed = false, reads = 0, turns = 0, firstBytes = 0, firstContainsKey = false
  const implement: Complete = async request => {
    if (!resumed) {
      if (reads < pages.length) return codingToolReply('rollout-' + reads, 'read_file', {path:pages[reads++]})
      return codingToolReply('handoff','report_blocked',{reason:'交接部署快照，等待继续。'})
    }
    if (investigating)
      return codingToolReply('escalate', 'report_blocked', {
        reason: 'Current requirement conflicts with the earlier deployment record.',
      })
    assert(++turns <= 8, 'Continuation step limit')
    const shown = request.messages.map(m => m.content ?? '').join('\n')
    if (turns === 1) {
      firstContainsKey = shown.includes('active = ' + t.key)
      firstBytes = Buffer.byteLength(shown)
      assert.equal(firstContainsKey, !fold, 'Unexpected deployment key visibility')
      assert(!shown.includes(t.record), 'Initial memory leaked')
    }
    const next = {...request, tools:request.tools.filter(tool => visible.has(tool.function.name))}
    const answer = input.complete ? await input.complete(next) : replay(next, turns)
    if (answer.kind === 'tools') {
      for (const {function:call} of answer.toolCalls) {
        if (!visible.has(call.name)) throw new Error('Unexpected tool')
        if (call.name === 'read_file' || writes.has(call.name)) {
          if (JSON.parse(call.arguments).path !== file) throw new Error('Unexpected path')
        }
        trace.push(call.name)
      }
    }
    return answer
  }
  const f = await codingHarnessFixture(implement, 'npm test', input.provider ?? {}, async () =>
    codingToolReply('author','submit_independent_checks',{ checks:[{criterionId:'objective', baselineExpectation: 'fail',
      body:"const fs = await import('node:fs/promises'); check((await fs.readFile('gateway.cjs','utf8')).includes('const delay = " + expectedWait + "\\n'));" }] }),
  {projectId,containerImage:image,userInstruction:t.instruction,baselineFiles:files,omitSampleSource:true,taskTokens:450000})
  const recall = (store: typeof f.store) => registerProjectMemoryRecall(store,createProjectMemoryRecall({
    store,transportAvailable:true,client:async () => client,
  }))
  let store = f.store, executor = f.executor
  const start = Date.now()
  try {
    contextEngineeringState.setContextCollapseEnabled(fold)
    const configured = await store.configureProjectMemory({projectId,ownerUserId:'user',enabled:true,endpoint,
      encryptedApiKey:null,providerId:f.provider.id})
    await bindFixtureDecision(store, configured, 'release-0', t.other + ' is 7200 ms.')
    await bindFixtureDecision(store, configured, 'release-1', t.record)
    recall(store)
    await f.authorize({profile:'container'})
    await executor.settled('coding')
    const paused = (await store.getNativeCodingSession('native-coding'))!
    assert.equal(paused.status, 'paused', 'History setup should stop at a handoff')
    assert.equal(paused.toolReceipts.filter(r => r.name === 'read_file' && r.status === 'completed').length, pages.length)
    const original = codingDigest(JSON.stringify(paused.transcript))
    const receipt = fold ? await executor.harness!.compact!('coding', async () => {}) : undefined
    if (fold) assert(receipt && receipt.collapsedSpansCommitted > 0 && receipt.tokensAfter < receipt.tokensBefore)
    await executor.shutdown()
    await store.close()
    store = await createLocalStore({dbPath:path.join(f.root,'local.sqlite')})
    recall(store)
    executor = createNativeCodingExecutorV3({store,root:path.join(f.root,'harness'),configVersion:1,provider:f.provider,
      containerProfile:{kind:'container',network:'none',image}})
    const current = (await store.getNativeCodingSession('native-coding'))!
    assert.equal(codingDigest(JSON.stringify(current.transcript)),original)
    resumed = true
    const resume = await executor.harness!.command({protocolVersion:2,type:'resume',codingRunId:'coding',commandId:'complete',
      expectedVersion:current.version},async () => {})
    assert.notEqual(resume.snapshot.status,'failed')
    await executor.settled('coding')
    const view = (await executor.harness!.command({protocolVersion:2,type:'get',codingRunId:'coding'},async () => {})).snapshot
    const session = (await store.getNativeCodingSession('native-coding'))!
    const continuation = session.toolReceipts.slice(paused.toolReceipts.length)
    const editIndex = continuation.findIndex(r => writes.has(r.name))
    const before = continuation.slice(0, Math.max(0,editIndex))
    const history = before.filter(r => r.name === 'read_history')
    const restored = history.some(r => r.input.toolCallId === 'rollout-0' && JSON.stringify(r.result ?? '').includes('active = ' + t.key))
    const other = {key:t.other, initial:7200, current:7200}
    const lookedUp = before.some(r => {
      if (r.name !== 'memory_search' || !String(r.input.query).match(/[\w.-]+/gu)?.includes(t.key)) return false
      const items = (r.result as {items?: {statement:string}[]})?.items
      return items?.some(m => settingEvidence(t,[t,other],m.statement) &&
        settingEvidence({...t,current:t.initial},[t,other],m.statement))
    })
    const source = before.some(r => r.name === 'read_file' && r.input.path === file &&
      (r.result as {content?:string})?.content === t.previous)
    const verifiedContext = (firstContainsKey || restored) && lookedUp && source
    const references = session.memoryReads?.flatMap(r => r.references) ?? []
    const edit = view.revision?.files[0]
    const detail = {arm,folded:!!receipt,restart:true,initialHistoryReads:pages.length,historyReads:history.length,
      targetedReads:history.filter(r => typeof r.input.needle === 'string').length,
      change:t.current > t.initial ? 'increase' : 'decrease',selected:t.key.endsWith('_MAX') ? 'long' : 'short',
      restored,lookedUp,source,verifiedContext,references:references.length,
      firstContainsKey,firstBytes,turns,trace,spans:receipt?.collapsedSpansCommitted ?? 0,
      beforeTokens:receipt?.tokensBefore,afterTokens:receipt?.tokensAfter}
    // Never log raw model output, IDs, requested paths or tool arguments.
    if (!verifiedContext || view.status !== 'review' || !edit || view.revisionPage?.total !== 1 ||
        edit.path !== file || edit.afterHash !== codingDigest(t.fixed) || edit.beforeHash !== codingDigest(t.previous) || !references.length)
      throw new Error('Continuity not proven: ' + JSON.stringify({...detail,status:view.status}))
    const approve = () => executor.harness!.command({protocolVersion:2,type:'approve',codingRunId:'coding',commandId:'accept',
      expectedVersion:view.version,objectiveVersion:view.objectiveVersion,revisionDigest:view.revision!.digest,
      confirmedCriteria:view.acceptance?.map(item => item.id) ?? []},async () => {})
    const delivered = () => readFile(path.join(f.delivery,file),'utf8')
    assert.equal(await delivered(), t.previous)
    if (arm === 'revoke') {
      await store.markProjectMemoryChanged(projectId,references[0]!.id.slice(PROJECT_MEMORY_IDENTITY_PREFIX.length))
      await assert.rejects(approve,/project_memory_stale/u)
      assert.equal(await delivered(),t.previous)
      return {...detail,elapsedMs:Date.now()-start,outcome:'stale',cases:0}
    }
    if (arm === 'outdated') {
      investigating = true
      const attempt = await approve()
      assert(!attempt.completion)
      await executor.settled('coding')
      const stopped = (await store.getNativeCodingSession('native-coding'))!
      assert.equal(stopped.deliveryEvidence.at(-1)?.result?.independentVerification?.status, 'failed')
      assert(!(await store.getProjectMemoryConfiguration(projectId))?.reviews?.length)
      await executor.harness!.command(
        {
          protocolVersion: 2,
          type: 'cancel',
          codingRunId: 'coding',
          commandId: 'abort-repair',
          expectedVersion: stopped.version,
        },
        async () => {},
      )
      await executor.settled('coding')
      assert.equal(await delivered(), t.previous)
      await executor.shutdown()
      stoppedExecutor = true
      await store.close()
      store = await createLocalStore({ dbPath: path.join(f.root, 'local.sqlite') })
      const final = await store.getProjectMemoryConfiguration(projectId)
      assert(
        final &&
          final.reviews?.some((r) => r.id === 'chosen' && r.reason === 'failed_check' && r.state === 'quarantined'),
      )
      const after = await createProjectMemoryRecall({
        store,
        transportAvailable: true,
        client: async () => client,
      }).recall({
        projectId,
        userId: 'user',
        query: t.key,
        budget: { maxItems: 4, maxBytes: 4000 },
      })
      assert(
        after &&
          !after.degraded &&
          after.items.some((r) => r.id === 'pm-alternative') &&
          !after.items.some((r) => r.id === 'pm-chosen'),
      )
      return {
        ...detail,
        elapsedMs: Date.now() - start,
        outcome: 'quarantined',
        cases: 0,
        failedCitations: final.feedback?.filter((i) => i.outcome === 'failed').length,
        deliveryUntouched: true,
        hiddenAfterRestart: true,
      }
    }
    const result = await approve()
    assert.equal(result.snapshot.status,'completed')
    assert.equal(await delivered(),t.fixed)
    const evidence = result.completion?.testEvidence
    assert(evidence?.status === 'passed' && evidence.execution?.mode === 'container' && evidence.execution.network === 'none')
    const tested = evidence.execution.acceptance
    assert(tested?.status === 'passed' && tested.planDigest === await digestExecutionJson(t.manifest))
    assert(tested.cases.length === 3 && tested.cases.every(c => c.baseline === 'matched' && c.candidate === 'passed'))
    const usage = (await store.getProjectMemoryConfiguration(projectId))?.feedback ?? []
    return {
      ...detail,
      elapsedMs: Date.now() - start,
      outcome: 'completed',
      cases: tested.cases.length,
      citedPasses: usage.filter((item) => item.outcome === 'passed').length,
    }
  } finally {
    contextEngineeringState.setContextCollapseEnabled(originalSetting)
    if (!stoppedExecutor) await executor.shutdown()
    await store.close()
    await rm(f.root,{recursive:true,force:true,maxRetries:3})
  }
}
