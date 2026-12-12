import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { digestExecutionJson } from '../packages/shared/src/execution-job'
import { referenceFiles, type IssueFiles, type IssueWorkload } from './issue-workloads'

// Only the host sees the expected rows and pass criteria. Each run receives a
// bounded text snapshot, never a real checkout, credentials or the Docker socket.
async function observe(files: IssueFiles, argv: string[], image: string) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'devflow-issue-')))
  try {
    await chmod(dir, 0o755)
    const created = new Set<string>()
    for (const [name, content] of Object.entries(files)) {
      assert(name.split('/').every((part) => /^[a-zA-Z0-9_][\w.-]*$/.test(part)))
      const file = path.join(dir, name)
      let current = dir
      for (const part of name.split('/').slice(0, -1)) {
        current = path.join(current, part)
        if (created.has(current)) continue
        await mkdir(current)
        await chmod(current, 0o755)
        created.add(current)
      }
      await writeFile(file, content, { flag: 'wx' })
      await chmod(file, 0o444)
    }
    const name = 'devflow-issue-' + randomUUID()
    const env = { PATH: process.env.PATH, HOME: process.env.HOME }
    const run = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--name',
        name,
        '--pull=never',
        '--init',
        '--network',
        'none',
        '--read-only',
        '--user=65534:65534',
        '--cpus=1',
        '--memory=512m',
        '--pids-limit=80',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--tmpfs',
        '/tmp:rw,nosuid,nodev,noexec,size=32m',
        '--mount',
        'type=bind,source=' + dir + ',target=/repo,readonly,bind-recursive=disabled',
        '--workdir=/repo',
        '--entrypoint=/usr/local/bin/node',
        image,
        '--no-warnings',
        ...argv,
      ],
      {
        encoding: 'utf8',
        timeout: 20000,
        maxBuffer: 128 * 1024,
        env,
      },
    )
    if (run.error || run.status === null) spawnSync('docker', ['rm', '-f', name], { env, timeout: 10000 })
    if (run.error || run.status === null || run.status >= 125) throw new Error('Incomplete isolated observation')
    return { exit: run.status, stdout: run.stdout, syntax: /SyntaxError/.test(run.stderr) }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

const transportProbe = `
import {registerHooks} from 'node:module'
registerHooks({resolve(spec,context,next) {
  return next(spec.startsWith('.') && !spec.endsWith('.ts') ? spec+'.ts' : spec,context)
}})
const {createDirectProviderStageAgentExecutor} = await import('./packages/shared/src/workflow-agent.ts')
const {AgentProviderRequestError} = await import('./packages/shared/src/agent-review.ts')
const output=[]
for(const [code,sanitizedCause,deliveryState='not_sent'] of [
  ['connection_failed','reset_before_tls_handshake'],['dns_failure','dns_eai_again'],['tls_failure','tls_failed'],
  ['proxy_failure','proxy_failed'],['connection_reset','connection_reset','response_received'],
  ['invalid_model_output','input_capacity_exceeded'],['unknown_provider_failure','budget_not_ready'],
  ['invalid_model_output','output_length','response_received'],['response_too_large','too_large','response_received'],
  ['invalid_model_output','schema_invalid','response_received']]) {
  const error=new AgentProviderRequestError({code,sanitizedCause,deliveryState,retryable:false,
    billingState:deliveryState==='not_sent'?'not_incurred':'unknown',usage:{inputTokens:11,outputTokens:3}})
  const stage=createDirectProviderStageAgentExecutor({id:'lab',model:'lab',generateWorkflowArtifact:async()=>{throw error}})
  try { await stage.execute({}); output.push(null) }
  catch(e) { output.push([e.failureDetails?.code,e.reportedUsage?.inputTokens,e.message.includes('delivery='+deliveryState)]) }
}
console.log(JSON.stringify(output))
`
const renderProbe = `
import { createView } from './src/dom.js'
import { countRemaining } from './src/store.js'
const node = () => ({dataset:{},classList:{add(){}},append(){},addEventListener(){},setAttribute(){}})
let rows = [true,false,true,false,false].map((done,i)=>({id:String(i),text:'row',done}))
const elements = {form:node(),list:{...node(),rows:[],set textContent(t){this.rows=[]},append(row){this.rows.push(row.dataset.id)}},
  filter:{value:'all'},remaining:node(),emptyState:node()}
const view=createView({document:{createElement:node},store:{listTasks:()=>rows},elements})
const render=(filter)=>{
  elements.filter.value=filter
  view.render()
  return [String(elements.remaining.textContent),elements.list.rows]
}
const result=[countRemaining(rows),render('all'),render('active'),render('completed')]
rows[1].done=true
result.push(render('completed'))
rows=[]
result.push(render('all'))
console.log(JSON.stringify(result))
`

