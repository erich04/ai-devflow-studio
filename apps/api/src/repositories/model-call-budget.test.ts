import {afterEach,describe,expect,it,vi} from 'vitest'
import {governAgentProvider,projectedModelCallCost,requestInputTokenBound,resolveRequestPolicy,verifiedModelCallBound,type AgentProvider,type ModelCallAdmission,type ModelCallGovernance,type ModelCallQuote,type ModelTaskBudget,modelCallBudgetRollup,parseModelCallSettlement} from '@ai-devflow/shared'
import {createSeedTeamRepository} from './team-repository'
import { orgQuotaDecision } from './model-call-budget'
const context={organizationId:'org-demo',userId:'u-ling'}
const now='2026-09-23T18:00:00.000Z'
const quote=(id:string):ModelCallQuote=>({id,projectId:'p-payments',providerId:'deepseek',model:'deepseek-flash',createdAt:now,inputTokens:1000,maxOutputTokens:1000,billingProvider:'deepseek'})
async function setup(limit=50){vi.useFakeTimers();vi.setSystemTime(now);const repo=createSeedTeamRepository();await repo.saveRuntimeBudgetPolicy({projectId:'p-payments',enabled:true,monthlyLimitUsd:limit,warningThresholdUsd:limit*.8,currency:'USD',updatedAt:now},context);return repo}
afterEach(()=>vi.useRealTimers())
describe('atomic per-call model budget',()=>{
  it.each([NaN, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])('blocks unreadable reservation count %s', async count => {
    const repo = createSeedTeamRepository()
    const quota = await repo.security.getQuota(context.organizationId)
    expect(orgQuotaDecision(quota, { activeReservations: count, monthlySpendMicroUsd: 0 }, 0))
      .toEqual({ reason: 'quota_unavailable', warning: false })
  })

  it('audits a missing recovery snapshot and leaves the call available for a later reservation', async () => {
    const repo = await setup()
    const { modelCostRecovery, ...withoutRecovery } = await repo.getTeamOverview(context)
    expect(modelCostRecovery).toBeDefined()
    vi.spyOn(repo, 'getTeamOverview').mockResolvedValueOnce(withoutRecovery)
    const call = quote('missing-snapshot')
    expect(await repo.reserveModelCall(call, context)).toMatchObject({
      accepted: false, orgQuota: { reason: 'quota_unavailable', warning: false }, decision: { blocksRun: true },
    })
    expect(await repo.security.listSecurityEvents(context.organizationId, { eventType: 'quota_blocked', limit: 5, offset: 0 }))
      .toEqual([expect.objectContaining({ reason: 'quota_unavailable', result: 'blocked', projectId: call.projectId })])
    expect((await repo.reserveModelCall(call, context)).accepted).toBe(true)
  })

  it('preserves a valid context.traceId on quota_blocked audit events and ignores unsafe trace IDs', async () => {
    const repo = await setup()
    vi.spyOn(repo.security, 'getQuota').mockRejectedValueOnce(new Error('quota down'))
    const blocked = await repo.reserveModelCall(quote('trace-preserved'), { ...context, traceId: 'trace-worker-quota-1' })
    expect(blocked.accepted).toBe(false)

    vi.spyOn(repo.security, 'getQuota').mockRejectedValueOnce(new Error('quota down'))
    const blockedUnsafe = await repo.reserveModelCall(quote('trace-unsafe'), { ...context, traceId: 'sk-secret-leak' })
    expect(blockedUnsafe.accepted).toBe(false)

    const events = await repo.security.listSecurityEvents(context.organizationId, { eventType: 'quota_blocked', limit: 10, offset: 0 })
    expect(events.map(event => event.traceId)).toContain('trace-worker-quota-1')
    expect(events.every(event => event.traceId !== 'sk-secret-leak')).toBe(true)
  })
 it('enforces root and child task caps atomically in addition to project allowance',async()=>{
  const repo=await setup(), bounded=(id:string)=>({...quote(id),boundBasis:'deepseek-context-v1' as const}), cost=verifiedModelCallBound(bounded('base'))!.costUsd
  const task={rootId:'root-task',taskId:'root-task',maxTokens:4000000,maxCostUsd:cost*2.5,rootMaxTokens:4000000,rootMaxCostUsd:cost*2.5}
  expect((await repo.reserveModelCall({...bounded('parent'),task},context)).accepted).toBe(true)
  const results=await Promise.all(['child-a','child-b'].map(id=>repo.reserveModelCall({...bounded(id),task:{...task,taskId:id,parentTaskId:'root-task',maxTokens:2000000,maxCostUsd:cost*1.5}},context)))
  expect(results.filter(item=>item.accepted)).toHaveLength(1)
  const rejected=results.find(item=>!item.accepted)!
  expect(rejected.decision.reason).toContain('任务')
  await expect(repo.reserveModelCall({...quote('changed-root'),task:{...task,rootMaxCostUsd:100,maxCostUsd:100}},context)).rejects.toThrow(/immutable/)
 })
 it('persists a received result for recovery without publishing a provisional dispatch marker',async()=>{
  const repo=await setup();const priorTokens=(await repo.getTeamOverview(context)).projectCost.find(r=>r.key==='p-payments')?.totalTokens??0;await repo.reserveModelCall(quote('queued'),context)
  await repo.persistModelCallSettlement({id:'queued',projectId:'p-payments',state:'failed'},context)
  expect(await repo.listPendingModelCallSettlements('p-payments',context)).toEqual([])
  const result={id:'queued',projectId:'p-payments',state:'completed' as const,usage:{inputTokens:100,outputTokens:20,cacheReadTokens:0,cacheMissTokens:100,billingProvider:'deepseek' as const}}
  await repo.persistModelCallSettlement(result,context)
  expect(await repo.listPendingModelCallSettlements('p-payments',{...context,userId:'other'})).toEqual([])
  const [pending]=await repo.listPendingModelCallSettlements('p-payments',context)
  expect(pending).toMatchObject({state:'completed',usage:{inputTokens:100,outputTokens:20}})
  await expect(repo.persistModelCallSettlement({...result,state:'cancelled'},context)).rejects.toThrow('immutable')
  await repo.settleModelCall(pending!,context)
  await repo.settleModelCall(result,context)
  expect(await repo.listPendingModelCallSettlements('p-payments',context)).toEqual([])
  expect((await repo.getTeamOverview(context)).projectCost.find(r=>r.key==='p-payments')?.totalTokens).toBe(priorTokens+120)
 })
 it('reserves simultaneous requests against the same remaining budget',async()=>{const cost=projectedModelCallCost(quote('x'))!;expect(cost).toBeGreaterThan(0);const repo=await setup(cost*1.5);const decisions=await Promise.all([repo.reserveModelCall(quote('one'),context),repo.reserveModelCall(quote('two'),context)]);expect(decisions.filter(d=>d.accepted)).toHaveLength(1);expect(decisions.filter(d=>d.decision.blocksRun)).toHaveLength(1)})
 it('uses the server billing month even when the client clock is in the past',async()=>{const cost=projectedModelCallCost(quote('x'))!;const repo=await setup(cost*1.5);expect((await repo.reserveModelCall({...quote('old-clock'),createdAt:'2026-08-01T00:00:00Z'},context)).accepted).toBe(true);expect((await repo.reserveModelCall(quote('current-clock'),context)).accepted).toBe(false)})
 it('keeps failed paid usage, deduplicates settlement despite JSON key order, and durably records changed settlement conflicts',async()=>{const repo=await setup();await repo.reserveModelCall(quote('one'),context);const settlement={id:'one',projectId:'p-payments',state:'failed' as const,usage:{inputTokens:100,outputTokens:20,cacheReadTokens:0,cacheMissTokens:100,cacheStatus:'complete' as const}};await repo.settleModelCall(settlement,context);await repo.settleModelCall({...settlement,usage:{outputTokens:20,inputTokens:100,cacheMissTokens:100,cacheReadTokens:0,cacheStatus:'complete' as const}},context);const row=(await repo.getTeamOverview(context)).budgetProjectCost!.find(r=>r.key==='p-payments')!;expect(row.totalTokens).toBe(120);expect(row.costUsd).toBeGreaterThan(0);await expect(repo.settleModelCall({...settlement,state:'not_sent'},context)).resolves.toMatchObject({status:'conflict_recorded'})})
 it('treats cancellation without usage as unknown and enforces a fresh cloud policy',async()=>{const repo=await setup();await repo.reserveModelCall(quote('one'),context);await repo.settleModelCall({id:'one',projectId:'p-payments',state:'cancelled'},context);expect(await repo.reserveModelCall(quote('two'),context)).toMatchObject({accepted:false,decision:{status:'unavailable'}});await repo.saveRuntimeBudgetPolicy({projectId:'p-payments',enabled:false,monthlyLimitUsd:50,warningThresholdUsd:40,currency:'USD',updatedAt:now},context);expect(await repo.reserveModelCall(quote('three'),context)).toMatchObject({accepted:true,decision:{status:'disabled'}})})
 it('counts historical chat metadata once without requiring a workflow Run',async()=>{const repo=await setup();const input={quote:quote('legacy-chat-one'),settlement:{id:'legacy-chat-one',projectId:'p-payments',state:'completed' as const,usage:{inputTokens:200,outputTokens:50,cacheReadTokens:0,cacheMissTokens:200}}};await repo.importHistoricalModelCall(input,context);await repo.importHistoricalModelCall(input,context);expect((await repo.getTeamOverview(context)).budgetProjectCost?.find(r=>r.key==='p-payments')?.totalTokens).toBe(250);await expect(repo.importHistoricalModelCall({...input,settlement:{...input.settlement,usage:{inputTokens:300,outputTokens:0}}},context)).resolves.toMatchObject({status:'conflict_recorded'});await expect(repo.importHistoricalModelCall(input,{...context,userId:'other'})).rejects.toThrow('scope')})
 it('consumes an exact scoped approval across multiple rounds instead of reusing its full allowance',async()=>{const cost=projectedModelCallCost(quote('x'))!;const repo=await setup(0);await repo.saveRuntimeBudgetApproval({id:'approval',projectId:'p-payments',providerId:'deepseek',requestedBy:context.userId,approvedBy:'u-erich',role:'owner',maxAdditionalCostUsd:cost*1.5,reason:'bounded fixture',status:'approved',createdAt:now,expiresAt:'2026-09-24T00:00:00Z'},context);expect(await repo.reserveModelCall({...quote('one'),approvalId:'approval'},context)).toMatchObject({accepted:true});expect(await repo.reserveModelCall({...quote('two'),approvalId:'approval'},context)).toMatchObject({accepted:false});await expect(repo.settleModelCall({id:'one',projectId:'p-payments',state:'not_sent'},{...context,userId:'other'})).rejects.toThrow('scope')})
 it('sizes Native v3 reservations from the measured request: r8’s refused first calls fit, a large request still reserves the full bound, one above the remainder is never sent',async()=>{
  const repo=await setup(), admissions:ModelCallAdmission[]=[]
  const governance:ModelCallGovernance={pending:projectId=>repo.listPendingModelCallSettlements(projectId,context),persist:(settlement,metadata)=>repo.persistModelCallSettlement(settlement,context,metadata?.final),
   reserve:async q=>{const admission=await repo.reserveModelCall(q,context);admissions.push(admission);return admission},settle:async settlement=>{await repo.settleModelCall(settlement,context)}}
  let wire=''
  const send=vi.fn(async()=>({kind:'text' as const,text:'ok',assistantMessage:{role:'assistant' as const,content:'ok'},usage:{inputTokens:5200,outputTokens:300,cacheReadTokens:5000,cacheMissTokens:200,cacheStatus:'complete' as const,usageCompleteness:'final' as const}}))
  const raw:AgentProvider={id:'deepseek',name:'DeepSeek fixture',model:'deepseek-flash',billingProvider:'deepseek',reviewKnowledge:vi.fn(),serializeNativeRequest:()=>wire,
   resolveRequestPolicy:input=>resolveRequestPolicy({model:'deepseek-flash',baseUrl:'https://api.deepseek.com',...input}),completeNativeConversation:send}
  const provider=governAgentProvider(raw,'p-payments',governance)
  const budget=(id:string,remaining:number):ModelTaskBudget=>({rootId:id,taskId:id,maxTokens:10_000_000,rootMaxTokens:10_000_000,maxCostUsd:remaining,rootMaxCostUsd:remaining})
  const step=(id:string,requestBytes:number,remaining:number)=>{wire='x'.repeat(requestBytes);return provider.completeNativeConversation!({systemPrompt:'work',messages:[{role:'user',content:'fix'}],tools:[],budgetAttemptId:`model-call-${id}`,taskBudget:budget(id,remaining)})}
  // r8 tasks 10 and 11: the exact first-request sizes and the remainders that were below one full-context reservation.
  for(const [id,requestBytes,remaining] of [['r8-task-10',19399,0.38168931],['r8-task-11',19689,0.352173198]] as const){
   expect((await repo.reserveModelCall({...quote(`full-${id}`),boundBasis:'deepseek-context-v1',inputTokens:1048576,maxOutputTokens:65536,task:budget(`full-${id}`,remaining)},context)).accepted).toBe(false)
   await step(id,requestBytes,remaining)
  }
  await step('large',1_100_000,0.4)
  expect(send).toHaveBeenCalledTimes(3)
  expect(admissions.map(row=>row.decision.projectedCostUsd)).toEqual([expect.closeTo(0.0869205,9),expect.closeTo(0.0870075,9),expect.closeTo(0.393216,9)])
  // 600,000 bytes reserve USD 0.2611 against USD 0.2 left: refused before the provider is called.
  await expect(step('over',600_000,0.2)).rejects.toThrow('尚未调用模型')
  expect(send).toHaveBeenCalledTimes(3)
  expect(requestInputTokenBound(wire)).toBe(608_192)
 })
 it('leaves cache hits out of the shared root token cap',async()=>{
  const repo=await setup(), task={rootId:'cached-root',taskId:'cached-root',maxTokens:120_000,rootMaxTokens:120_000,maxCostUsd:10,rootMaxCostUsd:10}
  const step=(id:string):ModelCallQuote=>({...quote(id),boundBasis:'deepseek-request-bytes-v1',inputTokens:requestInputTokenBound('x'.repeat(19399)),maxOutputTokens:65536,task})
  // Each step reserves 93,127 tokens and uses 5,200 input (5,000 hits) and 300 output. Counting hits would refuse the sixth step.
  for(let index=1;index<=8;index++){
   expect((await repo.reserveModelCall(step(`cached-${index}`),context)).accepted).toBe(true)
   await repo.settleModelCall({id:`cached-${index}`,projectId:'p-payments',state:'completed',usage:{inputTokens:5200,cacheReadTokens:5000,cacheMissTokens:200,outputTokens:300,cacheStatus:'complete',usageCompleteness:'final'}},context)
  }
  // 4,000 counted tokens plus one 93,127-token reservation fit; a second concurrent one does not.
  const results=await Promise.all([repo.reserveModelCall(step('parallel-a'),context),repo.reserveModelCall(step('parallel-b'),context)])
  expect(results.filter(row=>row.accepted)).toHaveLength(1)
  expect(results.find(row=>!row.accepted)!.decision.reason).toContain('总任务预算不足')
 })
 it('does not confuse another project’s evidence markers with the same consumption',()=>{const call={...quote('one'),userId:'u',state:'completed' as const,costUsd:1,projectedCostUsd:1};const row={id:'evidence',runId:'r',nodeId:'n',userId:'u',projectId:'other',provider:'openai' as const,model:'m',inputTokens:1,outputTokens:1,cacheReadTokens:0,costUsd:2,timestamp:now,budgetAttemptIds:['one']};expect(modelCallBudgetRollup([row],[call],now).find(r=>r.key==='other')?.costUsd).toBe(2);expect(()=>parseModelCallSettlement({id:'bad',projectId:'p',state:'completed',usage:{inputTokens:-1}})).toThrow()})
})
