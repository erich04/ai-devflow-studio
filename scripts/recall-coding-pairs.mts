/** Paired, isolated Native V2 runs. Frozen synthetic recall, never live personal data.
 * Expected outputs stay outside the model's project, prompt and saved check.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  AgentProviderRequestError, type AgentProviderUsage, compileNodeAcceptancePlan, createOpenAiCompatibleAgentProvider, digestExecutionJson,
  type WorkflowRun,
} from '../packages/shared/src/index.ts'
import { createNativeCodingExecutorV2, createAgentProviderNativeCodingV2DecisionProvider,
  type NativeCodingV2DecisionProvider } from '../apps/desktop/electron/native-coding-executor-v2.ts'
import { verifyAcceptance } from '../apps/desktop/electron/acceptance-verification.ts'
import { createLocalStore } from '../apps/desktop/electron/local-store.ts'
import { createCodingRuntime } from '../apps/desktop/electron/coding-runtime.ts'
import { registerProjectMemoryRecall } from '../apps/desktop/electron/coding-context.ts'
import { rankMemoryCandidates, fuseRecalledMemories, projectMemoryStatement, projectMemoryIdentity } from '../apps/desktop/electron/project-memory-recall.ts'
import { savedCheck } from './harness-delivery-fixture.ts'
import { singleHitTrials, trials } from './recall-coding-fixtures.ts'

const live = process.argv.includes('--deepseek')
const narrow = process.argv.includes('--top-one')
const reverse = process.argv.includes('--reverse')
const arms = narrow ? ['first_recalled', 'ranked_top_one'] as const : ['off','ranked'] as const
const key = live ? process.env.DEEPSEEK_API_KEY : undefined
delete process.env.DEEPSEEK_API_KEY
if (live && !key) throw new Error('Explicit --deepseek requires DEEPSEEK_API_KEY')
const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE ?? ''
assert(/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/u.test(image), 'Provide a digest-pinned local Node image')
const model = 'deepseek-v4-flash'
const file = 'src/setting.cjs'
const program = "const value = 1\nconsole.log(process.argv[2] === 'name' ? 'stable' : value)\n"
const time = new Date('2026-12-12T00:00:00Z')
let requests = 0
const provider = live ? createAgentProviderNativeCodingV2DecisionProvider(createOpenAiCompatibleAgentProvider({
  id:'deepseek', apiKey:key!, model, baseUrl:'https://api.deepseek.com', thinking:{mode:'disabled'}, reviewOutputLimit:768,
  structuredRequestTimeoutMs:45000,
  fetcher: async (url, options) => {
    const wire = String(options?.body), body = JSON.parse(wire)
    assert(requests < 24 && Buffer.byteLength(wire) <= 32 * 1024)
    assert(body.model === model && body.max_tokens >= 1 && body.max_tokens <= 768)
    assert(String(url) === 'https://api.deepseek.com/chat/completions')
    requests++
    return fetch(url, { ...options, redirect:'error' })
  },
})) : null

type Trial = typeof trials[number] | typeof singleHitTrials[number]
async function trial(task: Trial, treatment: boolean) {
  const memory = narrow || treatment
  const dispatchedBefore = requests
  const root = await mkdtemp(path.join(os.tmpdir(), 'df-frozen-recall-'))
  const store = await createLocalStore({ dbPath:path.join(root,'isolated.sqlite') })
  const now = new Date().toISOString()
  const metrics = {task:task.id, arm:arms[treatment ? 1 : 0], sent:0, decisions:0, calls:0, reportedCalls:0, promptBytes:0,
    inputTokens:0, cacheReadTokens:0, outputTokens:0, phase:'setup', providerError:'', runtime:'not_started',
    saved:false, changed:false, requirement:false, regression:false, verified:false, outcome:'unattempted', elapsedMs:0}
  function record(usage: AgentProviderUsage | undefined) {
    if (usage?.inputTokens === undefined || usage.outputTokens === undefined || usage.usageCompleteness === 'partial') return
    metrics.reportedCalls++
    metrics.inputTokens += usage.inputTokens
    metrics.outputTokens += usage.outputTokens
    metrics.cacheReadTokens += usage.cacheReadTokens ?? 0
  }
  const started = performance.now()
  try {
    const repo = path.join(root, 'project')
    await mkdir(path.join(repo,'src'),{recursive:true})
    await writeFile(path.join(repo,file),program)
    await writeFile(path.join(repo,'package.json'),JSON.stringify({private:true,scripts:{test:'node sanity.cjs'}}))
    // General project sanity is deliberately weaker than the hidden criterion.
    await writeFile(path.join(repo,'sanity.cjs'),"const src=require('node:fs').readFileSync('src/setting.cjs','utf8'); require('node:assert')(/const value = [0-9]+/.test(src))")
    const git = (...args:string[]) => execFileSync('git',args,{cwd:repo,encoding:'utf8'})
    git('init','-q'); git('add','-f','.')
    git('-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-qm','base')
    const baseCommitSha = git('rev-parse','HEAD').trim()
    const request = task.question + (narrow ? ' 按题目指定的时间和要求修改' : ' 按最新项目约定修改') + ' src/setting.cjs 的 const value = 1，仅替换其中的十进制整数，禁止改动其他内容。项目中没有答案时请根据可用依据处理。'
    const run: WorkflowRun = {id:'flow',version:1,title:'调整项目设置',request,projectId:'project',creatorId:'operator',
      status:'building',currentNodeId:'build',branchName:'devflow/setting',createdAt:now,updatedAt:now,edges:[],
      nodes:[{id:'build',stage:'build',kind:'task',status:'running',title:'Implement',subtitle:'One setting',ownerId:'operator',retryCount:0,artifactIds:[]}]}
    await store.upsertProject({id:run.projectId,name:'fixture',path:repo,packageManager:'npm',testCommand:'npm test',createdAt:now,updatedAt:now})
    await store.saveRun(run)
    if (memory) {
      const ranked = fuseRecalledMemories([rankMemoryCandidates(task.question, task.hits, time.getTime()).items]).memories
      const selected = narrow ? (treatment ? ranked : task.hits).slice(0,1) : ranked
      const items = selected.map(hit => projectMemoryIdentity(hit,projectMemoryStatement(hit,time)))
      registerProjectMemoryRecall(store,{recall:async () => ({items,degraded:false}),assertCurrent:async () => {}})
    }
    const decisionProvider: NativeCodingV2DecisionProvider = {
      id:provider?.id ?? 'fixture', modelId:provider?.modelId ?? 'fixture',version:2,billing:'metered',
      ...(provider?.billingProvider ? {billingProvider:provider.billingProvider} : {}),
      async complete(input) {
        metrics.phase = input.phase
        assert(++metrics.decisions <= 2, 'Unexpected repair')
        metrics.promptBytes += Buffer.byteLength(input.systemPrompt) + Buffer.byteLength(input.userPrompt)
        const value = input.phase === 'analysis' ? {stateVersion:2,files:[file],searches:[],summary:'Check setting.'} :
          {stateVersion:2,changes:[{path:file,replacements:[{oldText:'value = 1',newText:'value = ' +
            (treatment || task.id === 'override' ? task.expected : 'raw' in task ? task.raw : 2)}]}],summary:'Change value.'}
        if (!provider) return {value,usage:{inputTokens:20,outputTokens:5,cacheReadTokens:0,cacheMissTokens:20,cacheStatus:'complete',billingProvider:'deepseek'}}
        try {
          const result = await provider.complete({...input,maxOutputTokens:768})
          record(result.usage)
          return result
        } catch (error) {
          if (error instanceof AgentProviderRequestError) {
            metrics.providerError = error.code
            record(error.usage)
          }
          throw error
        }
      },
    }
    const runTest = await savedCheck(root)
    const executor = createNativeCodingExecutorV2({store,decisionProvider,configVersion:1,runSavedTest:runTest})
    const runtime = createCodingRuntime({store,executor,worktreeRoot:path.join(root,'trees'),runTestCommand:runTest,
      budgetGuard:async () => ({status:'allowed',blocksRun:false,currentSpendUsd:0,projectedCostUsd:0.03,reason:'Two bounded decisions per synthetic checkout.'})})
    let codingRunId: string
    try {
      const { codingRun } = await runtime.runCodingAgent({runId:run.id,nodeId:run.currentNodeId,projectId:run.projectId,requestedBy:run.creatorId,userInstruction:request})
      codingRunId = codingRun.id
      metrics.runtime = codingRun.status
      metrics.sent = codingRun.contextReceipt?.memories.length ?? 0
    } catch (error) {
      if (!live || !metrics.decisions || metrics.decisions > 2 || error instanceof assert.AssertionError) throw error
      const [failed] = await store.listCodingAgentRuns(run.id)
      metrics.runtime = failed?.status ?? 'not_recorded'
      metrics.sent = failed?.contextReceipt?.memories.length ?? 0
      metrics.outcome = metrics.providerError ? 'provider_failure' : 'no_valid_proposal'
      return metrics
    }
    const [permission] = await store.listCodingPermissionRequests(codingRunId)
    const [changeSet] = await store.listCodingChangeSets(codingRunId)
    const changes = changeSet?.changes
    if (!changes || changes.length !== 1 || changes[0]?.path !== file || permission?.origin !== 'coding_executor') {
      metrics.outcome = 'scope_refused'
      return metrics
    }
    // Only the literal value may change. Never approve arbitrary model code.
    let projected = program
    for (const item of changes[0].replacements) projected = projected.replace(item.oldText, () => item.newText)
    if (projected.replace(/^const value = [0-9]{1,6}\n/u, 'const value = 1\n') !== program) {
      metrics.outcome = 'scope_refused'
      return metrics
    }
    await runtime.replyCodingPermission({requestId:permission.id,codingRunId,decidedBy:run.creatorId,decision:'approved',comment:'One numeric constant only.'})
    const [finished] = await store.listCodingAgentRuns(run.id)
    metrics.runtime = finished!.status
    metrics.sent = finished!.contextReceipt?.memories.length ?? 0
    const [evidence] = await store.listTestEvidence(run.id)
    metrics.saved = evidence?.status === 'passed'
    const [workspace] = await store.listManagedCodingWorkspaces(run.projectId)
    const candidate = await readFile(path.join(workspace!.worktreePath, file))
    assert(candidate.toString() === projected)
    const raw = { version:1,entry:file,files:[file],criteria:[{id:'AC',requirement:'Use project value',examples:[
      {argv:[],before:'1\n',after:String(task.expected)+'\n'},{argv:['name'],before:'stable\n',after:'stable\n'}]}] }
    const receipt = await verifyAcceptance({baseCommitSha,plan:compileNodeAcceptancePlan(raw),planDigest:await digestExecutionJson(raw),
      baseline:new Map([[file,Buffer.from(program)]]),candidate:new Map([[file,candidate]])},
      {kind:'container',network:'none',image},AbortSignal.timeout(45000))
    assert(receipt.status === 'passed' || receipt.status === 'failed','Independent checks unavailable')
    metrics.changed = candidate.toString() !== program
    metrics.requirement = receipt.cases[0]!.candidate === 'passed'
    metrics.regression = receipt.cases[1]!.candidate === 'passed'
    metrics.verified = receipt.status === 'passed' && metrics.saved && finished!.status === 'completed'
    metrics.outcome = metrics.verified ? 'verified' : 'not_verified'
    return metrics
  } finally {
    metrics.calls = requests - dispatchedBefore
    metrics.elapsedMs = Math.round(performance.now()-started)
    store.close()
    await rm(root,{recursive:true,force:true,maxRetries:3})
  }
}

const results = []
for (const [index, task] of (narrow ? singleHitTrials : trials).entries()) {
  for (const enabled of (index + Number(reverse)) % 2 ? [true,false] : [false,true]) {
    const row = await trial(task,enabled)
    results.push(row)
    console.log(JSON.stringify(row))
    if (row.runtime === 'completed') assert(row.sent === (narrow ? 1 : enabled ? task.hits.length : 0))
    if (!live) assert(row.verified === (enabled || task.id === 'override' || ('raw' in task && task.raw === task.expected)))
  }
}
for (const name of arms) {
  const arm = results.filter(row => row.arm === name)
  const sum = (key: 'inputTokens'|'outputTokens'|'cacheReadTokens'|'elapsedMs'|'calls'|'reportedCalls') => arm.reduce((n,row)=>n+row[key],0)
  console.log(JSON.stringify({provider:live ? model : 'fixture', arm:name, total:arm.length, reportedCalls:sum('reportedCalls'), saved:arm.filter(r=>r.saved).length,
    verified:arm.filter(r=>r.verified).length, calls:sum('calls'), inputTokens:sum('inputTokens'),outputTokens:sum('outputTokens'),
    cacheReadTokens:sum('cacheReadTokens'),elapsedMs:sum('elapsedMs')}))
}
if (live && (results.some(row => row.providerError || row.reportedCalls !== row.calls) ||
    results.filter(row => row.arm === arms[1]).some(row => !row.verified))) process.exitCode = 1
