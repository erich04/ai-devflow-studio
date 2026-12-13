// @vitest-environment node
import http from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { digestExecutionJson, parseExecutionJobInput, parseModelCallQuote, REQUEST_TEMPLATE_TOKEN_MARGIN } from '@ai-devflow/shared'
import type { SandboxProvider } from '../sandbox/sandbox-provider'
import { SandboxDeliveryError, SandboxSecurityError } from '../sandbox/sandbox-provider'
import type { CloudBudgetClient } from './cloud-budget'
import { createCloudNativeExecutor } from './cloud-native-executor'
import type { TaskExecutionContext } from './job-runner'

const close: Array<() => Promise<void>> = []
afterEach(async () => { for (const f of close.splice(0)) await f() })
async function proxy(handler: http.RequestListener) {
  const server = http.createServer(handler)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  close.push(async () => { const done = once(server,'close'); server.close(); server.closeAllConnections(); await done })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('TCP required')
  return 'http://127.0.0.1:' + address.port
}
function tool(id: string, name: string, args: unknown) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}
function reply(calls: unknown[], usage = {}) {
  return { choices:[{ message:{ role:'assistant', content:calls.length ? null : 'Verified the edit.',tool_calls:calls },
    finish_reason:calls.length ? 'tool_calls' : 'stop' }], usage }
}
async function context(proxyUrl: string, sandbox: SandboxProvider, signal = new AbortController().signal): Promise<TaskExecutionContext> {
  const input = await parseExecutionJobInput({orgId:'o',projectId:'p',executorKind:'native',sandboxMode:sandbox.kind,idempotencyKey:'k',payload:{prompt:'Edit hello.txt'}})
  return { proxyUrl, sandbox, runToken:'scoped-run-token',handle:{id:'sandbox'},signal,timeoutMs:5000,
    job:{...input,id:'job',status:'leased',attemptCount:1,leaseEpoch:1,leaseOwner:'w',leaseExpiresAt:new Date().toISOString(),
      resultSummary:null,resultDigest:null,failureCode:null,failureMessage:null,createdAt:'',updatedAt:''} }
}
function fixtureSandbox() {
  const files = new Map([['hello.txt','hello']])
  return { kind:'docker' as const, acquire:vi.fn(), release:vi.fn(),
    readFile:vi.fn<SandboxProvider['readFile']>(async (_,path)=>files.get(path) ?? ''),
    writeFile:vi.fn<SandboxProvider['writeFile']>(async (_,path,data)=>{ files.set(path,data.toString()) }),
    exec:vi.fn<SandboxProvider['exec']>(async (_,request)=>{
      if (request.argv[0] === './verify') files.set('verification.log','checked')
      const stdout = request.argv[0] === '/usr/local/bin/python3' ? JSON.stringify(Object.fromEntries(files)) :
        request.argv[0] === 'ls' ? 'hello.txt' : files.get('hello.txt')!
      return { stdout,stderr:'',exitCode:0,timedOut:false,truncated:false }
    }) }
}
describe('cloud native coding executor', () => {
  it('folds closed batches under pressure, keeps the current turn and lets the model retrieve only prior public results', async () => {
    const sandbox = fixtureSandbox()
    const secret = 'sk-' + 'a'.repeat(36)
    sandbox.readFile.mockResolvedValueOnce('early '.repeat(1200) + 'TAIL_MARKER ' + secret)
      .mockResolvedValueOnce('latest '.repeat(1050))
    const replies = [
      reply([tool('first','read_file',{path:'a.txt'})], {prompt_tokens:520,completion_tokens:10}),
      reply([tool('second','read_file',{path:'b.txt'})], {prompt_tokens:3150,completion_tokens:10}),
      reply([tool('recover','read_history',{toolCallId:'first',needle:'TAIL_MARKER'})]),
      reply([]),
    ]
    const sent: string[] = []
    const url = await proxy(async (req,res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      sent.push(Buffer.concat(chunks).toString())
      res.end(JSON.stringify(replies.shift()))
    })
    const result = await createCloudNativeExecutor({ provider:'deepseek',model:'mock',contextTokens:12288 })(await context(url,sandbox))
    expect(sent).toHaveLength(4)
    expect(sent[1]).toContain('TAIL_MARKER')
    expect(sent[2]).toContain('Historical tool evidence')
    const history = JSON.parse(sent[2]!).messages
    expect(history.find((m: {content:string})=>m.content?.includes('Historical tool evidence')))
      .toMatchObject({role:'assistant',reasoning_content:''})
    expect(sent[2]).not.toContain('TAIL_MARKER')
    expect(sent[2]).toContain('latest '.repeat(800))
    expect(sent[3]).toContain('TAIL_MARKER')
    expect(sent.join('')).not.toContain(secret)
    expect(sent.every(body => body.includes('Edit hello.txt'))).toBe(true)
    expect(result.resultSummary.context).toMatchObject({ restoredPages:1, windowTokens:12288 })
    expect(JSON.stringify(result.resultSummary)).not.toContain('TAIL_MARKER')
    expect(sandbox.readFile).toHaveBeenCalledTimes(2)
  })

  it('refuses an oversized pinned request before spending model budget', async () => {
    const sandbox = fixtureSandbox()
    const model = vi.fn<http.RequestListener>((_, res) => res.end(JSON.stringify(reply([]))))
    const ctx = await context(await proxy(model), sandbox)
    ctx.job.payload.prompt = 'big '.repeat(6000)
    await expect(createCloudNativeExecutor({ provider:'openai',model:'mock',contextTokens:12288 })(ctx))
      .rejects.toMatchObject({ code:'CONTEXT_LIMIT' })
    expect(model).not.toHaveBeenCalled()
  })
  it('rejects providers without a compatible chat protocol', () => {
    // @ts-expect-error Verify the runtime boundary for untyped configuration.
    expect(() => createCloudNativeExecutor({provider:'anthropic',model:'mock'})).toThrow('only openai and deepseek')
  })

  it.each([tool('write','write_file',{path:'hello.txt',content:'edit'}), tool('exec','run_command',{argv:['ls']})])(
    'advertises the two read-only tools and rejects an unadvertised $function.name before dispatch', async forbidden => {
      const sandbox = {...fixtureSandbox(), kind:'local_readonly' as const}
      let advertised: string[] = []
      const url = await proxy(async (req, res) => {
        const parts = []
        for await (const part of req) parts.push(part)
        const body = JSON.parse(Buffer.concat(parts).toString())
        advertised = body.tools.map((t: {function:{name:string}}) => t.function.name)
        res.end(JSON.stringify(reply([tool('read','read_file',{path:'hello.txt'}), forbidden])))
      })
      const execute = createCloudNativeExecutor({provider:'openai',model:'mock',maxTurns:1})
      await expect(execute(await context(url,sandbox))).rejects.toThrow('Tool unavailable')
      expect(advertised.sort()).toEqual(['list_files','read_file'])
      expect(sandbox.readFile).not.toHaveBeenCalled()
      expect(sandbox.writeFile).not.toHaveBeenCalled()
      expect(sandbox.exec).not.toHaveBeenCalled()
    })

  it('only offers directory listing when the local provider cannot securely open files', async () => {
    const sandbox = { ...fixtureSandbox(), kind: 'local_readonly' as const, supportsFileRead: false }
    let names: string[] = []
    const url = await proxy(async (request, response) => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      names = JSON.parse(Buffer.concat(chunks).toString()).tools.map((t: { function: { name: string } }) => t.function.name)
      response.end(JSON.stringify(reply([tool('r','read_file',{path:'hello.txt'})])))
    })
    const execute = createCloudNativeExecutor({ provider:'openai', model:'mock', maxTurns:1 })
    await expect(execute(await context(url, sandbox))).rejects.toThrow('Tool unavailable')
    expect(names).toEqual(['list_files'])
    expect(sandbox.readFile).not.toHaveBeenCalled()
  })

  it.each(['duplicate id','unknown tool','missing name','invalid JSON','invalid arguments','invalid finish'])(
    'validates the complete tool batch before side effects (%s)', async problem => {
      const sandbox = fixtureSandbox()
      const calls = [tool('one','write_file',{path:'hello.txt',content:'changed'}),tool('two','list_files',{})]
      const last = calls[1]!
      if (problem === 'duplicate id') last.id = 'one'
      if (problem === 'unknown tool') last.function.name = 'other'
      if (problem === 'missing name') last.function.name = ''
      if (problem === 'invalid JSON') last.function.arguments = '{'
      if (problem === 'invalid arguments') last.function.arguments = '{"unknown":1}'
      const data = reply(calls)
      if (problem === 'invalid finish') data.choices[0]!.finish_reason = 'stop'
      const url = await proxy((_,res)=>res.end(JSON.stringify(data)))
      await expect(createCloudNativeExecutor({provider:'openai',model:'mock'})(await context(url,sandbox))).rejects.toThrow()
      expect(sandbox.writeFile).not.toHaveBeenCalled()
      expect(sandbox.exec).not.toHaveBeenCalled()
    })

  it.each([new SandboxSecurityError('File denied'),new Error('Sandbox transport lost')])('propagates fatal sandbox errors', async error => {
    const sandbox = fixtureSandbox()
    sandbox.readFile.mockRejectedValue(error)
    let turns = 0
    const url = await proxy((_,res)=>res.end(JSON.stringify(reply(turns++ ? [] : [tool('one','read_file',{path:'hello.txt'})]))))
    await expect(createCloudNativeExecutor({provider:'openai',model:'mock'})(await context(url,sandbox))).rejects.toBe(error)
    expect(turns).toBe(1)
  })

  it('preserves DeepSeek tool continuity and redacts tool output and final text', async () => {
    const sandbox = fixtureSandbox()
    const sensitive = 'API_KEY=' + 'sample-sensitive-text' + ' scoped-run-token'
    sandbox.readFile.mockResolvedValue(sensitive)
    const first = reply([tool('one','read_file',{path:'hello.txt'})])
    const providerField = 'provider-continuation-fixture'
    Object.assign(first.choices[0]!.message, {reasoning_content:providerField})
    const final = reply([])
    final.choices[0]!.message.content = sensitive
    const requests: string[] = []
    const url = await proxy(async (req,res)=>{
      const parts = []
      for await (const part of req) parts.push(part)
      requests.push(Buffer.concat(parts).toString())
      res.end(JSON.stringify(requests.length === 1 ? first : final))
    })
    const receipt = await createCloudNativeExecutor({provider:'deepseek',model:'mock'})(await context(url,sandbox))
    const {messages} = JSON.parse(requests[1]!)
    expect(messages.at(-2).reasoning_content).toBe(providerField)
    for (const value of [messages.at(-1).content,receipt.resultSummary.finalMessage]) {
      expect(value).not.toContain('sample-sensitive-text')
      expect(value).not.toContain('scoped-run-token')
    }
  })
  it('fails on an unreadable workspace inventory before applying a model edit', async () => {
    const sandbox = fixtureSandbox()
    sandbox.exec.mockImplementation(async (_, request) => {
      expect(request.argv.at(-1)).toContain('onerror=unreadable')
      return { exitCode:1, stdout:'', stderr:'Permission denied', timedOut:false, truncated:false }
    })
    const url = await proxy((_,res) => res.end(JSON.stringify(reply([tool('edit','write_file',{path:'doc',content:'value'})]))))
    await expect(createCloudNativeExecutor({provider:'openai',model:'mock'})(await context(url,sandbox))).rejects.toThrow('inventory failed')
    expect(sandbox.writeFile).not.toHaveBeenCalled()
  })
  it('distinguishes missing completion counts and unreported cache reads from measured zeros', async () => {
    const responses = [
      reply([tool('files','list_files',{})], {prompt_tokens:10,completion_tokens:0,prompt_tokens_details:{cached_tokens:0}}),
      reply([], {prompt_tokens:11}),
    ]
    const url = await proxy((_,res) => res.end(JSON.stringify(responses.shift())))
    const result = await createCloudNativeExecutor({provider:'openai',model:'mock'})(await context(url,fixtureSandbox()))
    expect(result.resultSummary.usage).toEqual({calls:2,missingCalls:0,partialCalls:1,missingCacheCalls:1,
      promptTokens:21,completionTokens:null,cacheHitTokens:null,
      reported:{promptTokens:21,completionTokens:0,cacheHitTokens:0}})
  })
  it('runs sandbox tools, sends only scoped credentials and hashes the actual multi-turn result', async () => {
    const sandbox = fixtureSandbox()
    const responses = [
      reply([tool('a','list_files',{}),tool('b','read_file',{path:'hello.txt'})], {prompt_tokens:10, completion_tokens:5, prompt_cache_hit_tokens:4}),
      reply([tool('c','write_file',{path:'hello.txt',content:'hola'})], {prompt_tokens:20,completion_tokens:9,prompt_tokens_details:{cached_tokens:7}}),
      reply([tool('d','run_command',{argv:['./verify','hello.txt']})]), reply([]),
    ]
    const seen: Array<{ path?: string; headers:http.IncomingHttpHeaders; messages:{role:string;content:string}[]; tools:unknown[] }> = []
    const url = await proxy(async (req,res) => {
      const chunks = []
      for await (const part of req) chunks.push(part)
      seen.push({ ...JSON.parse(Buffer.concat(chunks).toString()), path:req.url, headers:req.headers })
      res.end(JSON.stringify(responses.shift()))
    })
    const result = await createCloudNativeExecutor({provider:'openai',model:'mock'})(await context(url,sandbox))
    expect(result.resultSummary).toEqual({provider:'openai',model:'mock',turns:4,toolCalls:4,changedFiles:['hello.txt','verification.log'],
      traceId:expect.any(String), omittedOperations:0,
      operations:['model_request','list_files','read_file','model_request','write_file','model_request','run_command','model_request']
        .map(operation=>expect.objectContaining({operation,traceId:result.resultSummary.traceId,status:'ok'})),
      timing:expect.objectContaining({activeRatioPct:expect.any(Number)}), toolTimeoutDecisions:[],
      context:expect.objectContaining({windowTokens:65536, collapsedSpans:0}),
      usage:{calls:4,missingCalls:2,partialCalls:0,missingCacheCalls:2,
        promptTokens:null,completionTokens:null,cacheHitTokens:null,
        reported:{promptTokens:30,completionTokens:14,cacheHitTokens:11}},finalMessage:'Verified the edit.'})
    expect(result.resultDigest).toBe(await digestExecutionJson(result.resultSummary))
    expect(sandbox.readFile).toHaveBeenCalledOnce()
    expect(sandbox.writeFile).toHaveBeenCalledWith({id:'sandbox'},'hello.txt','hola',expect.any(Object))
    expect(sandbox.exec.mock.calls.map(([,request])=>request.argv).filter(args=>args[0] !== '/usr/local/bin/python3'))
      .toEqual([['ls'],['./verify','hello.txt']])
    expect(seen).toHaveLength(4)
    for (const request of seen) {
      expect(request.path).toBe('/v1/llm/openai/chat/completions')
      expect(request.headers['x-devflow-run-token']).toBe('scoped-run-token')
      expect(request.headers['x-devflow-trace-id']).toBe(result.resultSummary.traceId)
      expect(request.headers.authorization).toBeUndefined()
      expect(request.headers['x-api-key']).toBeUndefined()
      expect(request.tools).toHaveLength(5)
    }
    expect(seen[3]?.messages.at(-1)?.content).toContain('hola')
    expect(JSON.stringify([...sandbox.readFile.mock.calls,...sandbox.writeFile.mock.calls,...sandbox.exec.mock.calls])).not.toContain('scoped-run-token')
  })

  it('bounds tool previews and stops after maxTurns', async () => {
    const sandbox = fixtureSandbox()
    sandbox.readFile.mockResolvedValue(Buffer.alloc(100_000, 65))
    const requests: string[] = []
    const url = await proxy(async (req,res) => {
      const chunks = []
      for await (const part of req) chunks.push(part)
      requests.push(Buffer.concat(chunks).toString())
      res.end(JSON.stringify(reply([tool('a','read_file',{path:'big.txt'})])))
    })
    const execute = createCloudNativeExecutor({provider:'deepseek',model:'mock',maxTurns:2,maxToolOutputBytes:32})
    await expect(execute(await context(url,sandbox))).rejects.toThrow('turn limit')
    expect(requests).toHaveLength(2)
    expect(requests[1]).toContain('[truncated]')
    expect(requests[1]).not.toContain('A'.repeat(33))
  })
  it.each(['fetch','tool'])('aborts an in-flight %s on fencing and issues no more model requests', async where => {
    const sandbox = fixtureSandbox()
    let enter!: () => void, finish!: (text: string) => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const pending = new Promise<string>(resolve => { finish = resolve })
    sandbox.readFile.mockImplementation(() => { enter(); return pending })
    let turns = 0
    const url = await proxy((_,res) => {
      turns++
      if (where === 'fetch') enter()
      else res.end(JSON.stringify(reply([tool('read','read_file',{path:'hello.txt'})])))
    })
    const c = new AbortController()
    const ctx = await context(url,sandbox,c.signal)
    const result = createCloudNativeExecutor({provider:'openai',model:'mock'})(ctx)
    await entered
    c.abort(new Error('FENCED'))
    await expect(result).rejects.toThrow('FENCED')
    finish('late')
    expect(turns).toBe(1)
  })

  it.each([
    ['prompt', { prompt: 'Inspect hello.txt' }],
    ['legacy task', { task: 'Inspect hello.txt' }],
  ] as const)('accepts %s native job payload and rejects missing prompt/task', async (_label, payload) => {
    const sandbox = fixtureSandbox()
    let seenUserMessage = ''
    const url = await proxy(async (req, res) => {
      const chunks = []
      for await (const part of req) chunks.push(part)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: Array<{ role: string; content: string }> }
      seenUserMessage = body.messages.find((message) => message.role === 'user')?.content ?? ''
      res.end(JSON.stringify(reply([])))
    })
    const base = await context(url, sandbox)
    const input = await parseExecutionJobInput({
      orgId: 'o',
      projectId: 'p',
      executorKind: 'native',
      sandboxMode: sandbox.kind,
      idempotencyKey: 'k-payload',
      payload,
    })
    const execute = createCloudNativeExecutor({ provider: 'openai', model: 'mock' })
    const result = await execute({ ...base, job: { ...base.job, ...input } })
    expect(seenUserMessage).toBe('Inspect hello.txt')
    expect(result.resultSummary.finalMessage).toBe('Verified the edit.')

    const invalidInput = await parseExecutionJobInput({
      orgId: 'o',
      projectId: 'p',
      executorKind: 'native',
      sandboxMode: sandbox.kind,
      idempotencyKey: 'k-empty',
      payload: {},
    })
    await expect(execute({ ...base, job: { ...base.job, ...invalidInput } })).rejects.toThrow('Invalid native job prompt')
  })
})

