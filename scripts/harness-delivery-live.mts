/** Replay fixtures or explicitly opt into paid calls on bounded public or synthetic inputs.
 * Only exact CLI fixtures and the two frozen offline repair variants are approved.
 * Issue proposals stop before approval,
 * and their behavior is measured in a separate offline Docker judge.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  acceptancePlanPath, codingTestGuidance, createOpenAiCompatibleAgentProvider, settleCodingRuntimeCost, inspectHighConfidenceOutboundSecrets, parseOpenAiCompatibleProviderUsage,
  type AcceptanceReceipt, type AgentProviderUsage, type WorkflowRun,
} from '../packages/shared/src/index.ts'
import { mutateNativeCodingSession } from '../apps/desktop/electron/native-coding-session.ts'
import { trialNativeProvider, issueLimits, fixtureLimits, checkTrialDispatch, searchOutcomes } from './harness-trial-budget.mts'
import { codingTestInputUpdate } from '../apps/desktop/electron/coding-test-inputs.ts'
import { codingDigest, CodingCandidateWorkspace } from '../apps/desktop/electron/coding-candidate-workspace.ts'
import { createCodingRuntime } from '../apps/desktop/electron/coding-runtime.ts'
import { createLocalStore } from '../apps/desktop/electron/local-store.ts'
import { codingHarnessFixture } from '../apps/desktop/electron/native-coding-test-fixture.ts'
import { createNativeCodingExecutorV2, createAgentProviderNativeCodingV2DecisionProvider } from '../apps/desktop/electron/native-coding-executor-v2.ts'
import { createOpencodeProcessManager } from '../apps/desktop/electron/opencode-process.ts'
import { isolatedOpencodeProfileEnv } from '../apps/desktop/electron/opencode-profile-isolation.ts'
import { opencodeProviderBindingEnv } from '../apps/desktop/electron/opencode-provider-binding.ts'
import { OpencodeMessageResponseError, createOpencodeSession, listOpencodeMessages, sendOpencodeMessage, type OpencodePermissionRule } from '../apps/desktop/electron/opencode-http-adapter.ts'
import { createGovernedOpencodeProxy } from '../apps/desktop/electron/governed-opencode-proxy.ts'
import { deliveryFixtureResponse } from './harness-delivery-replay.ts'
import { issueControls, issueEvidence, issueReplay, readEdits, repairRequest, runTracedSession } from './harness-issue.ts'
import { applyEdits, issueWorkload, scenarios, type IssueFiles } from './issue-workloads.ts'
import { currentIndependentChecks } from '../apps/desktop/electron/native-coding-independent-verification.ts'
import { studioWorkload } from './studio-cases/catalog.ts'
import { studioBaseline,measurePrivatePlan,preserveForReview } from './studio-cases/evidence.ts'
import { nativeObservation, openObservation, summarizeTools, type ToolObservation } from './benchmark/instrument.ts'
import { benchmarkWorkload, freezeSuite } from './benchmark/suite.ts'
import { judgeIssue } from './issue-judge.ts'
import { seed, savedCheck, instruction, errorInstruction } from './harness-delivery-fixture.ts'

const [flag, ...options] = process.argv.slice(2)
const errors = options[0] === '--errors'
const linked = options[0] === '--linked'
const repair = options[0] === '--repair'
const selected = scenarios.find(id=>options[0]==='--issue='+id)
const studio = options[0]?.startsWith('--studio=') ? Number(options[0].slice(9)) : undefined
const benchmark = options[0]?.startsWith('--bench=') ? options[0].slice(8) : undefined
if (benchmark !== undefined) {
  const frozen = JSON.parse(await readFile(new URL('./benchmark/frozen-v1.json',import.meta.url),'utf8'))
  assert.deepEqual(freezeSuite(), frozen)
}
const pro = !!selected && options[1]==='--pro'
const kit = (selected==='filter'||selected==='syntax') && options[pro?2:1]==='--kit'
const [only, ...extra] = options.slice(Number(studio !== undefined || benchmark !== undefined || !!selected || errors || linked || repair)+Number(pro)+Number(kit))
if (studio!==undefined && (flag!=='--deepseek' || !['agent','auto'].includes(only??''))) throw Error('Use --deepseek --studio=issue auto|agent with an authorized key')
if (repair && (flag !== '--fixture' || only !== 'auto')) throw new Error('Use --fixture --repair auto to exercise two known failed revisions offline')
const replay = flag === '--fixture'
const key = flag === '--deepseek' ? process.env.DEEPSEEK_API_KEY : undefined
delete process.env.DEEPSEEK_API_KEY
const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE ?? ''
const arms = ['v2','v3','opencode']
const isNative = (mode: string): mode is 'v3' | 'fast' | 'agent' | 'auto' => ['v3','fast','agent','auto'].includes(mode)
if ((!replay && !key) || (only !== undefined && !arms.includes(only) && !isNative(only)) || extra.length ||
    (linked && !['auto','agent'].includes(only ?? '')))
  throw new Error('Choose --fixture or --deepseek [--errors | --linked | --bench=id | --issue=transport|bank|filter|syntax [--pro] [--kit]] [v2|v3|fast|agent|auto|opencode]. Paid mode needs DEEPSEEK_API_KEY.')
if (!/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/iu.test(image)) throw new Error('Set DEVFLOW_ACCEPTANCE_IMAGE')
const model = pro ? 'deepseek-v4-pro' : 'deepseek-flash', baseUrl = 'https://api.deepseek.com'
const task = studio!==undefined ? studioWorkload(studio) : benchmark !== undefined ? benchmarkWorkload(benchmark) : selected ? await issueWorkload(selected,kit) : undefined
const baseline = await seed(errors)
const palette = "module.exports = { pc: 'Blue' }\n"
const nextPalette = "module.exports = { desktop: 'Green' }\n"
const example = linked ? { ...baseline.files, 'palette.cjs': palette,
  [acceptancePlanPath]: JSON.stringify({ ...JSON.parse(baseline.files[acceptancePlanPath]), files: ['color.cjs', 'palette.cjs'] }),
  'color.cjs': baseline.files['color.cjs'].replace("'Blue'", "require('./palette.cjs').pc") } : baseline.files
let files: IssueFiles = task?.files ?? example
const fixed = linked ? example['color.cjs'].replace('.pc', '.desktop') : baseline.fixed
// Both near misses satisfy the public CLI contract while violating the exact
// source assertion. The checker and expected final bytes stay frozen.
const repairTargets = repair ? [fixed.replace("desktop = 'Green'", "desktop='Green'"),
  fixed.replace("desktop = 'Green'", 'desktop = "Green"'), fixed] : undefined
let candidate:IssueFiles|undefined
let round=0
const file = 'color.cjs'
const {output:maxOutputTokens, calls:modelLimit, perRequest} = task ? issueLimits : fixtureLimits
const baseObjective = (task?.objective ?? (linked ? 'In color.cjs and palette.cjs rename the pc property to desktop everywhere and set its value to Green. Preserve the Blue fallback, formatting and every other byte.' : errors ? errorInstruction : instruction)) + ' Use the minimal edit. Do not run commands, create files or delegate. The host runs all checks.'
let objective = baseObjective
let previousBytes = 0
type Preflight = { measured:number; fullTools:number; hint:boolean }
const pendingNative = new Map<string,Preflight>()
const empty = () => ({ searches: undefined as ReturnType<typeof searchOutcomes>[]|undefined, preflight: undefined as Preflight[]|undefined, evidenceViews:undefined as ReturnType<typeof issueEvidence>[] | undefined, readOnlyBindings:0, kitReferenced:false, folds:0, blocked:'', maxWireBytes:0, awaitingTestApproval:false, manifestPaths:undefined as number|undefined, includesTarget:undefined as boolean|undefined, selectedTarget:undefined as boolean|undefined, toolRequests:null as number | null, proposedReads:undefined as number | undefined, proposedEdits:undefined as number | undefined, calls:0, reported:0, requestBytes:0, inputTokens:0, outputTokens:0, cacheReadTokens:0,
  policy:undefined as import('../packages/shared/src/index.ts').NativeCodingPolicy | undefined, implementationCalls:0, acceptanceCalls:0,
  baselinePreflight: [] as Array<{ status:string; fail:number; pass:number }>,
  approvals:[] as { revision:string; status:string; independent?:string; acceptance?:string; checkDigest?:string; failedCriteria?:number }[],
  planCoverage:[] as { required:number; submitted:number; unknown:number; extraFields:boolean }[], stage:'setup', status:0, steps:undefined as number | undefined, version:'', trace:[] as string[], pause:'' })
let reviewPlan: ReturnType<typeof currentIndependentChecks>
const privateChecks:Awaited<ReturnType<typeof measurePrivatePlan>>[]=[]
const reviewCopies:string[]=[]
let readings:ToolObservation[]=[]
let priced=0, usd=0
let metrics = empty()
let activeArm = ''
const pendingUsage: Promise<void>[]=[]
function meter(usage?: AgentProviderUsage, remote=false) {
  if (task && !replay && !remote) return
  if (usage?.inputTokens === undefined || usage.outputTokens === undefined || usage.usageCompleteness === 'partial') return
  if (remote && task && !replay) {
    const amount=settleCodingRuntimeCost({providerId:'deepseek',model,usage,runId:'delivery',nodeId:'build',projectId:'lab',userId:'lab',timestamp:new Date().toISOString()})
    if (typeof amount.costUsd==='number') {
      priced++
      usd+=amount.costUsd
    }
  }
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
  if (activeArm === 'opencode') assert.equal(body.thinking?.type, 'disabled', 'OpenCode must disable thinking before budget admission')
  const wire = activeArm === 'opencode' ? String(init?.body) : JSON.stringify({ ...body, thinking: { type:'disabled' } })
  const size = Buffer.byteLength(wire)
  const preflight = isNative(activeArm) ? pendingNative.get(codingDigest(wire)) : undefined
  if (isNative(activeArm) && !preflight) {
    metrics.blocked='projection-mismatch'
    checkTrialDispatch(metrics.blocked)
  }
  if (metrics.calls>=modelLimit) metrics.blocked='model-call-cap'
  else if (size>perRequest || (task && metrics.requestBytes+size>issueLimits.bytes)) metrics.blocked='wire-cap'
  else if ((key && wire.includes(key)) || wire.includes(os.homedir()+'/') || inspectHighConfidenceOutboundSecrets(wire).matchCount)
    metrics.blocked='outbound-review'
  checkTrialDispatch(metrics.blocked)
  metrics.maxWireBytes=Math.max(metrics.maxWireBytes,size)
  if (task && preflight) (metrics.preflight ??= []).push(preflight)
  if (task?.edits.length && isNative(activeArm) && metrics.stage==='implementation') (metrics.evidenceViews ??= []).push(issueEvidence(task,body.messages))
  metrics.calls++
  metrics.requestBytes += size
  previousBytes = size
  // Keep the real adapter, capability checks and request format for replay.
  // Intercept before the network boundary. A key can exist only in paid mode.
  if (replay) {
    const response = task ? issueReplay(task,files,round,activeArm,metrics.stage,body) : deliveryFixtureResponse(activeArm, metrics.stage, body, fixed, errors ? files[file] : undefined, linked ? nextPalette : undefined, repairTargets)
    metrics.status = response.status
    return response
  }
  assert(flag === '--deepseek' && key)
  const response = await fetch(url, { method:'POST', body:wire, redirect:'error',
    headers:{ 'content-type':'application/json', authorization:'Bearer ' + key },
    signal: AbortSignal.any([AbortSignal.timeout(45000), ...(init?.signal ? [init.signal] : [])]) })
  metrics.status = response.status
  // Count HTTP attempts, including retries rejected by a higher-level
  // tool parser. Missing usage stays visible and prevents a paid success.
  if (task && response.ok) pendingUsage.push(response.clone().text().then(text=>{
    const chunks=body.stream ? text.split(/\r?\n/u).filter(row=>row.startsWith('data:') && !row.includes('[DONE]')).map(row=>row.slice(5)) : [text]
    for (const chunk of chunks.reverse()) {
      const value=JSON.parse(chunk)
      if (!value.usage) continue
      meter(parseOpenAiCompatibleProviderUsage(value.usage,{model,baseUrl}),true)
      break
    }
  }).catch(()=>{}))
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
        if (task) {
          const prompt=JSON.parse(input.userPrompt)
          if (input.phase==='analysis') {
            metrics.manifestPaths=prompt.repositoryManifest.length
            metrics.includesTarget=prompt.repositoryManifest.includes(task.allowed[0])
          } else if (input.phase==='initial') {
            metrics.selectedTarget=prompt.allowedPaths.includes(task.allowed[0])
            metrics.readOnlyBindings += prompt.readOnlyCalls?.filter((row:{ argumentBinding?:unknown })=>row.argumentBinding).length ?? 0
          }
        }
        const result = await provider.complete({ ...input, maxOutputTokens })
        meter(result.usage)
        // V2 proposes typed decisions rather than making model tool calls.
        metrics.trace.push(input.phase)
        if (task && input.phase==='initial') {
          for (const key of ['stateVersion','summary','changes']) if (!Object.hasOwn(result.value,key)) metrics.trace.push('missing_'+key)
        }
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
    if (task) {
      assert(permission?.origin === 'coding_executor' && changes?.changes.length)
      candidate = applyEdits(files,changes.changes.flatMap(edit=>edit.replacements.map(item=>
        ({path:edit.path,before:item.oldText,after:item.newText}))))
      return
    }
    assert(permission?.origin === 'coding_executor' && changes?.changes.length === 1 && changes.changes[0]?.path === file)
    let projected = files[file]!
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
  const projected = trialNativeProvider(raw,task ? () => ({calls:metrics.calls,requestBytes:metrics.requestBytes,previousBytes}) : undefined, mode === 'v3' ? 'historic' : 'product')
  const complete: NonNullable<typeof raw.completeNativeConversation> = async input => {
    const author = input.nativeOperation?.purpose === 'coding-acceptance-plan'
    metrics.stage = author ? 'independent-author' : 'implementation'
    if (author) metrics.acceptanceCalls++
    else metrics.implementationCalls++
    const serialized = projected.serializeNativeRequest!(input)
    const nativeDigest = input.nativeOperation?.version
    assert(nativeDigest && nativeDigest===codingDigest(serialized))
    const {tools} = JSON.parse(serialized) as Pick<typeof input,'tools'>
    if (input.nativeOperation?.purpose==='coding-compaction') assert(tools.some(tool=>tool.function.name==='compact_context'))
    pendingNative.set(nativeDigest,{
      measured: Buffer.byteLength(serialized), fullTools: Buffer.byteLength(raw.serializeNativeRequest!(input)),
      hint: !author && input.nativeOperation?.purpose==='coding' && (input.messages.at(-1)?.content?.includes(
        '"dispatchRemaining":{"calls":'+(modelLimit-metrics.calls)+',"bytes":'+(issueLimits.bytes-metrics.requestBytes)+','
      ) ?? false),
    })
    const result = await projected.completeNativeConversation!(input).finally(()=>pendingNative.delete(nativeDigest))
    meter(result.usage)
    metrics.toolRequests = (metrics.toolRequests ?? 0) + (result.kind === 'tools' ? result.toolCalls.length : 0)
    if (author && result.kind === 'tools') {
      const source = JSON.parse(input.messages[0]!.content!).source
      const ids = new Set(source.criteria.map((c:{id:string}) => c.id))
      try {
        const entries: Array<Record<string,unknown>> = JSON.parse(result.toolCalls[0]!.function.arguments).checks
        metrics.planCoverage.push({ required:ids.size,submitted:entries.length,
          unknown:entries.filter(row => !ids.has(row.criterionId)).length,
          extraFields:entries.some(row => Object.keys(row).some(k => !['criterionId','body',...(source.nodeBaseline ? ['baselineExpectation'] : [])].includes(k))) })
      } catch { metrics.trace.push('invalid_check_arguments') }
    }
    metrics.trace.push(result.kind === 'tools' ? result.toolCalls.map(c => tools.find(t => t.function.name === c.function.name)?.function.name ?? 'invalid').join(',') : result.kind)
    return result
  }
  const fixture = await codingHarnessFixture(complete, 'npm test',
    projected, complete,
    { ...((benchmark||studio) && {onReceipt:(item:import('../apps/desktop/electron/native-coding-session.ts').CodingToolReceipt)=>readings.push(nativeObservation(item,Date.now()))}),
      mode:mode === 'v3' ? 'agent' : mode, containerImage:image, userInstruction:objective, omitSampleSource:true, baselineFiles:files, taskTokens:task?200000:100000 })
  try {
    // A fresh repair run inherits only the remaining calls. The transport
    // counts retries and enforces the aggregate limit across both workspaces.
    await mutateNativeCodingSession(fixture.store,'native-coding',session=>{
      assert(session.status==='waiting_permission' && session.steps===0 && metrics.calls<modelLimit)
      session.limits.maxSteps=Math.min(session.limits.maxSteps,modelLimit-metrics.calls)
      session.limits.batchSteps=Math.min(session.limits.batchSteps,session.limits.maxSteps)
    })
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
      metrics.folds += (await fixture.store.getNativeCodingSession(sessionId))?.compactions.length ?? 0
      if (task) metrics.trace.push('stop:' + view.status)
      if (task) {
        const session=await fixture.store.getNativeCodingSession('native-coding')
        if (session) (metrics.searches ??= []).push(searchOutcomes(session.transcript))
        if(task.studio) for(const draft of session?.independentVerification?.drafts ?? []) {
          if(draft.plan?.nodeBaseline && draft.preflightStatus) metrics.baselinePreflight.push({status:draft.preflightStatus,
            fail:draft.plan.checks.filter(c=>c.baselineExpectation==='fail').length,pass:draft.plan.checks.filter(c=>c.baselineExpectation==='pass').length})
        }
        const workspace=session?.binding?.workspaceRoot
        assert(workspace && workspace.startsWith(fixture.root+path.sep))
        if (view.status==='waiting_permission') {
          // Existing test inputs need human approval. Score only the staged
          // bytes, without granting permission or touching the delivery tree.
          const pending=session.permissions.at(-1)
          assert(pending?.kind==='test_inputs' && pending.decision==='pending')
          const tree=await CodingCandidateWorkspace.open(workspace)
          const target=await tree.inspect()
          const base=tree.identity.base
          const value=codingTestInputUpdate(base,target)
          assert(value && pending.digest===codingDigest(JSON.stringify({kind:'test_inputs',value})))
          assert(target.files.length===base.files.length)
          const previous=new Map(base.files.map(item=>[item.path,item]))
          const edits=target.files.flatMap(item=>{
            const before=previous.get(item.path)
            assert(before && before.mode===item.mode)
            return before.hash===item.hash?[]:[{path:item.path,beforeHash:before.hash,afterHash:item.hash}]
          })
          metrics.awaitingTestApproval=true
          candidate=await readEdits(tree.candidatePath,files,task.allowed,edits)
          return
        }
        if(task.studio && view.status==='review') {
          if(!view.revision || view.revision.files.length!==view.revisionPage?.total)metrics.blocked='review-page'
          else if(!view.revision.files.length)metrics.blocked='review-empty'
          else if(view.revision.files.some(f=>!task.allowed.includes(f.path)))metrics.blocked='review-scope'
          else if(view.revision.files.some(f=>f.beforeHash!==codingDigest(files[f.path]!)))metrics.blocked='review-base'
        }
        assert(view.status==='review' && view.revision && view.revision.files.length===view.revisionPage?.total)
        candidate=await readEdits(path.join(workspace,'candidate'),files,task.allowed,view.revision.files)
        if(task.studio){
          reviewPlan=currentIndependentChecks(session)
          privateChecks.push(await measurePrivatePlan(reviewPlan,files,candidate,image)
            .catch(()=>({baseline:'unavailable',candidate:'unavailable'})))
        }
        return
      }
      const count = linked ? 2 : 1
      assert(view.status === 'review' && view.revision?.files.length === count && view.revisionPage?.total === count)
      assert(!metrics.approvals.some(a => a.revision === view.revision!.digest))
      const edit = view.revision.files.find(item => item.path === file)
      assert(edit?.beforeHash === codingDigest(files[file]!) && edit.afterHash === codingDigest(repairTargets?.[attempt] ?? fixed))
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
    ...(task ? [
      ...['read','grep','glob'].map(permission=>({permission,pattern:'*',action:'allow' as const})),
      ...['edit','write'].flatMap(permission=>(task.id==='transport'||task.id==='bank'?['*.ts']:['src/*.js','test/*.js'])
        .map(pattern=>({permission,pattern,action:'allow' as const}))),
      {permission:'read',pattern:'.git/*',action:'deny' as const},
    ] : ['read','edit','write'].map(permission => ({ permission,pattern:file,action:'allow' as const }))),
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
    const env: NodeJS.ProcessEnv = { PATH:process.env.PATH, ...isolatedOpencodeProfileEnv(root, { isolateHome:true }), ...opencodeProviderBindingEnv(proxy.binding) }
    // Bind this fixture's thinking mode before the relay measures the upstream body.
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!)
    config.provider[providerID].models[model].options = { thinking: { type: 'disabled' } }
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
    const policy = { owner:'lab',providerID,modelID:model,maxTasks:1,maxToolTurns:modelLimit,maxModelCalls:modelLimit,parentRules:rules,childRules:rules }
    metrics.stage = 'startup'
    const server = await manager.ensure({projectId:'lab',binaryPath,env,profile:'coding',taskPolicy:policy})
    const common = { directory,baseUrl:server.baseUrl,fetcher:server.fetcher!,agent:'devflow-coding' }
    const session = await createOpencodeSession({ ...common, title:task?'Repair a reported regression':'CLI example', model:{providerID,id:model},permissionRules:rules,
      metadata:{ devflow:{owner:policy.owner,codingRunId:'lab-run',workspaceId:'lab-workspace'} } })
    metrics.stage = 'implementation'
    try {
      await runTracedSession(
        () => sendOpencodeMessage({ ...common, sessionId:session.id, model:{providerID,modelID:model},
          text:[objective,...codingTestGuidance(objective)].join('\n'),signal:AbortSignal.timeout(task?210000:90000) }),
        () => listOpencodeMessages({ ...common, sessionId:session.id, signal:AbortSignal.timeout(5000) }),
        metrics.trace,
        part=>readings.push(openObservation(part)),
      )
    } finally {
      metrics.toolRequests = metrics.trace.filter(item=>item!=='blind-repair').length
      const usage = proxy.usageAfter(0)
      meter(usage)
      if ((!task||replay) && metrics.reported && !usage?.missingUsageCount) metrics.reported += settled.size - 1
    }
    await manager.stopAll()
    metrics.stage = 'scope'
    if (task) {
      const changes=git('status','--porcelain','-z','--untracked-files=all').split('\0').filter(Boolean)
      const edits=changes.map(line=>{assert(line.startsWith(' M '));return {path:line.slice(3)}})
      candidate=await readEdits(directory,files,task.allowed,edits)
      return
    }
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

async function propose(arm:string,root:string) {
  candidate=undefined
  const receipt=await (arm==='v2'?v2(root):isNative(arm)?native(arm):opencode(root))
  return {receipt,proposal:candidate as IssueFiles|undefined}
}
const controls = task?.studio ? await studioBaseline(task) : task ? await issueControls(task) : undefined
let reference: string | undefined
for (const arm of only ? [only] : arms) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'df-delivery-lab-'))
  metrics = empty()
  readings=[]
  priced=0
  usd=0
  let firstCandidateMs:number|null=null
  const clockStart=Date.now()
  previousBytes = 0
  pendingNative.clear()
  activeArm = arm
  const started = performance.now()
  let receipt: AcceptanceReceipt | undefined
  let ok = false
  const assessments:Array<{hash:string;passed:string[];failed:string[];calls:number;changed:number;diagnostic:{kind:string;locations:string[]}|undefined}>=[]
  try {
    if (task) {
      files=task.files
      objective=baseObjective
      for (round=0;round<2;round++) {
        const working=path.join(root,String(round))
        await mkdir(working)
        reviewPlan=undefined
        const {proposal}=await propose(arm,working)
        assert(proposal)
        metrics.stage='scope-check'
        if (Object.keys(proposal).some(name=>!task.allowed.includes(name) && files[name]!==proposal[name])) {
          metrics.blocked='out-of-scope'
          throw new Error('Unexpected write location')
        }
        if (Object.keys(files).some(name=>files[name]!==proposal[name]))
          firstCandidateMs ??= Date.now()-clockStart
        metrics.stage='judge'
        const {hash,passed,failed,diagnostic}=await judgeIssue(task,proposal)
        if (task.studio) reviewCopies.push(await preserveForReview(task,proposal,round,reviewPlan))
        if (kit) metrics.kitReferenced=Boolean(proposal['test/remaining.test.js']?.includes('dom-test-kit.ts'))
        const changed=Object.keys(files).filter(name=>files[name]!==proposal[name]).length
        if(task.studio && !changed) metrics.blocked='review-unchanged'
        assert(changed>0)
        await Promise.all(pendingUsage.splice(0))
        assessments.push({hash,passed,failed,calls:metrics.calls,changed,diagnostic})
        if (!failed.length) break
        if (round===0 && metrics.calls<modelLimit && metrics.reported===metrics.calls) {
          objective=baseObjective+(task.benchmark || task.studio ?
            '\nYour prior proposal failed the following behavior groups: '+failed.join(', ')+'. Repair the current files. Preserve passing behavior.' :
            repairRequest(failed,diagnostic))
          files=proposal
          metrics.trace.push('blind-repair')
        } else break
      }
      assert(assessments.at(-1)?.failed.length===0 && metrics.calls>0 && metrics.reported===metrics.calls)
      ok=true
      continue
    }
    receipt = (await propose(arm,root)).receipt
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
    if (error instanceof OpencodeMessageResponseError && !metrics.blocked) metrics.blocked='opencode_'+error.code
    const cause=error && typeof error==='object' && 'sanitizedCause' in error ? error.sanitizedCause : null
    if (typeof cause==='string' && /^native_v2_[a-z_]{3,60}$/u.test(cause)) metrics.blocked=cause
    console.error(JSON.stringify({arm, kind: /^[A-Za-z]+$/u.test(kind) ? kind : 'error'}))
    process.exitCode = 1
  } finally {
    await Promise.all(pendingUsage.splice(0))
    // Hide synthetic usage to keep replay reports out of cost comparisons.
    const { inputTokens, cacheReadTokens, outputTokens, ...trace } = metrics
    console.log(JSON.stringify({
      arm, scenario:task?.id ?? (repair ? 'repair' : linked ? 'linked' : errors ? 'errors' : 'color'),
      ...(task && {issue:task.issue,source:task.source,kit,callLimit:modelLimit,maxOutputTokens,fileCount:Object.keys(task.files).length,...controls,assessments}), provider:replay ? 'fixture' : 'deepseek', model:replay ? 'synthetic' : model, ok, ...trace,
      ...(!replay && { inputTokens, cacheReadTokens, outputTokens }),
      ...(studio && {privateChecks,reviewCopies}),
      ...((benchmark||studio) && {
        firstCandidateMs, toolStats:arm==='v2'?null:summarizeTools(readings,clockStart),
        ...(!replay && { priced, estimatedUsd:priced===metrics.calls ? Number(usd.toFixed(10)):null })
      }),
      elapsedMs: Math.round(performance.now() - started), receipt,
    }))
    await rm(root,{recursive:true,force:true,maxRetries:3})
  }
}
