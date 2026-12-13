// @vitest-environment node
import { mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mintRunToken } from '../proxy/run-token'
import { buildDockerRunArgs, DockerSandboxProvider } from './docker-sandbox-provider'
import { LocalReadOnlySandboxProvider } from './local-readonly-sandbox-provider'
import { boundedOutput, SandboxReadOnlyError, sandboxEnvironment } from './sandbox-provider'
import { runCommand, type CommandRunner } from './command-runner'

let base:string, workspacePath:string
beforeEach(async()=>{base=await mkdtemp(fileURLToPath(new URL('./.sandbox-test-',import.meta.url))); workspacePath=path.join(base,'work');await mkdir(workspacePath)})
afterEach(async()=>{await rm(base,{recursive:true,force:true})})
const success={stdout:'',stderr:'',truncated:false,timedOut:false,exitCode:0}
const env={DEVFLOW_PROXY_URL:'http://proxy:8080',DEVFLOW_RUN_TOKEN:'payload.' + 'A'.repeat(43)}
describe('Docker isolation',()=>{
  it('prepares only disposable offline workers and never lends a spare to a token-bearing attempt', async () => {
    const image = 'python@sha256:' + 'e'.repeat(64)
    const run = vi.fn<CommandRunner>(async (_, args) => ({ ...success, stdout: args[0] === 'inspect' ? 'true' : '' }))
    const proxy = env.DEVFLOW_PROXY_URL
    for (const options of [{}, { ephemeralWorkspace: true, image: 'python:latest' },
      { ephemeralWorkspace: true, internalProxyNetwork: 'devflow' }, { readOnlyWorkspace: true }]) {
      const disabled = new DockerSandboxProvider({ image, ...options, commandRunner: run })
      await expect(disabled.prewarm(1, proxy)).rejects.toThrow()
    }
    expect(run).not.toHaveBeenCalled()
    const provider = new DockerSandboxProvider({ image, ephemeralWorkspace: true, commandRunner: run })
    await provider.prewarm(1, proxy)
    const firstRun = run.mock.calls[0]![1]
    expect(firstRun).toContain('--network=none')
    expect(firstRun.join(' ')).not.toMatch(/DEVFLOW_RUN_TOKEN|--mount/)
    const command = await provider.acquire({ workspacePath, env })
    expect(command.startMode).toBe('cold')
    const warm = await provider.acquire({ workspacePath, env: { DEVFLOW_PROXY_URL: proxy } })
    expect(warm.startMode).toBe('warm')
    expect(firstRun).toContain(warm.id)
    expect(command.id).not.toBe(warm.id)
    await provider.release(command)
    await provider.release(warm)
    await provider.closePool()
    const removed = run.mock.calls.filter(([,args]) => args[0] === 'rm').map(([,args]) => args[2])
    const started = run.mock.calls.filter(([,args]) => args[0] === 'run')
    expect(started.length).toBeGreaterThanOrEqual(3)
    expect(new Set(removed).size).toBe(started.length)
  })
  it('allows empty cloud attempts to work entirely on bounded tmpfs without mounting their lease directory', async () => {
    const args = buildDockerRunArgs({ ephemeralWorkspace: true }, 'devflow-name', workspacePath, {})
    expect(args).toContain('/workspace:rw,noexec,nosuid,nodev,size=64m,uid=65534,gid=65534,mode=0700')
    expect(args).not.toContain('--mount')
    expect(args.join(' ')).not.toContain(workspacePath)
    expect(() => buildDockerRunArgs({ ephemeralWorkspace:true, readOnlyWorkspace:true }, 'devflow-name', workspacePath, {}))
      .toThrow(/workspace/i)
    const run = vi.fn(async () => success)
    const provider = new DockerSandboxProvider({ ephemeralWorkspace:true, commandRunner:run })
    await writeFile(path.join(workspacePath,'input.txt'), 'do not drop my input')
    await expect(provider.acquire({workspacePath})).rejects.toThrow(/empty/i)
    expect(run).not.toHaveBeenCalled()
  })

  it('accepts signed run tokens with secret-like substrings and rejects raw credential prefixes', () => {
    const now = 1_800_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000)
    try {
      // This fixed jti and clock produce an HMAC containing uppercase SK-.
      const token = mintRunToken({
        orgId: 'org', projectId: 'project', runId: 'run', allowedHosts: [], allowedScopes: [],
        exp: now + 60, jti: 'test-5101',
      }, 'sandbox-run-token-regression-fixture')
      expect(token.split('.')[1]).toContain('SK-')
      expect(sandboxEnvironment({ DEVFLOW_RUN_TOKEN: token }).DEVFLOW_RUN_TOKEN).toBe(token)
      expect(() => sandboxEnvironment({ CI: token })).toThrow('Unsafe sandbox environment')
    } finally {
      clock.mockRestore()
    }
    const mac = 'A'.repeat(43)
    expect(sandboxEnvironment({ DEVFLOW_RUN_TOKEN: 'payloadsk-mid.' + mac }).DEVFLOW_RUN_TOKEN).toBe('payloadsk-mid.' + mac)
    for (const prefix of ['sk-', 'GHP_', 'gho_', 'github_pat_', 'AKIA0123456789ABCDEF']) {
      expect(() => sandboxEnvironment({ DEVFLOW_RUN_TOKEN: prefix + 'payload.' + mac })).toThrow()
    }
    for (const value of ['unsigned', 'payload.short', 'payload.' + mac + 'A', 'payload.extra.' + mac]) {
      expect(() => sandboxEnvironment({ DEVFLOW_RUN_TOKEN: value })).toThrow()
    }
  })
  it('constructs a single restricted mount and minimal environment, without placing bearer tokens in argv',async()=>{
    const run=vi.fn<CommandRunner>().mockResolvedValue(success)
    const docker=new DockerSandboxProvider({commandRunner:run})
    const handle=await docker.acquire({workspacePath,env})
    const [,args,options]=run.mock.calls[0]!
    expect(args).toEqual(expect.arrayContaining(['--detach','--rm','--cap-drop=ALL','--security-opt=no-new-privileges','--read-only',
      '--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=64m','--pids-limit=128','--memory=512m','--memory-swap=512m','--ipc=none','--log-driver=none','--cpus=1','--network=none',
      '--mount',expect.stringContaining('target=/workspace'),'--env','DEVFLOW_RUN_TOKEN','DEVFLOW_PROXY_URL=http://proxy:8080']))
    expect(options.env?.DEVFLOW_RUN_TOKEN).toBe(env.DEVFLOW_RUN_TOKEN)
    expect(args.join(' ')).not.toContain(env.DEVFLOW_RUN_TOKEN)
    expect(args.join(' ')).not.toMatch(/--privileged|--cap-add|docker\.sock/)
    run.mockResolvedValueOnce({...success,stdout:Buffer.from('snow 雪').toString('base64')})
    expect(await docker.readFile(handle,'a')).toBe('snow 雪')
    await docker.writeFile(handle,'dir/file','bytes')
    expect(run.mock.calls.at(-1)?.[2].stdin?.toString()).toBe('bytes')
    await Promise.all([docker.release(handle),docker.release(handle)])
    expect(run.mock.calls.filter(([,args])=>args[0]==='rm')).toHaveLength(1)
    await expect(docker.exec(handle,{argv:['pwd']})).rejects.toThrow('Inactive')
  })
  it('fails closed on host networking, unsafe flags, mount injection, sockets and raw credentials',async()=>{
    for(const key of ['OPENAI_API_KEY','ANTHROPIC_API_KEY','DEEPSEEK_API_KEY','GH_TOKEN','GITHUB_TOKEN','GIT_TOKEN',
      'AWS_SECRET_ACCESS_KEY','DATABASE_URL','MYPASS_PASSWORD','MY_SECRET','LD_PRELOAD']) expect(()=>sandboxEnvironment({[key]:'opaque'})).toThrow()
    for(const value of ['sk-test','ghp_test','gho_test','github_pat_test']) {
      for(const key of ['CI','DEVFLOW_RUN_TOKEN']) expect(()=>sandboxEnvironment({[key]:value})).toThrow()
    }
    for(const root of ['/var/run/docker.sock','/tmp/w,target=/var/run','/']) {
      expect(()=>buildDockerRunArgs({},'devflow-name',root,env)).toThrow()
    }
    for(const options of [{internalProxyNetwork:'host'},{internalProxyNetwork:'bridge'},{image:'--privileged'},{tmpfsSize:'64m,--cap-add=ALL'}]) {
      expect(()=>buildDockerRunArgs(options,'devflow-name',workspacePath,env)).toThrow()
    }
    await writeFile(path.join(workspacePath,'docker.sock'),'')
    const run=vi.fn<CommandRunner>()
    await expect(new DockerSandboxProvider({commandRunner:run}).acquire({workspacePath})).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
  })
  it('validates Docker network metadata and binds the immutable ID of the internal bridge',async()=>{
    const id='a'.repeat(64), name='egress-private'
    const info={Name:name,Id:id,Driver:'bridge',Internal:false}
    const run=vi.fn<CommandRunner>().mockResolvedValue(success)
    const provider=new DockerSandboxProvider({commandRunner:run,internalProxyNetwork:name})
    run.mockResolvedValueOnce({...success,stdout:JSON.stringify([info])})
    await expect(provider.acquire({workspacePath})).rejects.toThrow('internal bridge')
    run.mockResolvedValueOnce({...success,stdout:JSON.stringify([{...info,Internal:true}])})
    const handle=await provider.acquire({workspacePath})
    expect(run.mock.calls.at(-1)?.[1]).toContain('--network='+id)
    await provider.release(handle)
  })
  it('preserves a Docker lease for a read retry and tears it down on an uncertain write', async () => {
    const run = vi.fn<CommandRunner>().mockResolvedValue(success)
    const provider = new DockerSandboxProvider({commandRunner:run})
    const handle = await provider.acquire({workspacePath})
    run.mockResolvedValueOnce({...success,exitCode:null,timedOut:true})
    await expect(provider.readFile(handle,'a.txt')).rejects.toMatchObject({deliveryState:'timed_out'})
    run.mockResolvedValueOnce({...success,stdout:Buffer.from('ok').toString('base64')})
    await expect(provider.readFile(handle,'a.txt')).resolves.toBe('ok')
    run.mockResolvedValueOnce({...success,exitCode:null,timedOut:true})
    await expect(provider.writeFile(handle,'a.txt','new')).rejects.toMatchObject({deliveryState:'timed_out'})
    expect(run.mock.calls.at(-1)?.[1]).toEqual(['rm','-f',handle.id])
  })
  it('removes the container after timeouts and failed acquisition, and can retry failed cleanup',async()=>{
    const run=vi.fn<CommandRunner>().mockResolvedValue(success)
    const provider=new DockerSandboxProvider({commandRunner:run})
    const handle=await provider.acquire({workspacePath})
    run.mockImplementationOnce((_file,_args,options)=>runCommand(process.execPath,['-e',
      "process.stdout.write('bounded output');setInterval(()=>{},1000)"],options))
    expect(await provider.exec(handle,{argv:['task'],timeoutMs:350,maxOutputBytes:7})).toMatchObject({
      stdout:'bounded',timedOut:true,truncated:true,
    })
    expect(run.mock.calls.at(-1)?.[1]).toEqual(['rm','-f',handle.id])
    await provider.release(handle)
    run.mockResolvedValueOnce({...success,exitCode:1})
    await expect(provider.acquire({workspacePath})).rejects.toThrow('acquisition failed')
    expect(run.mock.calls.at(-1)?.[1][0]).toBe('rm')
    const second=await provider.acquire({workspacePath})
    run.mockResolvedValueOnce({...success,exitCode:1})
    await expect(provider.release(second)).rejects.toThrow('removal failed')
    await provider.release(second)
  })
})
describe('command bounds and read-only workspace',()=>{
  it('bounds the combined streams from an actual child process and kills a TERM-resistant process',async()=>{
    const out=await runCommand(process.execPath,['-e',"process.stdout.write('a'.repeat(4000));process.stderr.write('b'.repeat(4000))"],{maxOutputBytes:113})
    expect(out.truncated).toBe(true)
    expect(Buffer.byteLength(out.stdout+out.stderr)).toBe(113)
    const slow=await runCommand(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{timeoutMs:300})
    expect(slow).toMatchObject({timedOut:true,exitCode:null})
  })
  it('resolves internal links, rejects escapes and bounds file reads and commands across release',async()=>{
    const local=new LocalReadOnlySandboxProvider()
    const handle=await local.acquire({workspacePath})
    try {
      await writeFile(path.join(workspacePath,'inside'),'inside')
      await writeFile(path.join(base,'outside'),'outside')
      await symlink('inside',path.join(workspacePath,'link'))
      await symlink('../outside',path.join(workspacePath,'escape'))
      if (process.platform === 'darwin' || process.platform === 'linux') {
        expect(local.supportsFileRead).toBe(true)
        expect(await local.readFile(handle,'link')).toBe('inside')
        expect(await local.readFile(handle,'inside',{encoding:'buffer'})).toEqual(Buffer.from('inside'))
      } else {
        expect(local.supportsFileRead).toBe(false)
        for (const file of ['inside','link']) {
          await expect(local.readFile(handle,file)).rejects.toThrow('Secure descriptor traversal unavailable')
        }
      }
      for(const input of ['../outside',path.join(base,'outside'),'escape','inside\0','C:\\outside']) await expect(local.readFile(handle,input)).rejects.toThrow()
      await expect(local.readFile(handle,'inside',{maxBytes:3})).rejects.toThrow()
      await expect(local.writeFile(handle,'inside','changed')).rejects.toThrow(SandboxReadOnlyError)
      expect((await local.exec(handle,{argv:['ls']})).stdout).toContain('inside')
      expect((await local.exec(handle,{argv:['pwd']})).stdout.trim()).toBe(await realpath(workspacePath))
      expect(await local.exec(handle,{argv:['ls'],maxOutputBytes:2})).toMatchObject({exitCode:0,truncated:true})
      for(const argv of [['sh','-c','true'],['ls','/']]) await expect(local.exec(handle,{argv})).rejects.toThrow(SandboxReadOnlyError)
    } finally {await local.release(handle)}
    await local.release(handle)
    await expect(local.readFile(handle,'inside')).rejects.toThrow('Inactive')
    await expect(local.exec(handle,{argv:['ls']})).rejects.toThrow('Inactive')
  })
})