describe('native tool timeout handling', () => {
  it.each(['write_file', 'run_command'] as const)('records unknown delivery immediately when stopping an in-flight %s', async name => {
    const sandbox = fixtureSandbox(), controller = new AbortController()
    const mutate = vi.fn(async () => { controller.abort(new Error('stopped')); throw controller.signal.reason })
    if (name === 'write_file') sandbox.writeFile.mockImplementation(mutate)
    else {
      const exec = sandbox.exec.getMockImplementation()!
      sandbox.exec.mockImplementation((handle, req) => req.argv[0] === 'task' ? mutate() : exec(handle, req))
    }
    const args = name === 'run_command' ? { argv: ['task'] } : { path: 'a.txt', content: 'x' }
    const url = await proxy((_, res) => res.end(JSON.stringify(reply([tool('t', name, args)]))))
    const ctx = await context(url, sandbox, controller.signal)
    ctx.toolTimeoutDecisions = []
    const run = createCloudNativeExecutor({ provider: 'openai', model: 'mock' })(ctx)
    await expect(run).rejects.toThrow('stopped')
    expect(ctx.toolTimeoutDecisions).toEqual([expect.objectContaining({ toolName: name, attempt: 0,
      sideEffectClass: 'non_idempotent_write', deliveryState: 'unknown_delivery', retry: false, action: 'probe_or_confirm' })])
    expect(mutate).toHaveBeenCalledOnce()
  })

  it.each(['timed_out', 'unknown_delivery'] as const)('retries a read once on %s and records that decision', async state => {
    const sandbox = fixtureSandbox()
    sandbox.readFile.mockRejectedValueOnce(new SandboxDeliveryError(state))
    let turns = 0
    const url = await proxy((_,res) => res.end(JSON.stringify(reply(turns++ ? [] : [tool('r','read_file',{path:'hello.txt'})]))))
    const result = await createCloudNativeExecutor({provider:'openai',model:'mock'})(await context(url,sandbox))
    expect(sandbox.readFile).toHaveBeenCalledTimes(2)
    expect(result.resultSummary.toolTimeoutDecisions).toEqual([expect.objectContaining({
      toolName:'read_file', attempt:0, deliveryState:state, sideEffectClass:'read_only', retry:true,
    })])
  })

  it.each(['list_files','write_file','run_command'] as const)('stops at the retry bound for %s', async name => {
    const sandbox = fixtureSandbox()
    const exec = sandbox.exec.getMockImplementation()!
    let count = 0
    sandbox.exec.mockImplementation((handle, req) => {
      if (req.argv[0] === '/usr/local/bin/python3') return exec(handle, req)
      count++
      return Promise.resolve({timedOut:true,exitCode:null,stdout:'',stderr:'',truncated:false})
    })
    sandbox.writeFile.mockRejectedValue(new SandboxDeliveryError('unknown_delivery'))
    const args = name === 'write_file' ? { path:'file', content:'x' } : name === 'run_command' ? { argv:['task'] } : {}
    const url = await proxy((_,res) => res.end(JSON.stringify(reply([tool('t',name,args)]))))
    const ctx = await context(url,sandbox)
    ctx.toolTimeoutDecisions = []
    await expect(createCloudNativeExecutor({provider:'openai',model:'mock'})(ctx)).rejects.toThrow(
      name === 'list_files' ? 'auto_retry_limit_reached' : 'non_idempotent_timeout_requires_verification')
    expect(sandbox.writeFile).toHaveBeenCalledTimes(name === 'write_file' ? 1 : 0)
    expect(count).toBe(name === 'list_files' ? 2 : name === 'run_command' ? 1 : 0)
    expect(ctx.toolTimeoutDecisions.at(-1)).toMatchObject({toolName:name,retry:false,action:'probe_or_confirm'})
  })
})

