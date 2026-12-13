// @vitest-environment node
import http from 'node:http'
import https from 'node:https'
import { once } from 'node:events'
import { createHmac } from 'node:crypto'
import type { LookupFunction, TcpSocketConnectOpts } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EgressCredentialProxy, isBlockedEgressHostname, isBlockedEgressIp, mintRunToken, verifyRunToken,
  type EgressProxyOptions, type EgressScope, type RunTokenClaims } from './egress-credential-proxy'

const secret='host-only-signing-material-32-bytes-long'
const upstreamKey='sk-fixture-value-0123456789'
const originHost='127.0.0.1'
const closures: (()=>Promise<void>)[]=[]
afterEach(async()=>{vi.restoreAllMocks(); for(const close of closures.splice(0).reverse()) await close()})
function claims(scope:EgressScope='llm:openai',host=originHost): RunTokenClaims {
  return {orgId:'org',projectId:'project',runId:'run',exp:Math.floor(Date.now()/1000)+60,allowedHosts:[host],allowedScopes:[scope]}
}
function signed(payload:unknown) {
  const encoded=Buffer.from(JSON.stringify(payload)).toString('base64url')
  return encoded+'.'+createHmac('sha256',secret).update(encoded).digest('base64url')
}
async function upstream(handler:http.RequestListener) {
  const server=http.createServer(handler)
  server.listen(0,originHost)
  await once(server,'listening')
  closures.push(async()=>{ const done=once(server,'close');server.close();server.closeAllConnections();await done })
  const address=server.address()
  if(!address || typeof address==='string') throw new Error('TCP expected')
  return 'http://'+originHost+':'+address.port
}
async function serve(options: Partial<EgressProxyOptions>={}) {
  const proxy=new EgressCredentialProxy({signingSecret:secret,credentialStore:{getCredential:()=>upstreamKey},...options})
  const url=await proxy.listen()
  closures.push(()=>proxy.close())
  return {proxy,url}
}
const endpoint='/v1/llm/openai/v1/responses'
const post=(url:string,token:string)=>fetch(url,{method:'POST',headers:{'x-devflow-run-token':token}})
describe('egress credential boundary',()=>{
  it('records only single safe trace IDs, including on rejected requests', async () => {
    const {url,proxy} = await serve()
    for (const header of ['trace.good_1', 'bad,second', 'x'.repeat(65), upstreamKey, 'invalid_token']) {
      const response = await fetch(url+endpoint,{headers:{'x-devflow-trace-id':header,'x-devflow-run-token':'invalid_token'}})
      expect(response.status).toBe(401)
      expect(response.headers.get('x-devflow-egress-delivery')).toBe('not_sent')
    }
    expect(proxy.getAuditRecords().map(row=>row.traceId)).toEqual(['trace.good_1',null,null,null,null])
  })
  it('authenticates scoped calls to every provider and injects only the host credential on the upstream hop',async()=>{
    const calls: {headers:http.IncomingHttpHeaders;path:string|undefined;body:string}[]=[]
    const origin=await upstream(async(req,res)=>{
      const parts=[]
      for await(const chunk of req) parts.push(chunk)
      calls.push({headers:req.headers,path:req.url,body:Buffer.concat(parts).toString()})
      res.setHeader('content-type','application/json')
      res.end('{"provider":"ok"}')
    })
    const getCredential=vi.fn((org:string,provider:string)=>org==='org'?provider+'-key':null)
    const audit=vi.fn()
    const {proxy,url}=await serve({credentialStore:{getCredential},onAudit:audit,auditCapacity:2,allowLoopbackTestUpstreams:true,
      testUpstreamOverrides:{openai:origin,anthropic:origin,deepseek:origin,github:origin}})
    for(const provider of ['openai','anthropic','deepseek','github'] as const) {
      const family=provider==='github'?'git':'llm'
      const scope=(family+':'+provider) as EgressScope
      const token=mintRunToken(claims(scope),secret)
      const response=await fetch(url+'/v1/'+family+'/'+provider+'/api?q=one',{method:'POST',body:'request',headers:{
        authorization:'Bearer attacker','x-devflow-run-token':token,'devflow-run-token':token,'x-api-key':'attacker',
        'proxy-authorization':'Bearer attacker',cookie:'private','anthropic-version':'2023-06-01'}})
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({provider:'ok'})
      const latest=calls.at(-1)!
      expect(latest).toMatchObject({path:'/api?q=one',body:'request'})
      expect(latest.headers[provider==='anthropic'?'x-api-key':'authorization']).toBe(provider==='anthropic'?'anthropic-key':'Bearer '+provider+'-key')
      expect(JSON.stringify(latest.headers)).not.toMatch(/attacker|private|devflow-run-token|proxy-authorization/)
      expect(getCredential).toHaveBeenLastCalledWith('org',provider)
      expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({scope,host:originHost,runId:'run',decision:'allow',statusCode:200}))
    }
    expect(proxy.getAuditRecords().map(a=>a.scope)).toEqual(['llm:deepseek','git:github'])
  })
  it('denies missing, malformed, expired and tampered tokens before contacting the credential store or upstream',async()=>{
    const hit=vi.fn<http.RequestListener>((_,res)=>res.end())
    const origin=await upstream(hit)
    const getCredential=vi.fn(()=>upstreamKey)
    const {url,proxy}=await serve({allowLoopbackTestUpstreams:true,testUpstreamOverrides:{openai:origin},credentialStore:{getCredential}})
    const c=claims(), good=mintRunToken(c,secret)
    const bad=good.slice(0,-5)+'other'
    for(const token of ['',bad,'malformed',signed({...c,exp:1}),signed({...c,runId:''}),signed({...c,allowedScopes:['llm:*']})]) {
      expect((await post(url+endpoint,token)).status).toBe(401)
    }
    for(const c of [claims('git:github'),claims('llm:openai','unrelated.net')]) {
      expect((await post(url+endpoint,mintRunToken(c,secret))).status).toBe(403)
    }
    expect(getCredential).not.toHaveBeenCalled()
    expect(hit).not.toHaveBeenCalled()
    expect(proxy.getAuditRecords().every(a=>a.decision==='deny')).toBe(true)
    expect(verifyRunToken(good,secret)).toMatchObject(c)
    expect(()=>verifyRunToken(good,secret,c.exp*1000)).toThrow()
  })
  it('redacts secrets split across chunks and drops upstream header values, error text and redirects',async()=>{
    let behavior='echo'
    const origin=await upstream((_req,res)=>{
      res.setHeader('x-api-key',upstreamKey)
      res.setHeader('x-extra',upstreamKey)
      if(behavior==='redirect') { res.writeHead(302,{location:'http://169.254.169.254/'});res.end();return }
      res.writeHead(behavior==='echo'?200:500,{'content-type':'text/plain'})
      res.write('echo: '+upstreamKey.slice(0,8));res.end(upstreamKey.slice(8))
    })
    const {proxy,url}=await serve({allowLoopbackTestUpstreams:true,testUpstreamOverrides:{openai:origin,github:origin}})
    for(const provider of ['openai','github'] as const) {
      const scope=provider==='github'?'git:github':'llm:openai'
      const token=mintRunToken(claims(scope),secret)
      for(behavior of ['echo','error','redirect']) {
        const response=await fetch(url+(provider==='github'?'/v1/git/github/user':endpoint),{headers:{authorization:'Bearer '+token}})
        expect(response.status).toBe(behavior==='echo'?200:behavior==='error'?500:502)
        const text=await response.text()
        expect(text).toContain(behavior==='redirect'?'redirect_blocked':'[REDACTED]')
        const visible=JSON.stringify([text,[...response.headers],proxy.getAuditRecords()])
        expect(visible).not.toContain(upstreamKey)
        expect(visible).not.toContain(token)
        expect(response.headers.has('location')).toBe(false)
      }
    }
  })
  it('blocks unsafe literal targets and numeric obfuscation even with test mode enabled',async()=>{
    const bad=['169.254.169.254','169.254.170.2','10.0.0.1','172.16.0.1','192.168.1.5','127.0.0.1','0.1.1.1','100.64.0.1','224.0.0.1',
      '240.0.0.1','[::1]','[::]','[fc00::1]','[fd00::1]','[fe80::1]','[ff00::1]','[::ffff:169.254.169.254]','[::ffff:10.0.0.1]',
      '[::ffff:7f00:1]','[::ffff:a9fe:a9fe]','[::ffff:0a00:0001]','localhost','x.localhost','metadata.google.internal',
      'metadata.goog','0x7f000001','2130706433','0177.0.0.1']
    const providerOrigins={openai:''}
    const store=vi.fn(()=>upstreamKey)
    const {url}=await serve({providerOrigins,allowLoopbackTestUpstreams:true,credentialStore:{getCredential:store}})
    for(const host of bad) {
      providerOrigins.openai='https://'+host
      const token=mintRunToken(claims('llm:openai',host.replace(/^\[|\]$/g,'')),secret)
      const response=await post(url+endpoint,token)
      expect([host,response.status]).toEqual([host,403])
      expect(await response.json()).toEqual({error:'ssrf_host_blocked'})
    }
    for(const origin of ['ftp://public.example','https://user@public.example','https://public.example/#override']) {
      providerOrigins.openai=origin
      expect((await post(url+endpoint,mintRunToken(claims(),secret))).status).toBe(403)
    }
    expect(store).not.toHaveBeenCalled()
    expect(isBlockedEgressIp('::ffff:8.8.8.8')).toBe(false)
    expect(isBlockedEgressIp('2606:4700:4700::1111')).toBe(false)
    expect(isBlockedEgressHostname('api.openai.com')).toBe(false)
  })
  it('limits the test exception to its configured provider and exact loopback origin',async()=>{
    const hit=vi.fn<http.RequestListener>((_,res)=>res.end('ok'))
    const origin=await upstream(hit)
    const overrides={openai:origin}
    const {url}=await serve({allowLoopbackTestUpstreams:true,testUpstreamOverrides:overrides})
    const token=mintRunToken(claims(),secret)
    for(const badOrigin of ['http://169.254.169.254:80','http://127.0.0.2:4310','https://public.example','http://localhost:1024']) {
      overrides.openai=badOrigin
      expect((await post(url+endpoint,token)).status).toBe(403)
    }
    overrides.openai=origin
    expect((await post(url+'/v1/git/github/user',mintRunToken(claims('git:github'),secret))).status).toBe(403)
    const off=await serve({testUpstreamOverrides:overrides})
    expect((await post(off.url+endpoint,token)).status).toBe(403)
    expect(hit).not.toHaveBeenCalled()
  })
  it('rejects mixed public/private answers, empty DNS, and invalid address families on every request',async()=>{
    const resolveDns=vi.fn()
    const {proxy,url}=await serve({resolveDns})
    for(const ips of [[],[{address:'10.0.0.5',family:4}],[{address:'8.8.8.8',family:4},{address:'::ffff:a9fe:a9fe',family:6}],
      [{address:'169.254.169.254',family:4}],[{address:'8.8.8.8',family:6}]]) {
      resolveDns.mockResolvedValueOnce(ips)
      const response=await post(url+endpoint,mintRunToken(claims('llm:openai','api.openai.com'),secret))
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({error:'ssrf_dns_blocked'})
    }
    expect(proxy.getAuditRecords()).toHaveLength(5)
  })
  it('pins the checked IP in the actual request options while retaining the original TLS hostname',async()=>{
    const origin=await upstream((_req,res)=>res.end('reached pinned peer'))
    const dns=vi.fn().mockResolvedValueOnce([{address:'8.8.8.8',family:4}]).mockResolvedValue([{address:'10.0.0.1',family:4}])
    const {url}=await serve({resolveDns:dns})
    const addresses:string[]=[]
    // Emulate only the public network hop: route the validated IP to a local peer.
    // A second call to DNS or a missing connector lookup fails this test.
    vi.spyOn(https,'request').mockImplementation(((target:URL, options:http.RequestOptions & Pick<TcpSocketConnectOpts, 'autoSelectFamily'>)=>{
      expect(target.hostname).toBe('api.openai.com')
      const pin=options.lookup as LookupFunction
      expect(options.autoSelectFamily).toBe(false)
      const withoutOptions = vi.fn()
      Reflect.apply(pin, undefined, [target.hostname, undefined, withoutOptions])
      expect(withoutOptions).toHaveBeenCalledWith(null, '8.8.8.8', 4)
      pin(target.hostname,{},(err,address,family)=>{
        expect(err).toBeNull();expect(family).toBe(4);expect(address).toBe('8.8.8.8')
        addresses.push(String(address))
      })
      expect(options.agent).toBe(false)
      return http.request(origin,{method:options.method,headers:options.headers})
    }) as typeof https.request)
    const token=mintRunToken(claims('llm:openai','api.openai.com'),secret)
    expect(await (await post(url+endpoint,token)).text()).toBe('reached pinned peer')
    expect(addresses).toEqual(['8.8.8.8'])
    expect(dns).toHaveBeenCalledTimes(1)
    expect((await post(url+endpoint,token)).status).toBe(403)
  })
})