it('pins independent checks to a read-only offline snapshot and an init process', async () => {
  const run = vi.fn<CommandRunner>().mockResolvedValue(success)
  const verifier = new DockerSandboxProvider({ commandRunner: run, readOnlyWorkspace: true })
  const handle = await verifier.acquire({workspacePath})
  expect(run.mock.calls[0]![1]).toEqual(expect.arrayContaining(['--init', '--network=none', expect.stringContaining('target=/workspace,readonly')]))
  await expect(verifier.writeFile(handle, 'untrusted', 'x')).rejects.toThrow()
  await verifier.release(handle)
  await expect(verifier.acquire({ workspacePath, env })).rejects.toThrow()
})

const cloudImage = process.env.DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE
it.runIf(cloudImage)('discards nested files with each real Docker attempt and keeps the host lease empty', async () => {
  expect(cloudImage).toMatch(/@sha256:[a-f0-9]{64}$/u)
  const provider = new DockerSandboxProvider({ image: cloudImage!, ephemeralWorkspace: true })
  const first = await provider.acquire({ workspacePath })
  try {
    await provider.writeFile(first, 'src/nested/test.txt', 'first')
    expect(await provider.readFile(first, 'src/nested/test.txt')).toBe('first')
    expect(await readdir(workspacePath)).toEqual([])
    const probe = await provider.exec(first, { argv: ['python3', '-I', '-S', '-c',
      'import os;s=os.statvfs(".");print(os.getuid(),s.f_blocks*s.f_bsize,oct(os.stat(".").st_mode&0o777))'] })
    expect(probe.stdout.trim()).toBe('65534 67108864 0o700')
  } finally { await provider.release(first) }
  const next = await provider.acquire({ workspacePath })
  try {
    const probe = await provider.exec(next, { argv: ['ls', '-A'] })
    expect(probe).toMatchObject({ exitCode:0, stdout:'' })
    expect(await readdir(workspacePath)).toEqual([])
  } finally { await provider.release(next) }
}, 30_000)