describe('per-turn cloud accounting', () => {
  function client() {
    return { reserve:vi.fn<CloudBudgetClient['reserve']>().mockResolvedValue({accepted:true}),
      settle:vi.fn<CloudBudgetClient['settle']>().mockResolvedValue(undefined) }
  }
  const route = {
    providerId: 'deepseek',
    model: 'deepseek-v4-pro',
    choice: 'fallback',
    probe: false,
    timeoutMs: 500,
    notSentRetries: 2,
  } as const
  const modelOptions = { provider: 'deepseek', model: 'deepseek-flash' } as const

  it('uses a fresh priced reservation on each proven pre-dispatch retry and preserves the actual routes', async () => {
    const budget = client()
    budget.reserve.mockResolvedValue({ accepted: true, route })
    const bodies: string[] = []
    const url = await proxy(async (req, res) => {
      const chunks = []
      for await (const part of req) chunks.push(part)
      bodies.push(Buffer.concat(chunks).toString())
      if (bodies.length <= 2) {
        res.writeHead(502, { 'x-devflow-egress-delivery': 'not_sent' })
        return res.end(JSON.stringify({ error: 'credential_unavailable' }))
      }
      res.end(JSON.stringify(reply([], { prompt_tokens: 20, completion_tokens: 3 })))
    })
    const run = createCloudNativeExecutor({ ...modelOptions, budgetClient: budget })
    const { resultSummary } = await run(await context(url, fixtureSandbox()))
    expect(bodies.map((body) => JSON.parse(body).model)).toEqual([route.model, route.model, route.model])
    expect(new Set(budget.reserve.mock.calls.map(([q]) => q.id)).size).toBe(3)
    expect(budget.settle.mock.calls.map(([s, outcome]) => [s.state, outcome])).toEqual([
      ['not_sent', 'ignored'],
      ['not_sent', 'ignored'],
      ['completed', 'ok'],
    ])
    expect(resultSummary).toMatchObject({
      model: route.model,
      usage: { calls: 1 },
      gatewayRoutes: [
        { choice: 'fallback', outcome: 'ignored' },
        { choice: 'fallback', outcome: 'ignored' },
        { choice: 'fallback', model: route.model, outcome: 'ok' },
      ],
    })
    expect(
      (resultSummary.operations as { operation: string }[]).filter((op) => op.operation === 'model_backoff'),
    ).toHaveLength(2)
  })
  it.each([
    'dropped',
    'stall',
    'provider_error',
    'throttled',
    'denied',
    'malformed',
    'cancel',
    'usage',
    'limit',
  ] as const)('does not replay an ambiguous or disallowed dispatch (%s)', async (scenario) => {
    const budget = client()
    const controller = new AbortController()
    budget.reserve.mockResolvedValue({ accepted: true, route: { ...route, timeoutMs: 250 } })
    const handler = vi.fn<http.RequestListener>((req, res) => {
      if (scenario === 'dropped') return req.socket.destroy()
      if (scenario === 'stall') return
      if (scenario === 'cancel') {
        controller.abort()
        return
      }
      if (scenario === 'malformed') return res.end('{')
      if (scenario === 'throttled' || scenario === 'provider_error') {
        res.statusCode = scenario === 'throttled' ? 429 : 503
        return res.end(JSON.stringify({ error: 'credential_unavailable' }))
      }
      res.writeHead(scenario === 'denied' ? 403 : 502, { 'x-devflow-egress-delivery': 'not_sent' })
      res.end(
        JSON.stringify({
          error: scenario === 'denied' ? 'host_denied' : 'credential_unavailable',
          ...(scenario === 'usage' && { usage: { prompt_tokens: 16, completion_tokens: 2 } }),
        }),
      )
    })
    const run = createCloudNativeExecutor({ ...modelOptions, budgetClient: budget })
    const ctx = await context(await proxy(handler), fixtureSandbox(), controller.signal)
    await expect(run(ctx)).rejects.toThrow()
    expect(handler).toHaveBeenCalledTimes(scenario === 'limit' ? 3 : 1)
    const outcome = {
      dropped: 'unavailable',
      stall: 'timeout',
      provider_error: 'unavailable',
      throttled: 'throttled',
      denied: 'ignored',
      malformed: 'invalid_response',
      cancel: 'ignored',
      usage: 'ignored',
      limit: 'ignored',
    }[scenario]
    expect(budget.settle.mock.calls.at(-1)?.[1]).toBe(outcome)
    expect(budget.settle.mock.calls.at(-1)?.[0].state).toBe(
      ['limit', 'denied'].includes(scenario) ? 'not_sent' : 'failed',
    )
  })
  it('blocks provider tier substitution without attaching usage to the wrong tariff', async () => {
    const budget = client()
    budget.reserve.mockResolvedValue({ accepted: true, route })
    const handler = vi.fn<http.RequestListener>((_, res) =>
      res.end(JSON.stringify({ ...reply([], { prompt_tokens: 20, completion_tokens: 4 }), model: modelOptions.model })),
    )
    const run = createCloudNativeExecutor({ ...modelOptions, budgetClient: budget })
    await expect(run(await context(await proxy(handler), fixtureSandbox()))).rejects.toMatchObject({
      code: 'MODEL_ID_MISMATCH',
    })
    expect(handler).toHaveBeenCalledOnce()
    expect(budget.settle).toHaveBeenCalledWith(expect.objectContaining({ state: 'failed' }), 'invalid_response')
    expect(budget.settle.mock.calls[0]![0].usage).toBeUndefined()
  })
  it('honors an open circuit without settling an unreserved call', async () => {
    const budget = client()
    budget.reserve.mockResolvedValue({ accepted: false, gatewayBlock: 'circuit_open' })
    const handler = vi.fn<http.RequestListener>((_, res) => res.end('unexpected'))
    const run = createCloudNativeExecutor({ ...modelOptions, budgetClient: budget })
    await expect(run(await context(await proxy(handler), fixtureSandbox()))).rejects.toMatchObject({
      code: 'MODEL_CIRCUIT_OPEN',
    })
    expect(handler).not.toHaveBeenCalled()
    expect(budget.settle).not.toHaveBeenCalled()
  })
  it('does not send or retry after a denied backoff reservation', async () => {
    const budget = client()
    budget.reserve.mockResolvedValueOnce({ accepted: true, route }).mockResolvedValue({ accepted: false })
    const handler = vi.fn<http.RequestListener>((_, res) => {
      res.writeHead(502, { 'x-devflow-egress-delivery': 'not_sent' })
      res.end(JSON.stringify({ error: 'credential_unavailable' }))
    })
    const run = createCloudNativeExecutor({ ...modelOptions, budgetClient: budget })
    await expect(run(await context(await proxy(handler), fixtureSandbox()))).rejects.toMatchObject({
      code: 'BUDGET_BLOCKED',
    })
    expect(handler).toHaveBeenCalledOnce()
    expect(budget.settle).toHaveBeenCalledOnce()
  })
  it.each(['recovered', 'twice', 'other'] as const)('retries one explicit overflow without repeating tools (%s)', async scenario => {
    const budget = client()
    const sandbox = fixtureSandbox()
    sandbox.readFile.mockResolvedValue('log '.repeat(1300))
    const wire: string[] = []
    const url = await proxy(async (req,res) => {
      const chunks = []
      for await (const part of req) chunks.push(part)
      wire.push(Buffer.concat(chunks).toString())
      if (wire.length === 1) return res.end(JSON.stringify(reply([tool('a','read_file',{path:'a.txt'})])))
      if (wire.length === 2) return res.end(JSON.stringify(reply([tool('b','write_file',{path:'hello.txt',content:'new'})])))
      if (wire.length === 3 || scenario === 'twice') {
        res.statusCode = 400
        return res.end(JSON.stringify({error:{code:scenario === 'other' ? 'invalid_request' : 'context_length_exceeded'}}))
      }
      res.end(JSON.stringify(reply([])))
    })
    const result = createCloudNativeExecutor({ provider:'openai', model:'mock', budgetClient:budget })(await context(url,sandbox))
    if (scenario === 'recovered') await expect(result).resolves.toMatchObject({resultSummary:{context:{reactiveRetries:1},
      usage:{calls:4,missingCalls:4,partialCalls:0,promptTokens:null,completionTokens:null,cacheHitTokens:null,
        reported:{promptTokens:null,completionTokens:null,cacheHitTokens:null}}}})
    else await expect(result).rejects.toThrow()
    expect(wire).toHaveLength(scenario === 'other' ? 3 : 4)
    if (wire.length === 4) expect(wire[3]).toContain('Historical tool evidence')
    expect(sandbox.writeFile).toHaveBeenCalledOnce()
    expect(budget.settle).toHaveBeenCalledTimes(wire.length)
    expect(new Set(budget.reserve.mock.calls.map(([q]) => q.id)).size).toBe(wire.length)
  })
  it.each(['openai','deepseek'] as const)('reserves and settles each %s call with its wire cap and reported usage', async provider => {
    const budget = client()
    const requests: string[] = []
    const url = await proxy(async (req,res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      requests.push(Buffer.concat(chunks).toString())
      const usage = provider === 'deepseek' ? {prompt_cache_hit_tokens:4,prompt_cache_miss_tokens:6} : {prompt_tokens_details:{cached_tokens:4}}
      res.end(JSON.stringify(reply(requests.length === 1 ? [tool('r','list_files',{})] : [], {prompt_tokens:10,completion_tokens:3,...usage})))
    })
    await createCloudNativeExecutor({provider,model:'mock',budgetClient:budget})(await context(url,fixtureSandbox()))
    expect(budget.reserve).toHaveBeenCalledTimes(2)
    expect(budget.settle).toHaveBeenCalledTimes(2)
    const [first, second] = budget.reserve.mock.calls
    expect(first![0].id).not.toBe(second![0].id)
    expect(budget.settle.mock.invocationCallOrder[0]).toBeLessThan(budget.reserve.mock.invocationCallOrder[1]!)
    for (const [i, body] of requests.entries()) {
      const quote = budget.reserve.mock.calls[i]![0]
      expect(quote.maxOutputTokens).toBe(JSON.parse(body)[provider === 'openai' ? 'max_completion_tokens' : 'max_tokens'])
      expect(quote.inputTokens).toBeGreaterThanOrEqual(Buffer.byteLength(body))
      expect(budget.settle.mock.calls[i]![0]).toMatchObject({id:quote.id,projectId:'p',state:'completed',
        usage:{inputTokens:10,outputTokens:3,cacheReadTokens:4,cacheMissTokens:6}})
    }
  })

  it.each(['reserve error','org blocked','budget blocked','pre-send abort','network error','HTTP error','settlement error'] as const)(
    'accounts for %s and prevents any further dispatch', async scenario => {
      const budget = client(), controller = new AbortController()
      const upstream = vi.fn<http.RequestListener>((req,res) => {
        if (scenario === 'network error') { req.socket.destroy(); return }
        res.statusCode = scenario === 'HTTP error' ? 429 : 200
        res.end(JSON.stringify(reply([], {prompt_tokens:4,completion_tokens:2})))
      })
      const url = await proxy(upstream)
      if (scenario === 'reserve error') budget.reserve.mockRejectedValue(new Error('service offline'))
      if (scenario === 'org blocked') budget.reserve.mockResolvedValue({accepted:false,orgQuota:{reason:'concurrency',warning:false}})
      if (scenario === 'budget blocked') budget.reserve.mockResolvedValue({accepted:false})
      if (scenario === 'pre-send abort') budget.reserve.mockImplementation(async () => {controller.abort(); return {accepted:true}})
      if (scenario === 'settlement error') budget.settle.mockRejectedValue(new Error('offline'))
      const ctx = await context(url,fixtureSandbox(),controller.signal)
      const call = createCloudNativeExecutor({provider:'openai',model:'mock',budgetClient:budget})(ctx)
      const blocked = ['reserve error','org blocked','budget blocked'].includes(scenario)
      if (blocked) await expect(call).rejects.toThrow(scenario === 'org blocked' ? 'ORG_QUOTA_BLOCKED' : 'BUDGET_BLOCKED')
      else await expect(call).rejects.toThrow()
      expect(upstream).toHaveBeenCalledTimes(blocked || scenario === 'pre-send abort' ? 0 : 1)
      const expectedSettlements = scenario === 'settlement error' ? 2 : blocked && scenario !== 'reserve error' ? 0 : 1
      expect(budget.settle).toHaveBeenCalledTimes(expectedSettlements)
      const settlement = budget.settle.mock.calls[0]?.[0]
      if (scenario === 'pre-send abort' || scenario === 'reserve error') expect(settlement).toMatchObject({id:budget.reserve.mock.calls[0]![0].id,state:'not_sent'})
      if (scenario === 'network error') expect(settlement).toMatchObject({state:'failed'})
      if (scenario === 'HTTP error') expect(settlement).toMatchObject({state:'failed',usage:{inputTokens:4,outputTokens:2}})
      if (scenario === 'settlement error') expect(settlement).toMatchObject({state:'completed'})
    })

  it('releases a reservation whose acknowledgement was lost, without sending a model request', async () => {
    const budget = client(), reservations = new Set<string>()
    budget.reserve.mockImplementation(async quote => { reservations.add(quote.id); throw new Error('response lost') })
    budget.settle.mockImplementation(async receipt => {
      expect(receipt.state).toBe('not_sent')
      expect(receipt.usage).toBeUndefined()
      expect(reservations.delete(receipt.id)).toBe(true)
    })
    const upstream = vi.fn<http.RequestListener>((_, res) => res.end())
    const run = createCloudNativeExecutor({ provider:'openai', model:'mock', budgetClient:budget })
    await expect(run(await context(await proxy(upstream),fixtureSandbox()))).rejects.toMatchObject({ code:'BUDGET_BLOCKED' })
    expect(reservations.size).toBe(0)
    expect(upstream).not.toHaveBeenCalled()
  })

  it('retries the identical settlement once without replaying the provider request', async () => {
    const budget = client()
    budget.settle.mockRejectedValueOnce(new Error('lost response'))
    const upstream = vi.fn<http.RequestListener>((_,res) => res.end(JSON.stringify(reply([], { prompt_tokens:10,completion_tokens:3 }))))
    const run = createCloudNativeExecutor({provider:'openai',model:'mock',budgetClient:budget})
    await run(await context(await proxy(upstream),fixtureSandbox()))
    expect(budget.reserve).toHaveBeenCalledOnce()
    expect(upstream).toHaveBeenCalledOnce()
    expect(budget.settle.mock.calls).toHaveLength(2)
    expect(budget.settle.mock.calls[0]).toEqual(budget.settle.mock.calls[1])
  })

  it.each([0, 1])('checks the serialized OpenAI budget boundary before admission (excess bytes %i)', async excess => {
    const budget = client()
    let turns = 0
    const url = await proxy(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const request = JSON.parse(Buffer.concat(chunks).toString())
      if (++turns === 5) { res.end(JSON.stringify(reply([]))); return }
      // Use distinct observations to isolate serialization from the repeated-read guard.
      const calls = [tool('t' + turns, 'read_file', {path:'sample'+turns+'.txt'})]
      const result = reply(calls)
      const message = Object.assign(result.choices[0]!.message, { reasoning_content: '' })
      const output = ''
      const next = { ...request, messages: [...request.messages, message, {role:'tool',tool_call_id:'t' + turns,content:output}] }
      const bytes = turns < 4 ? 500_000 : 2_000_000 + excess - REQUEST_TEMPLATE_TOKEN_MARGIN - Buffer.byteLength(JSON.stringify(next))
      message.reasoning_content = 'a'.repeat(bytes)
      res.end(JSON.stringify(result))
    })
    // Isolate the hard wire ceiling from the earlier context-window policy.
    const run = createCloudNativeExecutor({ provider:'openai',model:'mock',contextTokens:1000000,budgetClient:budget })(await context(url,fixtureSandbox()))
    if (excess) await expect(run).rejects.toThrow('Model context exceeds size limit')
    else await expect(run).resolves.toHaveProperty('resultSummary')
    expect(turns).toBe(excess ? 4 : 5)
    expect(budget.reserve).toHaveBeenCalledTimes(turns)
    const quotes = budget.reserve.mock.calls.map(([quote]) => parseModelCallQuote(quote))
    if (!excess) expect(quotes.at(-1)?.inputTokens).toBe(2_000_000)
  })
})