it('opens only the benchmarking subnet when an operator explicitly enables TUN addressing', async () => {
  for (const ip of ['198.18.0.0','198.18.0.1','198.19.255.255']) {
    expect(isBlockedEgressIp(ip)).toBe(true)
    expect(isBlockedEgressIp(ip, false)).toBe(true)
    expect(isBlockedEgressIp(ip, true)).toBe(false)
  }
  for (const ip of ['2::1','20::1','200::1','3::1','300::1','::ffff:198.18.0.1','::ffff:c613:ffff']) {
    for (const enabled of [false,true]) expect(isBlockedEgressIp(ip, enabled)).toBe(true)
  }
  for (const ip of ['169.254.169.254','0.0.0.1','127.0.0.1','10.0.0.1','172.16.0.1','192.168.1.1','100.64.0.1','224.0.0.1','255.255.255.255']) {
    expect(isBlockedEgressIp(ip, true)).toBe(true)
    expect(isBlockedEgressIp('::ffff:' + ip, true)).toBe(true)
  }
  for (const ip of ['::','::1','fd00::1','fe80::1','ff02::1','2001:2::1','2001:db8::1','3fff:abc::1','2002::1'])
    expect(isBlockedEgressIp(ip, true)).toBe(true)
  const token = mintRunToken(claims('llm:openai','api.openai.com'),secret)
  for (const enable of [false,true]) {
    const credentialStore = { getCredential: vi.fn(() => null) }
    const {url} = await serve({allowTunFakeIp:enable, credentialStore,
      resolveDns:async()=>[{address:'198.18.0.1',family:4}]})
    const res = await post(url + endpoint,token)
    expect(await res.json()).toEqual({error:enable ? 'credential_unavailable' : 'ssrf_dns_blocked'})
    expect(credentialStore.getCredential).toHaveBeenCalledTimes(enable ? 1 : 0)
  }
})

