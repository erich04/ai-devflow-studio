// @vitest-environment node
import http from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { digestExecutionJson, parseExecutionJobInput } from '@ai-devflow/shared'
import type { SandboxProvider } from '../sandbox/sandbox-provider'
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
  const input = await parseExecutionJobInput({orgId:'o',projectId:'p',executorKind:'native',sandboxMode:'docker',idempotencyKey:'k',payload:{prompt:'Edit hello.txt'}})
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
      usage:{promptTokens:30,completionTokens:14,cacheHitTokens:11},finalMessage:'Verified the edit.'})
    expect(result.resultDigest).toBe(await digestExecutionJson(result.resultSummary))
    expect(sandbox.readFile).toHaveBeenCalledOnce()
    expect(sandbox.writeFile).toHaveBeenCalledWith({id:'sandbox'},'hello.txt','hola',expect.any(Object))
    expect(sandbox.exec.mock.calls.map(([,request])=>request.argv).filter(args=>args[0] !== '/usr/local/bin/python3'))
      .toEqual([['ls'],['./verify','hello.txt']])
    expect(seen).toHaveLength(4)
    for (const request of seen) {
      expect(request.path).toBe('/v1/llm/openai/chat/completions')
      expect(request.headers['x-devflow-run-token']).toBe('scoped-run-token')
      expect(request.headers.authorization).toBeUndefined()
      expect(request.headers['x-api-key']).toBeUndefined()
      expect(request.tools).toHaveLength(4)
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
})