it('requires an operator plan for verified tasks even if the model would return success', async () => {
  const ctx = await context(await proxy((_, res) => res.end(JSON.stringify(reply([])))), fixtureSandbox())
  ctx.job.payload.deliveryDigest = 'b'.repeat(64)
  await expect(createCloudNativeExecutor({provider:'openai',model:'mock'})(ctx)).rejects.toMatchObject({code:'PLAN_UNAVAILABLE'})
})

it('rechecks the frozen candidate after bounded repair and keeps private answers and code out of the receipt', async () => {
  const { prepareDelivery, publishDeliveryPlan } = await import('./verified-delivery')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delivery-'))
  close.push(() => rm(dir, { recursive:true, force:true }))
  const deliveryDigest = await publishDeliveryPlan(dir, {
    version:1, orgId:'o', projectId:'p', entry:'main.py', files:{'main.py':'old'},
    criteria:[{ id:'AC', requirement:'normalize output', examples:[{argv:['example'],before:'old',after:'hidden-value'}] }],
  })
  const records: string[] = []
  const responses = [reply([]), reply([tool('fix','write_file',{path:'main.py',content:'fixed-source'})]), reply([])]
  const url = await proxy(async (req,res) => {
    const parts = []
    for await (const part of req) parts.push(part)
    records.push(Buffer.concat(parts).toString())
    res.end(JSON.stringify(responses.shift()))
  })
  const ctx = await context(url, fixtureSandbox())
  ctx.job.payload.deliveryDigest = deliveryDigest
  const executor = createCloudNativeExecutor({provider:'openai',model:'mock',
    delivery: (ctx, digest) => prepareDelivery(dir, ctx.job, digest, async files => ({
      stdout:files['main.py']==='old'?'old':'hidden-value',stderr:'',exitCode:0,timedOut:false,truncated:false,
    }))})
  const result = await executor(ctx)
  expect(result.resultSummary).toMatchObject({ turns:3, changedFiles:['main.py'],
    verification:{status:'passed',repairRounds:1,deliveryDigest,cases:[{id:'AC.1',passed:true}]} })
  expect(result.resultSummary).toMatchObject({
    verification:{repairs:[{failed:[{id:'AC.1',layer:'cli',reason:'unexpected_result',dimension:'stdout',inspect:['main.py']}]}]},
    executionPlan:{source:'criteria',steps:[{criterionId:'AC',files:['main.py']}]},
  })
  expect(records[1]).toContain('AC.1')
  expect(records[1]).toContain('unexpected_result')
  expect(records.join('')).not.toContain('hidden-value')
  expect(JSON.stringify(result)).not.toMatch(/fixed-source|hidden-value|Verified the edit/)
})

