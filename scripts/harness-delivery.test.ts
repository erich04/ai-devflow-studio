// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { acceptancePlanPath, digestExecutionJson, type TestEvidence, type WorkflowRun } from '../packages/shared/src/index.ts'
import { createLocalStore } from '../apps/desktop/electron/local-store'
import { createCodingRuntime } from '../apps/desktop/electron/coding-runtime'
import { createNativeCodingExecutorV2 } from '../apps/desktop/electron/native-coding-executor-v2'
import { codingHarnessFixture, codingToolReply } from '../apps/desktop/electron/native-coding-test-fixture'
import { checkReceipt, instruction, savedCheck, seed } from './harness-delivery-fixture'

const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE
const check = async (evidence?: TestEvidence) => {
  const { files } = await seed()
  const planDigest = await digestExecutionJson(JSON.parse(files[acceptancePlanPath]))
  expect(evidence?.status, evidence?.summary).toBe('passed')
  await checkReceipt(evidence?.execution)
  expect(evidence?.execution?.acceptance).toMatchObject({ planDigest, status:'passed',
    cases: [{id:'AC1.1',baseline:'matched',candidate:'passed'}, {id:'AC2.1',baseline:'matched',candidate:'passed'}, {id:'AC3.1',baseline:'matched',candidate:'passed'}] })
  console.log(JSON.stringify(evidence!.execution!.acceptance))
}

it.runIf(image)('Native V2 approves a persisted replacement and runs the same external criteria before completion', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'df-v2-acceptance-'))
  const store = await createLocalStore({ dbPath: path.join(root, 'fixture.sqlite') })
  try {
    const cwd = path.join(root, 'repo')
    await mkdir(cwd)
    for (const [name, content] of Object.entries((await seed()).files)) {
      const file = path.join(cwd, name)
      await mkdir(path.dirname(file), {recursive:true})
      await writeFile(file, content)
    }
    const git = (...args: string[]) => execFileSync('git', args, { cwd })
    git('init','-q')
    git('add','-f','.')
    git('-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','blue')
    const now = new Date().toISOString()
    const run: WorkflowRun = { id:'flow',version:1, title:instruction, request:instruction, projectId:'project',creatorId:'tester',
      status:'building',currentNodeId:'build',branchName:'devflow/replay',createdAt:now,updatedAt:now,edges:[],
      nodes:[{ id:'build',stage:'build',kind:'task',status:'running',title:'Edit',subtitle:instruction,ownerId:'tester',retryCount:0,artifactIds:[] }] }
    await store.upsertProject({ id:run.projectId, name:'fixture',path:cwd,packageManager:'npm',testCommand:'npm test',createdAt:now,updatedAt:now })
    await store.saveRun(run)
    const runSavedTest = await savedCheck(root)
    const executor = createNativeCodingExecutorV2({ store, configVersion:1, runSavedTest, decisionProvider:{
      id:'fixture',version:2,modelId:'fixture',billing:'metered',
      async complete(input) {
        const value = input.phase === 'analysis' ?
          { stateVersion:2, files:['color.cjs'], searches:[], summary:'Read color.' } :
          { stateVersion:2, changes:[{path:'color.cjs',replacements:[{oldText:"desktop = 'Blue'",newText:"desktop = 'Green'"}]}],summary:'Update desktop only.' }
        return { value, usage:{ inputTokens:20,outputTokens:10,cacheReadTokens:0,cacheMissTokens:20,cacheStatus:'complete',billingProvider:'deepseek' } }
      },
    } })
    const runtime = createCodingRuntime({ store,executor, worktreeRoot:path.join(root,'worktrees'),runTestCommand:runSavedTest,
      budgetGuard: async () => ({ status:'allowed',blocksRun:false,currentSpendUsd:0,projectedCostUsd:0,reason:'synthetic provider' }) })
    const { codingRun } = await runtime.runCodingAgent({ runId:run.id,nodeId:'build',projectId:'project',requestedBy:'tester',userInstruction:instruction })
    const [approval] = await store.listCodingPermissionRequests(codingRun.id)
    expect(approval?.origin).toBe('coding_executor')
    await runtime.replyCodingPermission({requestId:approval!.id,codingRunId:codingRun.id,decidedBy:'tester',decision:'approved',comment:'Approve the reviewed color change'})
    expect((await store.listCodingAgentRuns(run.id))[0]?.status).toBe('completed')
    await check((await store.listTestEvidence(run.id))[0])
    expect(await readFile(path.join(cwd,'color.cjs'),'utf8')).toContain("desktop = 'Blue'")
  } finally { store.close(); await rm(root,{recursive:true,force:true,maxRetries:3}) }
}, 100000)

