/** Compare a synthetic task with either a local replay or an explicit paid provider. No access to the developer's project.
 * Live runs only approve the precomputed exact solution. The offline repair
 * fixture also admits two precomputed near misses to exercise rollback.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  acceptancePlanPath, createOpenAiCompatibleAgentProvider, inspectHighConfidenceOutboundSecrets,
  type AcceptanceReceipt, type AgentProviderUsage, type WorkflowRun,
} from '../packages/shared/src/index.ts'
import { codingDigest } from '../apps/desktop/electron/coding-candidate-workspace.ts'
import { createCodingRuntime } from '../apps/desktop/electron/coding-runtime.ts'
import { createLocalStore } from '../apps/desktop/electron/local-store.ts'
import { codingHarnessFixture } from '../apps/desktop/electron/native-coding-test-fixture.ts'
import { createNativeCodingExecutorV2, createAgentProviderNativeCodingV2DecisionProvider } from '../apps/desktop/electron/native-coding-executor-v2.ts'
import { createOpencodeProcessManager } from '../apps/desktop/electron/opencode-process.ts'
import { isolatedOpencodeProfileEnv } from '../apps/desktop/electron/opencode-profile-isolation.ts'
import { opencodeProviderBindingEnv } from '../apps/desktop/electron/opencode-provider-binding.ts'
import { createOpencodeSession, listOpencodeMessages, sendOpencodeMessage, type OpencodePermissionRule } from '../apps/desktop/electron/opencode-http-adapter.ts'
import { createGovernedOpencodeProxy } from '../apps/desktop/electron/governed-opencode-proxy.ts'
import { deliveryFixtureResponse } from './harness-delivery-replay.ts'
import { seed, savedCheck, instruction, errorInstruction } from './harness-delivery-fixture.ts'

const [flag, ...options] = process.argv.slice(2)
const errors = options[0] === '--errors'
const linked = options[0] === '--linked'
const repair = options[0] === '--repair'
const [only, ...extra] = options.slice(errors || linked || repair ? 1 : 0)
if (repair && (flag !== '--fixture' || only !== 'auto')) throw new Error('Use --fixture --repair auto to exercise two known failed revisions offline')
const replay = flag === '--fixture'
const key = flag === '--deepseek' ? process.env.DEEPSEEK_API_KEY : undefined
delete process.env.DEEPSEEK_API_KEY
const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE ?? ''
const arms = ['v2','v3','opencode']
if ((!replay && !key) || (only !== undefined && ![...arms, 'fast', 'agent', 'auto'].includes(only)) || extra.length || linked && !['auto', 'agent'].includes(only ?? ''))
  throw new Error('Choose --fixture or --deepseek, then [--errors] [v2|v3|fast|agent|auto|opencode] or --linked auto|agent. Only --deepseek requires DEEPSEEK_API_KEY.')
if (!/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/iu.test(image)) throw new Error('Set DEVFLOW_ACCEPTANCE_IMAGE')
const model = 'deepseek-v4-flash', baseUrl = 'https://api.deepseek.com'
const baseline = await seed(errors)
const palette = "module.exports = { pc: 'Blue' }\n"
const nextPalette = "module.exports = { desktop: 'Green' }\n"
const files = linked ? { ...baseline.files, 'palette.cjs': palette,
  [acceptancePlanPath]: JSON.stringify({ ...JSON.parse(baseline.files[acceptancePlanPath]), files: ['color.cjs', 'palette.cjs'] }),
  'color.cjs': baseline.files['color.cjs'].replace("'Blue'", "require('./palette.cjs').pc") } : baseline.files
const fixed = linked ? files['color.cjs'].replace('.pc', '.desktop') : baseline.fixed
// Both near misses satisfy the public CLI contract while violating the exact
// source assertion. The checker and expected final bytes stay frozen.
const repairTargets = repair ? [fixed.replace("desktop = 'Green'", "desktop='Green'"),
  fixed.replace("desktop = 'Green'", 'desktop = "Green"'), fixed] : undefined
const file = 'color.cjs'
const maxOutputTokens = 1536
const modelLimit = 10
const objective = (linked ? 'In color.cjs and palette.cjs rename the pc property to desktop everywhere and set its value to Green. Preserve the Blue fallback, formatting and every other byte.' : errors ? errorInstruction : instruction) +
  ' Use the minimal edit. Do not run commands, create files or delegate. The host runs all checks.'
const empty = () => ({ toolRequests:null as number | null, proposedReads:undefined as number | undefined, proposedEdits:undefined as number | undefined, calls:0, reported:0, requestBytes:0, inputTokens:0, outputTokens:0, cacheReadTokens:0,
  policy:undefined as import('../packages/shared/src/index.ts').NativeCodingPolicy | undefined, implementationCalls:0, acceptanceCalls:0,
  approvals:[] as { revision:string; status:string; independent?:string; acceptance?:string; checkDigest?:string; failedCriteria?:number }[],
  planCoverage:[] as { required:number; submitted:number; unknown:number; extraFields:boolean }[], stage:'setup', status:0, steps:undefined as number | undefined, version:'', trace:[] as string[], pause:'' })
let metrics = empty()
let activeArm = ''
function meter(usage?: AgentProviderUsage) {
  if (usage?.inputTokens === undefined || usage.outputTokens === undefined || usage.usageCompleteness === 'partial') return
  metrics.reported++
  metrics.inputTokens += usage.inputTokens
  metrics.outputTokens += usage.outputTokens
  metrics.cacheReadTokens += usage.cacheReadTokens ?? 0
}
// The provider and OpenCode subprocess only receive a placeholder or loopback
// relay token. Attach the real credential after validating each remote dispatch.
const fetcher: typeof fetch = async (url, init) => {
  const body = JSON.parse(String(init?.body))
  assert.equal(String(url), baseUrl + '/chat/completions')
  assert(body.model === model && body.max_tokens >= 1 && body.max_tokens <= maxOutputTokens)
  const wire = JSON.stringify({ ...body, thinking: { type:'disabled' } })
  const size = Buffer.byteLength(wire)
  assert(metrics.calls < modelLimit && size <= 96 * 1024)
  assert((!key || !wire.includes(key)) && !wire.includes(os.homedir() + '/') && !inspectHighConfidenceOutboundSecrets(wire).matchCount)
  metrics.calls++
  metrics.requestBytes += size
  // Keep the real adapter, capability checks and request format for replay.
  // Intercept before the network boundary. A key can exist only in paid mode.
  if (replay) {
    const response = deliveryFixtureResponse(activeArm, metrics.stage, body, fixed, errors ? files[file] : undefined, linked ? nextPalette : undefined, repairTargets)
    metrics.status = response.status
    return response
  }
  assert(flag === '--deepseek' && key)
  const response = await fetch(url, { method:'POST', body:wire, redirect:'error',
    headers:{ 'content-type':'application/json', authorization:'Bearer ' + key },
    signal: AbortSignal.any([AbortSignal.timeout(45000), ...(init?.signal ? [init.signal] : [])]) })
  metrics.status = response.status
  return response
}
function agent() {
  return createOpenAiCompatibleAgentProvider({
    id:'deepseek', model, baseUrl, apiKey:'host-placeholder', fetcher,
    thinking:{ mode:'disabled' }, reviewOutputLimit:maxOutputTokens, structuredRequestTimeoutMs:45000,
  })
}

async function setup(root: string) {
  const cwd = path.join(root, 'repo')
  await mkdir(cwd)
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(cwd, name)
    await mkdir(path.dirname(target), { recursive:true })
    await writeFile(target, content)
  }
  const git = (...args:string[]) => execFileSync('git', args, {cwd,encoding:'utf8'})
  git('init','-q')
  git('add','-f','.')
  git('-c','user.name=fixture','-c','user.email=test@example.invalid','commit','-qm','blue')
  return { cwd, baseCommitSha:git('rev-parse','HEAD').trim(), check:await savedCheck(root), git }
}

async function v2(root: string) {
  const { cwd, check } = await setup(root)
  const store = await createLocalStore({dbPath:path.join(root,'local.sqlite')})
  try {
    const now = new Date().toISOString()
    const run: WorkflowRun = { id:'flow',version:1,title:objective,request:objective,projectId:'project',creatorId:'tester',
      status:'building',currentNodeId:'build',branchName:'devflow/replay',createdAt:now,updatedAt:now,edges:[],
      nodes:[{ id:'build',stage:'build',kind:'task',status:'running',title:'Edit',subtitle:objective,ownerId:'tester',retryCount:0,artifactIds:[] }] }
    await store.upsertProject({id:run.projectId,name:'fixture',path:cwd,packageManager:'npm',testCommand:'npm test',createdAt:now,updatedAt:now})
    await store.saveRun(run)
    const provider = createAgentProviderNativeCodingV2DecisionProvider(agent())
    const executor = createNativeCodingExecutorV2({store,configVersion:1,runSavedTest:check,decisionProvider:{
      ...provider, async complete(input) {
        metrics.stage = input.phase
        metrics.implementationCalls++
        const result = await provider.complete({ ...input, maxOutputTokens })
        meter(result.usage)
        // V2 proposes typed decisions rather than making model tool calls.
        metrics.trace.push(input.phase)
        if (Array.isArray(result.value.files)) metrics.proposedReads = (metrics.proposedReads ?? 0) + result.value.files.length
        if (Array.isArray(result.value.changes)) metrics.proposedEdits = (metrics.proposedEdits ?? 0) + result.value.changes.length
        return result
      },
    }})
    const runtime = createCodingRuntime({ store, executor, worktreeRoot:path.join(root,'worktrees'), runTestCommand:check,
      budgetGuard:async () => ({status:'allowed',blocksRun:false,currentSpendUsd:0,projectedCostUsd:0,reason:'Bounded lab'}) })
    const { codingRun } = await runtime.runCodingAgent({runId:run.id,nodeId:'build',projectId:run.projectId,requestedBy:run.creatorId,userInstruction:objective})
    metrics.stage = 'scope'
    const [permission] = await store.listCodingPermissionRequests(codingRun.id)
    const [changes] = await store.listCodingChangeSets(codingRun.id)
    assert(permission?.origin === 'coding_executor' && changes?.changes.length === 1 && changes.changes[0]?.path === file)
    let projected = files[file]
    for (const item of changes.changes[0].replacements) projected = projected.replace(item.oldText, () => item.newText)
    assert(projected === fixed)
    metrics.stage = 'verify'
    await runtime.replyCodingPermission({requestId:permission.id,codingRunId:codingRun.id,decidedBy:run.creatorId,decision:'approved',comment:'Exact fixture change.'})
    assert((await store.listCodingAgentRuns(run.id))[0]?.status === 'completed')
    return (await store.listTestEvidence(run.id))[0]?.execution?.acceptance
  } finally { await store.close() }
}

async function native(mode: 'fast' | 'agent' | 'auto' | 'v3') {
  const raw = agent()
  const complete: NonNullable<typeof raw.completeNativeConversation> = async input => {
    const author = input.nativeOperation?.purpose === 'coding-acceptance-plan'
    metrics.stage = author ? 'independent-author' : 'implementation'
    // Keep the original constrained V3 arm for historical comparisons. New
    // modes use the actual product tool set, including the strategy controls.
    const tools = mode === 'v3' ? input.tools.filter(t => ['read_file','write_file','apply_patch','propose_changeset','submit_independent_checks'].includes(t.function.name)) : input.tools
    if (author) metrics.acceptanceCalls++
    else metrics.implementationCalls++
    const result = await raw.completeNativeConversation!({ ...input, tools, maxOutputTokens })
    meter(result.usage)
    metrics.toolRequests = (metrics.toolRequests ?? 0) + (result.kind === 'tools' ? result.toolCalls.length : 0)
    if (author && result.kind === 'tools') {
      const source = JSON.parse(input.messages[0]!.content!).source
      const ids = new Set(source.criteria.map((c:{id:string}) => c.id))
      try {
        const entries: Array<Record<string,unknown>> = JSON.parse(result.toolCalls[0]!.function.arguments).checks
        metrics.planCoverage.push({ required:ids.size,submitted:entries.length,
          unknown:entries.filter(row => !ids.has(row.criterionId)).length,
          extraFields:entries.some(row => Object.keys(row).some(k => !['criterionId','body'].includes(k))) })
      } catch { metrics.trace.push('invalid_check_arguments') }
    }
    metrics.trace.push(result.kind === 'tools' ? result.toolCalls.map(c => tools.find(t => t.function.name === c.function.name)?.function.name ?? 'invalid').join(',') : result.kind)
    return result
  }
  const fixture = await codingHarnessFixture(complete, 'npm test',
    { ...raw, resolveRequestPolicy: input => raw.resolveRequestPolicy!({ ...input, maxOutputTokens }) }, complete,
    { mode:mode === 'v3' ? 'agent' : mode, containerImage:image, userInstruction:objective, omitSampleSource:true, baselineFiles:files, taskTokens:100000 })
  try {
    await fixture.authorize({profile:'container'})
    const sessionId = (await fixture.get()).snapshot.sessionId
    for (let attempt = 0; attempt < 3; attempt++) {
      // A failed approval can already have scheduled a repair. Wait for the
      // next checkpoint before judging the task, including a pause or refusal.
      await fixture.executor.settled('coding')
      const view = (await fixture.get()).snapshot
      assert.equal(view.sessionId, sessionId)
      metrics.policy = view.policy
      metrics.steps = view.steps
      metrics.pause = view.pauseReason && /^[a-z_]{1,60}$/u.test(view.pauseReason) ? view.pauseReason : ''
      metrics.stage = 'scope:' + view.status
      const count = linked ? 2 : 1
      assert(view.status === 'review' && view.revision?.files.length === count && view.revisionPage?.total === count)
      assert(!metrics.approvals.some(a => a.revision === view.revision!.digest))
      const edit = view.revision.files.find(item => item.path === file)
      assert(edit?.beforeHash === codingDigest(files[file]) && edit.afterHash === codingDigest(repairTargets?.[attempt] ?? fixed))
      if (linked) {
        const other = view.revision.files.find(item => item.path === 'palette.cjs')
        assert(other?.beforeHash === codingDigest(palette) && other.afterHash === codingDigest(nextPalette))
        if (mode === 'auto') assert(view.policy?.escalation && view.policy.strategy === 'agent')
      }
      metrics.stage = 'verify'
      const result = await fixture.executor.harness!.command({protocolVersion:2,type:'approve',codingRunId:'coding',commandId:'approve-fixture-' + attempt,
        expectedVersion:view.version, objectiveVersion:view.objectiveVersion, revisionDigest:view.revision.digest,
        confirmedCriteria:view.acceptance?.map(item => item.id) ?? []},async () => {})
      const latest = (await fixture.store.getNativeCodingSession(sessionId))?.deliveryEvidence.at(-1)
      assert(latest?.revisionDigest === view.revision.digest)
      const independent = latest.result?.independentVerification
      metrics.approvals.push({ revision:latest.revisionDigest, status:latest.status,
        ...(independent && { independent:independent.status, checkDigest:independent.planDigest, failedCriteria:independent.failedCriteria.length }),
        ...(latest.result?.execution?.acceptance && { acceptance:latest.result.execution.acceptance.status }) })
      if (result.snapshot.status === 'completed') {
        assert(await readFile(path.join(fixture.delivery,file),'utf8') === fixed)
        if (linked) assert(await readFile(path.join(fixture.delivery,'palette.cjs'),'utf8') === nextPalette)
        return result.completion?.testEvidence?.execution?.acceptance
      }
      metrics.stage = 'verify:' + result.snapshot.status
      assert.equal(latest.status, 'test_failed')
      assert.equal(await readFile(path.join(fixture.delivery,file),'utf8'), files[file])
      if (linked) assert.equal(await readFile(path.join(fixture.delivery,'palette.cjs'),'utf8'), palette)
    }
    throw new Error('No accepted revision within the task repair limit')
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, {recursive:true,force:true,maxRetries:3})
  }
}

async function opencode(root: string) {
  const { cwd:directory, check, baseCommitSha, git } = await setup(root)
  const binaryPath = process.env.DEVFLOW_OPENCODE_BIN || 'opencode'
  metrics.version = execFileSync(binaryPath, ['--version'], {encoding:'utf8',timeout:10000}).trim()
  assert(/^\d+\.\d+\.\d+$/u.test(metrics.version))
  const providerID = 'lab-provider'
  const rules: OpencodePermissionRule[] = [
    { permission:'*',pattern:'*',action:'deny' },
    ...['read','edit','write'].map(permission => ({ permission,pattern:file,action:'allow' as const })),
  ]
  const manager = createOpencodeProcessManager()
  let reserved = 0
  // A single request can persist several settlement states.
  const settled = new Set<string>()
  const proxy = await createGovernedOpencodeProxy({ projectId:'lab', fetcher, maxOutputTokens,
    binding:{providerId:providerID,modelId:model,apiKey:'host-placeholder',baseUrl,fingerprint:'fixture'},
    resolveOperation:async () => ({ id:'delivery-lab',version:'a'.repeat(64),purpose:'native-tool' }),
    governance:{
      reserve:async () => {
        const allowed = ++reserved <= modelLimit
        return { accepted:allowed,decision:{status:'allowed',blocksRun:!allowed,currentSpendUsd:0,projectedCostUsd:0,reason:'Bounded lab'} }
      },
      persist:async record => { settled.add(record.id) }, settle:async () => {}, pending:async () => [],
    },
  })
  try {
    const env = { PATH:process.env.PATH, ...isolatedOpencodeProfileEnv(root, { isolateHome:true }), ...opencodeProviderBindingEnv(proxy.binding) }
    const policy = { owner:'lab',providerID,modelID:model,maxTasks:1,maxToolTurns:10,maxModelCalls:modelLimit,parentRules:rules,childRules:rules }
    metrics.stage = 'startup'
    const server = await manager.ensure({projectId:'lab',binaryPath,env,profile:'coding',taskPolicy:policy})
    const common = { directory,baseUrl:server.baseUrl,fetcher:server.fetcher!,agent:'devflow-coding' }
    const session = await createOpencodeSession({ ...common, title:'CLI example', model:{providerID,id:model},permissionRules:rules,
      metadata:{ devflow:{owner:policy.owner,codingRunId:'lab-run',workspaceId:'lab-workspace'} } })
    metrics.stage = 'implementation'
    try {
      await sendOpencodeMessage({ ...common,sessionId:session.id,model:{providerID,modelID:model},text:objective,signal:AbortSignal.timeout(90000) })
      const messages = await listOpencodeMessages({ ...common, sessionId:session.id, signal:AbortSignal.timeout(5000) })
      for (const message of messages) {
        if (message.info.role !== 'assistant') continue
        for (const part of message.parts) {
          if (!part || typeof part !== 'object' || !('type' in part) || part.type !== 'tool') continue
          const name = 'tool' in part && typeof part.tool === 'string' ? part.tool : ''
          // Never emit free text, project details, arguments or results in a lab trace.
          metrics.trace.push(['read','edit','write','apply_patch'].includes(name) ? name : 'other')
        }
      }
      metrics.toolRequests = metrics.trace.length
    } finally {
      const usage = proxy.usageAfter(0)
      meter(usage)
      if (metrics.reported && !usage?.missingUsageCount) metrics.reported = settled.size
    }
    await manager.stopAll()
    metrics.stage = 'scope'
    assert(git('status','--porcelain','--untracked-files=all').trim() === 'M color.cjs')
    assert(await readFile(path.join(directory,file),'utf8') === fixed)
    metrics.stage = 'verify'
    const result = await check({cwd:directory,command:'npm test',baseCommitSha,timeoutMs:60000})
    assert(result.status === 'passed')
    return result.execution?.acceptance
  } finally {
    await manager.stopAll()
    await proxy.close()
  }
}

let reference: string | undefined
for (const arm of only ? [only] : arms) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'df-delivery-lab-'))
  metrics = empty()
  activeArm = arm
  const started = performance.now()
  let receipt: AcceptanceReceipt | undefined
  let ok = false
  try {
    assert(arm === 'v2' || arm === 'v3' || arm === 'opencode' || arm === 'fast' || arm === 'agent' || arm === 'auto')
    receipt = await (arm === 'v2' ? v2(root) : arm === 'opencode' ? opencode(root) : native(arm))
    assert(receipt?.status === 'passed')
    assert.deepEqual(receipt.cases.map(test => [test.id, test.baseline, test.candidate]),
      (errors ? ['AC1.1','AC2.1','AC2.2','AC3.1','AC3.2'] : ['AC1.1','AC2.1','AC3.1']).map(id => [id,'matched','passed']))
    const fingerprint = [receipt.planDigest, receipt.baselineDigest, receipt.candidateDigest].join('.')
    reference ??= fingerprint
    assert.equal(fingerprint, reference)
    assert(metrics.calls > 0 && metrics.reported === metrics.calls)
    if (replay) {
      if (arm === 'v2') assert(metrics.proposedReads === 1 && metrics.proposedEdits === 1 && metrics.toolRequests === null)
      if (repair) {
        assert(metrics.policy?.escalation?.reason === 'repair_limit' && metrics.policy.strategy === 'agent')
        assert.deepEqual(metrics.approvals.map(a => a.independent), ['failed','failed','passed'])
        assert(!metrics.pause && metrics.approvals.every(a => a.acceptance === 'passed' && a.checkDigest))
        assert.equal(new Set(metrics.approvals.map(a => a.checkDigest)).size, 1)
      }
      const trace = repair ? ['submit_independent_checks', 'read_file','write_file','read_file','write_file','read_file','write_file','propose_changeset']
        : arm === 'v2' ? ['analysis','initial'] : arm === 'opencode' ? ['read','edit'] : [
        'submit_independent_checks', 'read_file',
        ...(linked ? [...(arm === 'auto' ? ['request_agent'] : []), 'read_file', 'write_file'] : []),
        'write_file', ...(linked || arm === 'v3' || arm === 'agent' ? ['propose_changeset'] : []),
      ]
      if (arm !== 'v2') assert.equal(metrics.toolRequests, trace.length)
      assert.deepEqual(metrics.trace, trace)
    }
    ok = true
  } catch (error) {
    // Never print the provider payload, prompt, code, headers or subprocess environment.
    const kind = error instanceof Error ? error.name : 'error'
    console.error(JSON.stringify({arm, kind: /^[A-Za-z]+$/u.test(kind) ? kind : 'error'}))
    process.exitCode = 1
  } finally {
    // Hide synthetic usage to keep replay reports out of cost comparisons.
    const { inputTokens, cacheReadTokens, outputTokens, ...trace } = metrics
    console.log(JSON.stringify({
      arm, scenario:repair ? 'repair' : linked ? 'linked' : errors ? 'errors' : 'color', provider:replay ? 'fixture' : 'deepseek', model:replay ? 'synthetic' : model, ok, ...trace,
      ...(!replay && { inputTokens, cacheReadTokens, outputTokens }),
      elapsedMs: Math.round(performance.now() - started), receipt,
    }))
    await rm(root,{recursive:true,force:true,maxRetries:3})
  }
}