it('accepts a bounded agent plan and stops a repeated failed revision before another verifier run', async () => {
  const { prepareDelivery, publishDeliveryPlan } = await import('./verified-delivery')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delivery-stop-'))
  close.push(() => rm(dir, { recursive:true, force:true }))
  const deliveryDigest = await publishDeliveryPlan(dir, {
    version:1, orgId:'o', projectId:'p', entry:'main.py', files:{'main.py':'old'},
    criteria:[{ id:'AC', requirement:'normalize output', examples:[{argv:['example'],before:'old',after:'hidden-value'}] }],
  })
  const check = vi.fn(async () => ({ stdout:'old',stderr:'',exitCode:0,timedOut:false,truncated:false }))
  const plan = tool('plan','set_plan',{ steps:[{criterionId:'AC',files:['main.py']}] })
  const invalid = tool('bad','set_plan',{steps:[{criterionId:'AC',files:['outside.py']}]})
  const responses = [reply([invalid,tool('write','write_file',{path:'main.py',content:'ignored'})]),reply([plan]), reply([]), reply([]), reply([])]
  const ctx = await context(await proxy((_,res) => res.end(JSON.stringify(responses.shift()))), fixtureSandbox())
  ctx.job.payload.deliveryDigest = deliveryDigest
  const run = createCloudNativeExecutor({provider:'openai',model:'mock',
    delivery: (ctx, digest) => prepareDelivery(dir, ctx.job, digest, check)})
  await expect(run(ctx)).rejects.toMatchObject({ code:'VERIFICATION_FAILED',
    evidence:{ stopReason:'unchanged_candidate', executionPlan:{ source:'agent' } } })
  expect(ctx.sandbox.writeFile).toHaveBeenCalledTimes(1)
  expect(check).toHaveBeenCalledTimes(2)
  expect(responses).toHaveLength(1)
})

