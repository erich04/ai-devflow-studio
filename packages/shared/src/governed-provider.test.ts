import {describe,it,expect,vi} from 'vitest'
import {governedModelCall,governAgentProvider,type ModelCallGovernance} from './governed-provider'
import {AgentProviderRequestError,createOpenAiCompatibleAgentProvider,type AgentProvider} from './agent-review'
import {resolveRequestPolicy} from './provider-request-policy'
import type {ModelCallQuote,ModelCallSettlement} from './model-call-budget'
it('uses the coding run identity for budget continuations across provider instances', async () => {
 const f=fixture(); const raw={...f.base.provider,name:'fixture',reviewKnowledge:vi.fn(),completeStructuredJson:vi.fn(async()=>({value:{ok:true}}))};
 const provider=governAgentProvider(raw,'p',f.base.governance);
 await provider.completeStructuredJson!({systemPrompt:'JSON',userPrompt:'analysis',operationKey:'coding-run-1',purpose:'native-tool'});
 await provider.completeStructuredJson!({systemPrompt:'JSON',userPrompt:'revision',operationKey:'coding-run-1',purpose:'native-tool'});
 expect(f.reserve.mock.calls[0]?.[0]?.operation?.id).toBe('coding-coding-run-1');
 expect(f.reserve.mock.calls[1]?.[0]?.operation).toEqual(f.reserve.mock.calls[0]?.[0]?.operation);
 const next=governAgentProvider(raw,'p',f.base.governance);
 await next.completeStructuredJson!({systemPrompt:'JSON',userPrompt:'review',operationKey:'coding-run-1',purpose:'native-tool'});
 expect(f.reserve.mock.calls[2]?.[0]?.operation?.id).toBe('coding-coding-run-1');
})
function fixture(){const rows=new Map<string,ModelCallSettlement>();const reserve=vi.fn(async(_quote:ModelCallQuote)=>({accepted:true,decision:{status:'allowed' as const,blocksRun:false,currentSpendUsd:0,projectedCostUsd:0,reason:'fixture'}}));const settle=vi.fn(async(s:ModelCallSettlement)=>{rows.delete(s.id)});const governance:ModelCallGovernance={reserve,settle,persist:async(s)=>{rows.set(s.id,s)},pending:async()=>[...rows.values()]};const base={governance,projectId:'p',provider:{id:'deepseek',model:'deepseek-flash',billingProvider:'deepseek' as const,defaultReviewOutputTokens:8192},prompt:'JSON'};return {base,rows,reserve,settle}}
describe('per-request governance',()=>{
 it('uses the persisted coding step and attempt after provider reconstruction and measures its exact request body', async () => {
  const f = fixture()
  const raw = { ...f.base.provider, name: 'test', reviewKnowledge: vi.fn(), serializeNativeRequest: () => '{"exact":"wire request"}',
    completeNativeConversation: vi.fn(async () => ({ kind: 'text' as const, text: 'progress', assistantMessage: { role: 'assistant' as const, content: 'progress' } })) }
  const operation = { id: 'operation-coding-step-3', version: 'b'.repeat(64), purpose: 'coding' }
  for (const id of ['model-call-persisted-1', 'model-call-persisted-2']) {
    const provider = governAgentProvider(raw, 'p', f.base.governance)
    await provider.completeNativeConversation!({ systemPrompt: 'work', messages: [{ role: 'user', content: 'fix' }], tools: [], nativeOperation: operation, budgetAttemptId: id })
  }
  expect(f.reserve.mock.calls.map(([quote]) => ({ id: quote.id, operation: quote.operation }))).toEqual([
    { id: 'model-call-persisted-1', operation }, { id: 'model-call-persisted-2', operation },
  ])
  expect(f.reserve.mock.calls[0]![0].inputTokens).toBe(1030)
 })
 it('reserves a coding task step from its exact wire request and keeps the full-context bound for other conversations', async () => {
  const f = fixture(), wire = 'w'.repeat(19399)
  const raw: AgentProvider = { ...f.base.provider, name: 'test', reviewKnowledge: vi.fn(), serializeNativeRequest: () => wire,
    resolveRequestPolicy: input => resolveRequestPolicy({ model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', ...input }),
    completeNativeConversation: vi.fn(async () => ({ kind: 'text' as const, text: 'progress', assistantMessage: { role: 'assistant' as const, content: 'progress' } })) }
  const provider = governAgentProvider(raw, 'p', f.base.governance)
  const taskBudget = { rootId: 'root', taskId: 'root', maxTokens: 10_000_000, rootMaxTokens: 10_000_000, maxCostUsd: 1, rootMaxCostUsd: 1 }
  await provider.completeNativeConversation!({ systemPrompt: 'work', messages: [{ role: 'user', content: 'fix' }], tools: [], taskBudget })
  await provider.completeNativeConversation!({ systemPrompt: 'chat', messages: [{ role: 'user', content: 'hello' }], tools: [] })
  expect(f.reserve.mock.calls.map(([quote]) => [quote.boundBasis, quote.inputTokens, quote.maxOutputTokens])).toEqual([
    ['deepseek-request-bytes-v1', 19399 + 8192, 65536], ['deepseek-context-v1', 1048576, 65536]])
 })
 it('blocks before action and credentials when admission fails',async()=>{const f=fixture();f.reserve.mockResolvedValueOnce({accepted:false,decision:{status:'allowed',blocksRun:true,currentSpendUsd:0,projectedCostUsd:0,reason:'预算未配置'}});const action=vi.fn();await expect(governedModelCall({...f.base,action})).rejects.toThrow('尚未调用模型');expect(action).not.toHaveBeenCalled()})
 it('settles actual usage from a malformed paid response',async()=>{const f=fixture();await expect(governedModelCall({...f.base,action:async()=>{throw new AgentProviderRequestError({code:'invalid_model_output',sanitizedCause:'invalid_json',deliveryState:'response_received',billingState:'confirmed',retryable:true,usage:{inputTokens:10,outputTokens:2048}})}})).rejects.toMatchObject({usage:{inputTokens:10,outputTokens:2048,budgetAttemptIds:expect.any(Array)}});expect(f.settle).toHaveBeenCalledWith(expect.objectContaining({state:'failed',usage:{inputTokens:10,outputTokens:2048}}));expect(f.rows.size).toBe(0)})
 it('does not reconcile an in-flight concurrent call as a crashed request',async()=>{const f=fixture();let finish!:(v:{usage:{inputTokens:number;outputTokens:number}})=>void;const first=governedModelCall({...f.base,action:()=>new Promise<{usage:{inputTokens:number;outputTokens:number}}>(resolve=>{finish=resolve})});await vi.waitFor(()=>expect(f.rows.size).toBe(1));await governedModelCall({...f.base,action:async()=>({usage:{inputTokens:1,outputTokens:1}})});expect(f.settle).toHaveBeenCalledTimes(1);finish({usage:{inputTokens:2,outputTokens:2}});await first;expect(f.settle).toHaveBeenCalledTimes(2)})
 it('preserves completed content on offline settlement and replays only accounting before the next reservation',async()=>{const f=fixture();f.settle.mockRejectedValueOnce(new Error('offline'));await expect(governedModelCall({...f.base,action:async()=>({value:{text:'complete answer'},usage:{inputTokens:1,outputTokens:1}})})).resolves.toMatchObject({value:{text:'complete answer'},usage:{inputTokens:1,outputTokens:1,settlementStatus:'pending',budgetAttemptIds:expect.any(Array)}});expect(f.rows.size).toBe(1);await governedModelCall({...f.base,action:async()=>({})});expect(f.settle).toHaveBeenCalledTimes(3);expect(f.rows.size).toBe(0)})
 it('attaches accounting identity when an untyped transport failure has unknown usage',async()=>{const f=fixture();await expect(governedModelCall({...f.base,action:async()=>{throw new Error('untrusted response')}})).rejects.toMatchObject({billingState:'unknown',usage:{budgetAttemptIds:expect.any(Array)}});expect(f.settle).toHaveBeenCalledWith(expect.objectContaining({state:'failed'}))})
 it('releases a reservation without dispatch when local accounting cannot be persisted',async()=>{const f=fixture();f.base.governance.persist=async()=>{throw new Error('disk unavailable')};const action=vi.fn();await expect(governedModelCall({...f.base,action})).rejects.toMatchObject({billingState:'not_incurred'});expect(action).not.toHaveBeenCalled();expect(f.settle).toHaveBeenCalledWith(expect.objectContaining({state:'not_sent'}))})
 it('does not reserve a call cancelled before dispatch',async()=>{const f=fixture();const controller=new AbortController();controller.abort();await expect(governedModelCall({...f.base,signal:controller.signal,action:async()=>({})})).rejects.toBeDefined();expect(f.reserve).not.toHaveBeenCalled()})
})

 it('rejects oversized native history before reservation or network dispatch', async () => {
  const f=fixture(); const fetcher=vi.fn();
  const raw=createOpenAiCompatibleAgentProvider({id:'deepseek',model:'deepseek-flash',baseUrl:'https://api.deepseek.com',apiKey:'fixture',fetcher});
  const provider=governAgentProvider(raw,'p',f.base.governance);
  await expect(provider.completeStructuredJson!({systemPrompt:'JSON',userPrompt:'read',nativeTools:{definitions:[],messages:[{role:'user',content:'x'.repeat(4*1024*1024)}]}})).rejects.toMatchObject({deliveryState:'not_sent',billingState:'not_incurred',retryable:false});
  expect(fetcher).not.toHaveBeenCalled();expect(f.reserve).not.toHaveBeenCalled();expect(f.rows.size).toBe(0);
  await expect(governedModelCall({...f.base,action:()=>raw.completeStructuredJson!({systemPrompt:'',userPrompt:'JSON'})})).rejects.toMatchObject({deliveryState:'not_sent',billingState:'not_incurred'});
  expect(f.settle).toHaveBeenLastCalledWith(expect.objectContaining({state:'not_sent'}));expect(fetcher).not.toHaveBeenCalled();
 });
 it('keeps one authorization scope when a conversation reaches proposal generation', async () => {
  const f=fixture(); const raw={...f.base.provider,name:'fixture',reviewKnowledge:vi.fn(),completeStructuredJson:vi.fn(async()=>({value:{text:'answer'}}))};
  const provider=governAgentProvider(raw,'p',f.base.governance);
  for(const purpose of ['conversation','proposal'] as const) await provider.completeStructuredJson!({systemPrompt:'JSON',userPrompt:purpose,operationKey:'turn-1',purpose});
  expect(f.reserve.mock.calls[0]?.[0]).toMatchObject({operation:f.reserve.mock.calls[1]?.[0]?.operation});
  await provider.completeStructuredJson!({systemPrompt:'JSON',userPrompt:'next',operationKey:'turn-2',purpose:'conversation'});
  expect(f.reserve.mock.calls[2]?.[0]?.operation?.id).not.toBe(f.reserve.mock.calls[0]?.[0]?.operation?.id);
 });


it('commits both admission checkpoints in order before transport and fails closed on the second', async () => {
  const f = fixture()
  const phases: string[] = []
  const onAdmitted = async () => { phases.push('session') }
  f.base.governance.authorizeDispatch = async id => {
    phases.push('ledger-' + id)
    if (id === 'aborted') throw new Error('storage unavailable')
  }
  const action = async () => {
    phases.push('dispatch')
    return { usage: { inputTokens: 1 } }
  }
  await expect(governedModelCall({ ...f.base, attemptId: 'aborted', action, onAdmitted })).rejects.toMatchObject({
    deliveryState: 'not_sent', usage: { budgetAttemptIds: ['aborted'] },
  })
  expect(f.settle).toHaveBeenCalledWith({ id: 'aborted', projectId: 'p', state: 'not_sent' })
  await governedModelCall({ ...f.base, attemptId: 'ok', action, onAdmitted })
  expect(phases).toEqual(['session', 'ledger-aborted', 'session', 'ledger-ok', 'dispatch'])
})
