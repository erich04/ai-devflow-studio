import { canonicalExecutionJson, executionRecord } from '@ai-devflow/shared'
import type { SandboxExecResult } from '../sandbox/sandbox-provider'
import type { ServiceProbe } from './service-checks'

export type ServiceBrowser = (probe: Extract<ServiceProbe, {layer:'browser'}>,
  request: (path:string) => Promise<string | null>, signal:AbortSignal) => Promise<string | null>
export type LineTrace = { path:string; executable:number[]; executed:number[] }
export type Observation = SandboxExecResult & { lines?: LineTrace[] }
type Launch = (argv:string[]) => Promise<SandboxExecResult>

// A probe transports inputs only. Every observation crosses the process boundary
// before the host compares it against either private expectation.
const program = `
import contextlib, dis, http.client, json, os, runpy, sys, threading, types
from wsgiref.simple_server import make_server, WSGIRequestHandler
entry, spec = sys.argv[1], json.loads(sys.argv[2])
root = os.getcwd()
sys.path[:0] = [root, os.path.dirname(os.path.abspath(entry))]
lines, hits = {}, {}
def collect(compiled, output):
    output.update(n for _,n in dis.findlinestarts(compiled) if n and n > 0)
    for part in compiled.co_consts:
        if isinstance(part, types.CodeType): collect(part, output)
for base, dirs, names in os.walk(root):
    for name in names:
        if name.endswith('.py'):
            path = os.path.join(base,name)
            key = os.path.relpath(path,root)
            lines[key], hits[key] = set(), set()
            collect(compile(open(path,'rb').read(), path,'exec'), lines[key])
def trace(frame, event, arg):
    if event == 'line':
        path = frame.f_code.co_filename
        if path.startswith(root + '/'): path = path[len(root)+1:]
        if path in hits: hits[path].add(frame.f_lineno)
    return trace
class Silent(WSGIRequestHandler):
    def log_message(self, *args): pass
def observe():
    if spec['layer'] == 'unit':
        return runpy.run_path(spec['file'])[spec['symbol']](*spec['args'])
    app = runpy.run_path(entry)['application']
    with make_server('127.0.0.1', 0, app, handler_class=Silent) as server:
        server.timeout = 3
        thread = threading.Thread(target=server.handle_request, daemon=True)
        thread.start()
        client = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=4)
        data = json.dumps(spec['body']).encode() if 'body' in spec else None
        client.request(spec['method'], spec['path'], data, {'Content-Type':'application/json'} if data else {})
        response = client.getresponse()
        body = response.read(32769)
        if len(body) > 32768: raise ValueError('body limit')
        client.close()
        thread.join(1)
        mime = response.getheader('Content-Type','').split(';')[0].strip().lower()
        if spec['layer'] == 'html':
            return body.decode() if response.status == 200 and mime == 'text/html' else None
        if mime != 'application/json': raise ValueError('expected JSON response')
        return {'status':response.status, 'body':json.loads(body)}
with open(os.devnull,'w') as sink, contextlib.redirect_stdout(sink):
    sys.settrace(trace)
    threading.settrace(trace)
    value = observe()
    sys.settrace(None)
print(json.dumps({'value':value,'lines':[{'path':k,'executable':sorted(v),'executed':sorted(hits[k] & v)} for k,v in lines.items()]},allow_nan=False))
`

function parseTrace(raw: unknown, files: Record<string,string>): LineTrace[] {
  if (!Array.isArray(raw) || raw.length > 32) throw new Error('Invalid trace')
  return raw.map(row => {
    const { path, executable, executed } = executionRecord(row)
    if (typeof path !== 'string' || !Object.hasOwn(files,path)) throw new Error('Invalid trace path')
    const max = files[path]!.split('\n').length
    const numbers = (xs: unknown): number[] => {
      if (!Array.isArray(xs) || xs.some(n => !Number.isSafeInteger(n) || n < 1 || n > max)) throw new Error('Invalid source line')
      return xs
    }
    return { path, executable:numbers(executable), executed:numbers(executed) }
  })
}

export async function serviceObservation(files:Record<string,string>, entry:string, probe: ServiceProbe,
  launch: Launch, signal: AbortSignal, browser?: ServiceBrowser): Promise<Observation> {
  const lines:LineTrace[] = []
  let invalid: SandboxExecResult | undefined
  async function invoke(input: unknown) {
    const result = await launch(['/usr/local/bin/python3','-I','-S','-B','-c',program,entry,canonicalExecutionJson(input)])
    if (result.exitCode !== 0 || result.stderr || result.timedOut || result.truncated || result.invalidUtf8) {
      invalid = result
      return null
    }
    const data = executionRecord(JSON.parse(result.stdout))
    lines.push(...parseTrace(data.lines,files))
    return data.value
  }
  let value:unknown
  if (probe.layer === 'browser') {
    if (!browser) throw new Error('This Worker requires a browser verifier')
    value = await browser(probe, async path => {
      const html = await invoke({layer:'html',method:'GET',path})
      return typeof html === 'string' ? html : null
    }, signal)
  } else value = await invoke(probe)
  if (invalid) return invalid
  return { stdout:canonicalExecutionJson(value), stderr:'', exitCode:0, truncated:false, timedOut:false, lines }
}

// Advisory only: the application runs in the traced interpreter. Line counts
// never grant acceptance or select a smaller final regression suite.
export function lineCoverage(traces: LineTrace[]) {
  if (!traces.length) return null
  const observed = new Map<string,Set<number>>(), possible = new Map<string,Set<number>>()
  for (const {path,executed,executable} of traces) {
    if (!possible.has(path)) { possible.set(path,new Set()); observed.set(path,new Set()) }
    for (const n of executable) possible.get(path)!.add(n)
    for (const n of executed) observed.get(path)!.add(n)
  }
  let total = 0, executed = 0
  const uncovered = Object.fromEntries([...possible].map(([path,lines]) => {
    const gaps = [...lines].filter(n => !observed.get(path)!.has(n))
    total += lines.size
    executed += lines.size - gaps.length
    return [path,gaps.slice(0,50)]
  }))
  return { total, executed, uncovered, maxGapsPerFile:50 }
}