it('classifies a denied model request without relaying proxy details or upstream text', async () => {
  for (const sent of [false,true]) {
    const url = await proxy((_,res)=>{
      res.writeHead(403, sent ? {} : {'x-devflow-egress-delivery':'not_sent'})
      res.end(JSON.stringify({error:'ssrf_dns_blocked',message:'private'}))
    })
    const result = createCloudNativeExecutor({provider:'deepseek',model:'mock'})(await context(url,fixtureSandbox()))
    const failure = await result.catch(error=>error)
    expect(failure).toMatchObject({code:sent?'MODEL_REQUEST_FAILED':'MODEL_NOT_SENT',evidence:{httpStatus:403}})
    expect(failure.evidence.reason).toBe(sent?'request_failed':'ssrf_dns_blocked')
    expect(JSON.stringify(failure)).not.toContain('private')
  }
})

it.each([false,true])('detects unchanged read cycles after a nudge but accepts changed observations (%s)',async changed=>{
  const sandbox = fixtureSandbox()
  sandbox.readFile.mockImplementation(async()=>changed && sandbox.readFile.mock.calls.length===7?'new':'same')
  const bodies:string[] = []
  const url = await proxy(async(req,res)=>{
    const chunks = []
    for await (const part of req) chunks.push(part)
    bodies.push(Buffer.concat(chunks).toString())
    const i=bodies.length
    res.end(JSON.stringify(reply(i<8?[tool('query'+i,'read_file',{path:i%2?'a.txt':'b.txt'})]:[])))
  })
  const run = createCloudNativeExecutor({provider:'deepseek',model:'mock',maxTurns:12})(await context(url,sandbox))
  if (!changed) await expect(run).rejects.toMatchObject({code:'NO_PROGRESS',evidence:{turns:7,
    stopReason:'repeated_observation',toolCounts:{read_file:7}}})
  else await expect(run).resolves.toMatchObject({resultSummary:{turns:8}})
  expect(bodies[6]).toContain('Repeated reads returned the same results')
})