it.runIf(cloudImage)('prewarms one-shot containers without carrying workspace contents to the next tenant', async () => {
  const provider = new DockerSandboxProvider({ image: cloudImage!, ephemeralWorkspace: true })
  const options = { workspacePath, env: { DEVFLOW_PROXY_URL: env.DEVFLOW_PROXY_URL } }
  await provider.prewarm(1, env.DEVFLOW_PROXY_URL)
  try {
    const first = await provider.acquire(options)
    try {
      expect(first.startMode).toBe('warm')
      await provider.writeFile(first, 'tenant', 'private')
      const probe = await provider.exec(first, { argv: ['sh', '-c', 'test -z "$DEVFLOW_RUN_TOKEN" && ls -A'] })
      expect(probe.stdout.trim()).toBe('tenant')
      const usage = await provider.measure(first)
      expect(usage?.cpuUsec).toBeGreaterThan(0)
      expect(usage?.memoryPeakBytes).toBeGreaterThan(0)
    } finally { await provider.release(first) }
    const next = await provider.acquire(options)
    try {
      expect(next.id).not.toBe(first.id)
      expect(await provider.exec(next, { argv: ['ls', '-A'] })).toMatchObject({ stdout: '', exitCode: 0 })
    } finally { await provider.release(next) }
  } finally { await provider.closePool() }
}, 30000)