// Keep untrusted TAP text and private assertions out of implementation prompts.
export function testDiagnostic(output: string) {
  const kind =
    /\b(SyntaxError|TypeError|ReferenceError|AssertionError|RangeError|ERR_ASSERTION|ERR_MODULE_NOT_FOUND)\b/.exec(
      output,
    )?.[1] ?? 'test-failure'
  const slots = [...output.matchAll(/\/repo\/(src\/(?:dom|store)\.js|test\/remaining\.test\.js):(\d{1,6})\b/gu)]
  const locations = [...new Set(slots.map((match) => match[1] + ':' + match[2]))].slice(0, 3)
  return { kind, locations }
}

export async function judgeIssue(task: IssueWorkload, files: IssueFiles) {
  assert(
    Object.keys(files).length === Object.keys(task.files).length &&
      Object.keys(task.files).every(
        (name) =>
          Object.hasOwn(files, name) &&
          typeof files[name] === 'string' &&
          Buffer.byteLength(files[name]!) <= 1024 * 1024 &&
          (task.allowed.includes(name) || files[name] === task.files[name]),
      ),
    'Invalid issue snapshot',
  )
  let diagnostic: ReturnType<typeof testDiagnostic> | undefined
  const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE ?? ''
  assert(/^node@sha256:[0-9a-f]{64}$/.test(image), 'Provide a pinned Node 24 image')
  const passed: string[] = [],
    failed: string[] = []
  const check = (name: string, ok: boolean) => (ok ? passed : failed).push(name)
  const rows = (result: Awaited<ReturnType<typeof observe>>): unknown[] => {
    try {
      const values = JSON.parse(result.stdout)
      if (Array.isArray(values) && !result.exit) return values
    } catch {
      /* malformed output fails the row */
    }
    return []
  }
  const run = (argv: string[], source = files) => observe(source, argv, image)
  if (task.id === 'transport') {
    const shared = Object.fromEntries(
      Object.entries(files).filter(([name]) => name.startsWith('packages/shared/') || name === 'package.json'),
    )
    const result = await run(['--experimental-transform-types', '--input-type=module', '-e', transportProbe], shared)
    const actual = rows(result)
    check('module-load', result.exit === 0 && actual.length === 10)
    const names = ['network', 'dns', 'tls', 'proxy', 'reset', 'capacity', 'budget', 'length', 'size', 'format']
    const expected = [
      ...Array(5).fill('network_error'),
      'input_limit',
      'budget_denied',
      'output_limit',
      'output_limit',
      'output_format',
    ]
    names.forEach((name, i) => check(name, JSON.stringify(actual[i]) === JSON.stringify([expected[i], 11, true])))
  } else {
    const observed = await run(['--input-type=module', '-e', renderProbe])
    check('syntax', observed.exit === 0 && !observed.syntax)
    const actual = rows(observed)
    const names = ['count', 'all-filter', 'active-filter', 'completed-filter', 'toggle', 'empty']
    const expected = [
      3,
      ['3', ['0', '1', '2', '3', '4']],
      ['3', ['1', '3', '4']],
      ['3', ['0', '2']],
      ['2', ['0', '1', '2']],
      ['0', []],
    ]
    names.forEach((name, i) => check(name, JSON.stringify(actual[i]) === JSON.stringify(expected[i])))
    const key = 'test/remaining.test.js'
    const argv = ['--test', '--test-reporter=tap', key]
    const control: IssueFiles = { ...referenceFiles(task), [key]: files[key]! }
    const mutant = {
      ...control,
      'src/dom.js': control['src/dom.js']!.replace('countRemaining(allTasks)', 'countRemaining(tasks)'),
    }
    const green = (run: Awaited<ReturnType<typeof observe>>) => run.exit === 0 && /# pass [1-9]/.test(run.stdout)
    const clean = await run(argv, control)
    const red = await run(argv, mutant)
    const submission = await run(argv)
    if (!green(submission)) diagnostic = testDiagnostic(submission.stdout)
    check('project-tests', green(submission))
    check('clean-control', green(clean))
    check('detect-filter-mutation', green(clean) && red.exit === 1 && /ERR_ASSERTION/.test(red.stdout))
  }
  return {
    passed,
    failed,
    image,
    diagnostic,
    hash: await digestExecutionJson(
      await Promise.all(
        Object.keys(files)
          .sort()
          .map(async (name) => [name, await digestExecutionJson(files[name])]),
      ),
    ),
  }
}