it('keeps a bounded, content-free diagnosis at the turn limit',async()=>{
  const url = await proxy((_,res)=>res.end(JSON.stringify(reply([tool('r','read_file',{path:'sensitive.txt'})]))))
  const run = createCloudNativeExecutor({provider:'deepseek',model:'mock',maxTurns:2})(await context(url,fixtureSandbox()))
  const failure = await run.catch(error=>error)
  expect(failure).toMatchObject({code:'TURN_LIMIT',evidence:{turns:2,toolCounts:{read_file:2},context:{windowTokens:65536}}})
  expect(JSON.stringify(failure)).not.toContain('sensitive.txt')
})

it('keeps one current checkpoint, complete command identities and the return status across folds',async()=>{
  const sandbox = fixtureSandbox()
  sandbox.exec.mockImplementation(async(_,cmd)=>({stdout:cmd.argv[0]==='/usr/local/bin/python3'?'{}':'audit '.repeat(1120),stderr:'',truncated:false,exitCode:0,timedOut:false}))
  const bodies:string[]=[]
  const url = await proxy(async(req,res)=>{
    const chunks=[]
    for await(const part of req) chunks.push(part)
    const wire=Buffer.concat(chunks).toString()
    bodies.push(wire)
    const i=bodies.length
    const calls=i<4?[tool('step'+i,'run_command',{argv:['python','audit.py','part'+i]})]:[]
    res.end(JSON.stringify(reply(calls,{prompt_tokens:Math.floor(Buffer.byteLength(wire)/3),completion_tokens:25})))
  })
  const run = createCloudNativeExecutor({provider:'deepseek',model:'mock',contextTokens:13200})
  await run(await context(url,sandbox))
  for (const wire of bodies.slice(2)) {
    const transcript=JSON.parse(wire).messages
    expect(transcript.filter((m:{role:string;content:string})=>m.role==='user' && m.content.includes('Host checkpoint'))).toHaveLength(1)
    expect(transcript.some((m:{content:string})=>m.content?.includes('python audit.py part1') && m.content.includes('"exitCode":0'))).toBe(true)
  }
})