it('detects invalid UTF-8 before the verifier can compare replacement characters, including each stream', () => {
  for (const stream of ['stdout','stderr'] as const) {
    const invalid = boundedOutput(32)
    invalid.add(stream, Buffer.from([0xff]))
    expect(invalid.result()).toMatchObject({ [stream]:'\uFFFD', invalidUtf8:true, truncated:false })
    const valid = boundedOutput(32)
    for (const byte of Buffer.from('🙂\uFFFD')) valid.add(stream, Buffer.from([byte]))
    expect(valid.result()[stream]).toBe('🙂\uFFFD')
    expect(valid.result().invalidUtf8).toBeFalsy()
  }
})
it.runIf(cloudImage)(
  'bounds storage, network, identity and memory on a live disposable Docker lease',
  async () => {
    const instanceId = '00000000-0000-4000-8000-000000000001'
    const provider = new DockerSandboxProvider({ image: cloudImage!, instanceId, ephemeralWorkspace: true })
    const h = await provider.acquire({ workspacePath })
    try {
      const cli = { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' } }
      const inspect = await runCommand('docker', ['inspect', '--format', '{{json .HostConfig}}', h.id], cli)
      expect(inspect.exitCode).toBe(0)
      expect(JSON.parse(inspect.stdout)).toMatchObject({
        Memory: 512 * 1024 * 1024,
        MemorySwap: 512 * 1024 * 1024,
        NanoCpus: 1000000000,
        PidsLimit: 128,
        NetworkMode: 'none',
        LogConfig: { Type: 'none' },
        IpcMode: 'none',
        AutoRemove: true,
        ReadonlyRootfs: true,
        SecurityOpt: expect.arrayContaining([expect.stringMatching(/^no-new-privileges/)]),
      })
      const label = await runCommand(
        'docker',
        ['inspect', '--format', '{{index .Config.Labels "io.devflow.instance"}}', h.id],
        cli,
      )
      expect(label.stdout.trim()).toBe(instanceId)
      const result = await provider.exec(h, {
        argv: [
          '/usr/local/bin/python3',
          '-I',
          '-S',
          '-c',
          `
import errno, json, os, socket
def size(path):
  stat=os.statvfs(path)
  return stat.f_blocks*stat.f_frsize
assert os.getuid()==os.getgid()==65534
assert not any(k in os.environ for k in ['DEVFLOW_RUN_TOKEN','DEVFLOW_WORKER_TOKEN','DEEPSEEK_API_KEY','OPENAI_API_KEY','DATABASE_URL'])
assert not os.path.exists('/var/run/docker.sock')
assert os.statvfs('/').f_flag & os.ST_RDONLY
for interface in os.listdir('/sys/class/net'):
  path='/sys/class/net/'+interface
  if interface!='lo' and os.path.isdir(path):
    assert open(path+'/operstate').read().strip()=='down'
assert len(open('/proc/net/route').read().splitlines())==1
# UDP connect performs a route lookup without transmitting a packet.
with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as probe:
  assert probe.connect_ex(('192.0.2.1',9)) in (errno.ENETUNREACH,errno.EHOSTUNREACH)
assert not os.path.ismount('/dev/shm')
print(json.dumps([size('/tmp'),size('/workspace')]))
`,
        ],
      })
      expect(result.exitCode, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual([64 * 1024 * 1024, 64 * 1024 * 1024])
    } finally {
      await provider.release(h)
    }
  },
  30000,
)