it.each(['openai','deepseek'] as const)('normalizes %s chat paths for custom provider origins exactly once', async provider => {
  const target = await upstream((req,res)=>res.end(req.url))
  const host = 'model.example'
  const {url} = await serve({providerOrigins:{[provider]:'https://' + host}, resolveDns:async()=>[{address:'8.8.8.8',family:4}]})
  vi.spyOn(https,'request').mockImplementation(((origin: URL, options: http.RequestOptions)=>{
    expect(origin.hostname).toBe(host)
    return http.request(target, {path:options.path,method:options.method})
  }) as typeof https.request)
  const token = mintRunToken(claims(`llm:${provider}`,host),secret)
  for (const path of ['/chat/completions','/v1/chat/completions'])
    expect(await (await post(url + '/v1/llm/' + provider + path, token)).text()).toBe('/v1/chat/completions')
})

it('pins only the explicitly enabled IPv4 TUN result in a matching dual-stack synthetic answer', async () => {
  const { pinEgressAddress } = await import('./egress-address')
  const v4 = {address:'198.18.1.90',family:4}
  const v6 = {address:'2001:2::5a',family:6}
  const name = 'api.deepseek.com'
  for (const records of [[v6,v4],[v4,v6]]) {
    await expect(pinEgressAddress(name,async()=>records)).rejects.toMatchObject({reason:'ssrf_dns_blocked'})
    const lookup = await pinEgressAddress(name,async()=>records,false,true)
    const cb = vi.fn()
    lookup(name,{},cb)
    expect(cb).toHaveBeenCalledWith(null,v4.address,4)
  }
  for (const records of [[v6],[v4,{address:'::1',family:6}],[v6,{address:'1.1.1.1',family:4}],
    [v4,v6,{address:'10.0.0.1',family:4}],[v4,{address:'2001:2:1::1',family:6}],
    [v4,{address:v6.address,family:4}]]) {
    await expect(pinEgressAddress(name,async()=>records,false,true)).rejects.toMatchObject({reason:'ssrf_dns_blocked'})
  }
})