it.runIf(image).each([false, true])('Native V3 verifies reviewed criteria before delivery (repair needed: %s)', async repair => {
  const { files, fixed } = await seed()
  let step = 0
  let repairPrompt = ''
  const fixture = await codingHarnessFixture(async request => {
    step++
    if (step === 4) repairPrompt = JSON.stringify(request.messages)
    if (step === 1 || step === 4) return codingToolReply('read-color-' + step,'read_file',{path:'color.cjs'})
    if (step === 2 || step === 5) {
      const previous = JSON.parse(request.messages.filter(item => item.role === 'tool').at(-1)!.content!)
      const content = repair && step === 2 ? fixed.replace(": 'Blue'", ": 'Green'") : fixed
      return codingToolReply('write-color-' + step,'write_file',{path:'color.cjs',expectedHash:previous.hash,content})
    }
    return codingToolReply('submit-color-' + step,'propose_changeset',{summary:'Desktop uses Green.'})
  }, 'npm test', {}, async () => codingToolReply('check-color', 'submit_independent_checks', { checks:[{criterionId:'objective', baselineExpectation: 'fail',
    body:"const fs = await import('node:fs/promises'); check((await fs.readFile('color.cjs','utf8')).includes(\"desktop = 'Green'\"));" }] }),
  {containerImage:image!, userInstruction:instruction,omitSampleSource:true, baselineFiles:files})
  try {
    await fixture.authorize({profile:'container'})
    await fixture.executor.settled('coding')
    async function approve(commandId: string) {
      const view = (await fixture.get()).snapshot
      expect(view.status, JSON.stringify(view.pauseReason)).toBe('review')
      return fixture.executor.harness!.command({protocolVersion:2,type:'approve',codingRunId:'coding',commandId,
        expectedVersion:view.version, objectiveVersion:view.objectiveVersion, revisionDigest:view.revision!.digest,
        confirmedCriteria:view.acceptance?.map(item => item.id) ?? []},async () => {})
    }
    if (repair) {
      const initial = (await fixture.get()).snapshot.revision!.digest
      const failed = await approve('review-regression')
      await fixture.executor.settled('coding')
      expect(failed.completion).toBeUndefined()
      expect(await readFile(path.join(fixture.delivery, 'color.cjs'), 'utf8')).toBe(files['color.cjs'])
      const session = await fixture.store.getNativeCodingSession('native-coding')
      expect(session!.deliveryEvidence[0]).toMatchObject({ status:'test_failed', result: {
        publicVerification: { status:'passed' }, execution:{ acceptance:{status:'failed', cases:[
          { id:'AC1.1',candidate:'passed' }, {id:'AC2.1',candidate:'failed'}, {id:'AC3.1',candidate:'failed'},
        ]} },
      } })
      expect(repairPrompt).toContain('AC2.1')
      expect((await fixture.get()).snapshot.revision!.digest).not.toBe(initial)
    }
    const result = await approve('review-color')
    expect(result.snapshot.status, JSON.stringify(result.snapshot.evidence)).toBe('completed')
    await check(result.completion?.testEvidence)
    expect(await readFile(path.join(fixture.delivery, 'color.cjs'), 'utf8')).toBe(fixed)
  } finally {
    await fixture.executor.shutdown()
    fixture.store.close()
    await rm(fixture.root,{recursive:true,force:true,maxRetries:3})
  }
}, 150000)
