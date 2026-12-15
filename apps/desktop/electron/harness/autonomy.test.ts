// @vitest-environment node
import { join } from 'node:path'
import { CodingCommandRunner } from '../coding-command-runner'
import { rm, writeFile } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'

const propose = (id: string) => call(id, 'propose_changeset', { summary: 'Complete and tested' })
const write = (id: string, path: string, content: string, prior = '') =>
  call(id, 'write_file', { path, content, expectedHash: prior ? codingDigest(prior) : '' })

async function exercise(userInstruction: string, calls: ReturnType<typeof call>[], command?: string, baselineFiles: Record<string, string> = {}) {
  const inputs: string[] = []
  const fixture = await codingHarnessFixture(async request => {
    inputs.push(JSON.stringify(request.messages))
    return calls[inputs.length - 1] ?? call('stop', 'report_blocked', { reason: 'Unexpected additional turn' })
  }, command, {}, undefined, { userInstruction, mode: 'agent', baselineFiles })
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const session = await fixture.store.getNativeCodingSession('native-coding')
    expect(session?.status, JSON.stringify(session?.toolReceipts.slice(-2))).toBe('review')
    expect(session?.revisions).toHaveLength(1)
    return { inputs, receipts: session!.toolReceipts, files: session!.revisions[0]!.target.files }
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
}

it('keeps a malformed attempted submission inside repair until a new parseable revision is frozen', async () => {
  const broken = 'export function render() { return 2 }\n}'
  const fixed = 'export function render() { return 2 }\n'
  const { inputs, files } = await exercise('Add the renderer', [
    write('edit', 'render.js', broken), propose('wrong'),
    write('fix', 'render.js', fixed, broken), propose('right'),
  ])
  expect(inputs[2]).toContain('repair_syntax')
  expect(files).toContainEqual(expect.objectContaining({ path: 'render.js', hash: codingDigest(fixed) }))
})

it('detects omitted and vacuous requested tests without granting delivery authority to a plausible assertion', async () => {
  const weak = "import assert from 'node:assert/strict'; assert.ok([1].length >= 0)"
  const strong = "import assert from 'node:assert/strict'; import {value} from './value.ts'; assert.equal(value, 1)"
  const { inputs, files } = await exercise('Add a regression test for value', [
    propose('omitted'), write('weak', 'value.test.ts', weak), propose('empty'),
    write('better', 'value.test.ts', strong, weak), propose('review'),
  ])
  expect(inputs[1]).toContain('missing_regression')
  expect(inputs[3]).toContain('ineffective_regression')
  expect(files).toContainEqual(expect.objectContaining({ path: 'value.test.ts', hash: codingDigest(strong) }))
})

it('routes an actual failing public command back to a different implementation before accepting a proposal', async () => {
  const { inputs, files } = await exercise('Make double(2) equal 4', [
    write('initial', 'double.cjs', 'module.exports = x => x + 1'),
    call('run', 'run_test_plan', { waitMs: 8000 }),
    propose('bad-proposal'),
    write('correct', 'double.cjs', 'module.exports = x => x * 2', 'module.exports = x => x + 1'),
    call('rerun', 'run_test_plan', { waitMs: 8000 }), propose('fixed-proposal'),
  ], 'node -e "require(\'node:assert/strict\').equal(require(\'./double.cjs\')(2), 4)"')
  expect(inputs[2]).toContain('repair_behavior')
  expect(inputs[3]).toContain('failed_current_check')
  expect(files).toContainEqual(expect.objectContaining({ path: 'double.cjs', hash: codingDigest('module.exports = x => x * 2') }))
}, 20000)

it('requires a decision for opposite approved instructions and never exposes writes on this turn', async () => {
  const calls = [
    write('denied', 'forbidden.js', 'export const bad = true'),
    call('clarify', 'request_user_input', { text: '是否保留草稿？是否添加回归测试？' }),
    call('again', 'request_user_input', { text: '草稿如何处理？' }),
    write('allowed', 'draft.js', 'export const keep = true'), propose('review'),
  ]
  const model = vi.fn(async (_request: import('@ai-devflow/shared').NativeConversationRequest) => calls.shift()!)
  const fixture = await codingHarnessFixture(model, undefined, {}, undefined, {
    mode: 'agent', criteria: ['必须保留草稿。', '禁止保留草稿。'],
  })
  try {
    const reply = async (commandId: string, text: string) => {
      const waiting = (await fixture.get()).snapshot
      expect(waiting.status).toBe('waiting_input')
      await fixture.executor.harness!.command({ protocolVersion: 2, type: 'reply', codingRunId: 'coding', commandId, text,
        expectedVersion: waiting.version, objectiveVersion: waiting.objectiveVersion, questionId: waiting.question!.id }, async () => {})
      await fixture.executor.settled('coding')
    }
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const menu = (n: number) => model.mock.calls[n]![0].tools.map(item => item.function.name)
    expect(menu(0)).not.toContain('write_file')
    expect(JSON.stringify(model.mock.calls[0]![0].messages)).toContain('incompatible')
    await reply('clarification-1', '先处理编辑器排版')
    expect(menu(2)).not.toContain('write_file')
    await reply('clarification-2', '以保留为准')
    expect(menu(3)).toContain('write_file')
    const session = (await fixture.store.getNativeCodingSession('native-coding'))!
    expect(session.status).toBe('review')
    expect(session.toolReceipts.some(item => item.id === 'denied')).toBe(false)
    expect(session.revisions[0]!.operations.map(item => item.path)).toEqual(['draft.js'])
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

it('brings the entry point and an indirect test into the first source read, once per objective', async () => {
  const calls = [call('first', 'read_file', { path: 'value.ts' }), call('second', 'read_file', { path: 'show.ts' }), propose('done')]
  const fixture = await codingHarnessFixture(async () => calls.shift()!, undefined, {}, undefined, { mode: 'agent', baselineFiles: {
    'show.ts': "import {value} from './value'; export const show = () => value",
    'show.test.ts': "import {show} from './show'; if (!show()) throw Error('empty')",
  } })
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const session = (await fixture.store.getNativeCodingSession('native-coding'))!
    expect(session.toolReceipts[0]?.result).toMatchObject({ impact: {
      importers: [{ path: 'show.ts' }, { path: 'show.test.ts', test: true }],
    } })
    expect(session.toolReceipts[1]?.result).not.toHaveProperty('impact')
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

it('does not count relabelled production code, skipped, empty or mixed-in vacuous test cases as the requested regression', async () => {
  const onlyProduction = 'export const total = () => 3'
  const empty = "import test from 'node:test'; test('check', () => {})"
  const skipped = "import test from 'node:test'; test.skip('check', () => { throw Error() })"
  const mixed = "import assert from 'node:assert/strict'; import {total} from './total.ts'; assert.equal(total(), 3); assert.ok([1].length >= 0)"
  const good = "import assert from 'node:assert/strict'; import {total} from './total.ts'; assert.equal(total(), 3)"
  const result = await exercise('Add a test for total', [
    write('prod', 'total.ts', onlyProduction),
    call('relabel', 'propose_changeset', { summary: 'ok', regressionPaths: ['total.ts'] }),
    write('empty', 'total.test.ts', empty), propose('empty-test'),
    write('skip', 'total.test.ts', skipped, empty), propose('skip-test'),
    write('mixed', 'total.test.ts', mixed, skipped), propose('mixed-test'),
    write('good', 'total.test.ts', good, mixed), propose('final'),
  ])
  expect(result.files).toContainEqual(expect.objectContaining({ path: 'total.test.ts', hash: codingDigest(good) }))
}, 15000)

it('checks durable test completion before review even if the agent never read the log', async () => {
  const flow = [call('async-test', 'run_test_plan', {}), propose('stale'),
    write('fix', 'fixed.cjs', 'module.exports = 1'), propose('final')]
  let runner: CodingCommandRunner
  const fixture = await codingHarnessFixture(async () => {
    if (flow.length === 3) await vi.waitFor(async () => {
      const check = await runner.get('native-coding:async-test')
      expect(check?.status).toBe('failed')
    }, { timeout: 4000 })
    return flow.shift()!
  }, 'node -e "require(\'./fixed.cjs\')"', {}, undefined, { mode: 'agent' })
  try {
    const session = (await fixture.store.getNativeCodingSession('native-coding'))!
    runner = new CodingCommandRunner(join(session.binding!.workspaceRoot, 'commands'))
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const final = (await fixture.store.getNativeCodingSession('native-coding'))!
    expect(final.status).toBe('review')
    expect(final.revisions[0]!.operations.map(item => item.path)).toEqual(['fixed.cjs'])
    expect(JSON.stringify(final.toolReceipts)).toContain('failed_current_check')
    expect(final.toolReceipts.some(item => item.name === 'read_command')).toBe(false)
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
}, 12000)

it.each([
  ['status.py', 'def value(): return 1'],
  ['other.test.js', "test('empty', () => { const a = 1 })"],
  ['other.test.js', "describe('empty', () => { test.skip('bad', () => { expect(1).toBe(1) }) })"],
])('rejects %s when it has no observable check: %s', async (path, text) => {
  const result = await exercise('Add a test for value', [
    write('inert', path, text), call('pretend', 'propose_changeset', { summary: 'done', regressionPaths: [path] }),
    write('real', 'value.test.ts', "import assert from 'node:assert/strict'; import {value} from './value.ts'; assert.equal(value, 1)"),
    propose('resubmit'),
  ])
  expect(result.inputs[2]).toContain('ineffective_regression')
})


it('requires a real test in the requested new file, rerunning the saved plan after the final edit',async()=>{
 const script='module.exports = n=>n+1'
 const body="const assert=require('node:assert/strict'); assert.equal(require('./inc.cjs')(2),3)"
 const {inputs,files}=await exercise('Fix inc. Add a new test file. Run the saved test command.',[
   write('impl','inc.cjs',script),propose('missing'),
   write('suite','inc.test.cjs',body),propose('untested'),
   call('try','run_test_plan',{waitMs:8000}),
   write('edit','inc.cjs',script+'\n',script),propose('stale'),
   call('again','run_test_plan',{waitMs:8000}),propose('fresh'),
 ],'node --test inc.test.cjs')
 expect(inputs[2]).toContain('missing_regression')
 expect(inputs[4]).toContain('unverified_test_plan')
 expect(inputs[7]).toContain('unverified_test_plan')
 expect(files.some(f=>f.path==='inc.test.cjs')).toBe(true)
},30000)


it('rejects a protected edit before writing and still catches a later out-of-band change before submission',async()=>{
 const original="import assert from 'node:assert/strict';assert.equal(1,1)"
 const actual=original+'\n'
 const inputs:string[]=[]
 const steps=[
    call('read-original','read_file',{path:'unit.test.ts'}),
    write('try','unit.test.ts',actual,original),propose('wrong'),
    write('restore','unit.test.ts',original,actual), write('production','api.js','export const sum=(a,b)=>a+b'),propose('correct'),
 ]
 const fixture=await codingHarnessFixture(async req=>{
    inputs.push(JSON.stringify(req.messages))
    if(inputs.length===3) {
      // Even if a command bypasses the edit tools, proposal inspects the actual bytes.
      const session = (await fixture.store.getNativeCodingSession('native-coding'))!
      await writeFile(join(session.binding!.workspaceRoot, 'candidate','unit.test.ts'),actual)
    }
    return steps.shift()??call('done','report_blocked',{reason:'No more actions'})
 },undefined,{},undefined,{mode:'agent',userInstruction:'Export sum. Preserve existing tests.',baselineFiles:{'unit.test.ts':original}})
 try{
   await fixture.authorize()
   await fixture.executor.settled('coding')
   const session=await fixture.store.getNativeCodingSession('native-coding')
   expect(session?.status).toBe('review')
   expect(inputs[2]).toContain('preserve_requested_inputs')
   expect(inputs[3]).toContain('preserve_requested_inputs')
   expect(session?.toolReceipts.find(r=>r.id==='restore')?.result).toMatchObject({changedPaths:['unit.test.ts']})
   expect(session!.revisions[0]!.operations.map(c=>c.path)).toEqual(['api.js'])
 }finally{
  await fixture.executor.shutdown()
  await fixture.store.close()
  await rm(fixture.root,{recursive:true,force:true})
 }
},25000)


it('sends a premature empty implementation back for work', async()=>{
 const result=await exercise('请实现关闭时释放未完成请求。',[
   propose('early'),write('first','cancel.ts','export const cancel = (controller: AbortController) => controller.abort()\n'),propose('fixed')
 ])
 expect(result.inputs[1]).toContain('implementation_missing')
 expect(result.files.map(f=>f.path)).toContain('cancel.ts')
})

it('allows an inspection to finish without edits', async()=>{
 const checked=await exercise('请仅检查是否已实现，不要修改代码。',[propose('inspected')])
 expect(checked.inputs).toHaveLength(1)
})


it('keeps protected inputs unchanged before a direct edit or a two-path rename can affect a public test', async () => {
  const path = 'cart.test.mjs'
  const content = 'import assert from "node:assert/strict"; assert.equal(1,1)\n'
  const existing = {path, expectedHash:codingDigest(content)}
  const steps = [
    call('modify', 'apply_patch', {...existing,before:'equal(1,1)',after:'equal(0,0)'}),
    call('rename', 'rename_file', {...existing,destination:'copy.test.mjs'}),
    call('remove', 'delete_file', existing),
    call('chmod', 'write_file', {...existing,content,mode:493}),
    call('read-back', 'read_file', {path}),
    write('fresh', 'regression.test.mjs',content),
    call('recheck','read_file',{path:'regression.test.mjs'}),
  ]
  const fixture = await codingHarnessFixture(async () => steps.shift() ?? call('finish','report_blocked',{reason:'Checked protected input'}),undefined,{},undefined,{
    userInstruction:'Add a new test file. Preserve existing tests.', mode:'agent', baselineFiles:{[path]:content}
  })
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const s=(await fixture.store.getNativeCodingSession('native-coding'))!
    const output=(id:string)=>s.toolReceipts.find(r=>r.id===id)?.result
    for (const id of ['modify','rename','remove','chmod']) {
      expect(output(id),id).toMatchObject({error:expect.stringContaining('preserve_requested_inputs')})
      expect(output(id)).not.toHaveProperty('changedPaths')
    }
    expect(output('read-back')).toMatchObject({content,hash:existing.expectedHash,mode:420})
    expect(output('fresh')).toMatchObject({changedPaths:['regression.test.mjs']})
    expect(output('recheck')).toMatchObject({content})
    expect(s.permissions).toHaveLength(0)
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root,{recursive:true,force:true})
  }
})


it('compares the outcomes of unchanged patches and offers a way out before another loop', async () => {
  let calls = 0
  const seen: string[] = []
  const fixture = await codingHarnessFixture(
    async (request) => {
      seen.push(JSON.stringify(request.messages.at(-1)))
      if (++calls > 5) return call('stop', 'report_blocked', { reason: 'unexpected loop' })
      const before = calls % 2 ? 'export const value = 1' : 'value = 1'
      return call('patch-' + calls, 'apply_patch', {
        path: 'value.ts',
        before,
        after: before,
        expectedHash: codingDigest('export const value = 1\n'),
      })
    },
    undefined,
    {},
    undefined,
    { userInstruction: 'Fix the value', mode: 'agent' },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const session = await fixture.store.getNativeCodingSession('native-coding')
    expect(session).toMatchObject({ status: 'paused', pauseReason: 'no_progress' })
    expect(calls).toBe(4)
    expect(seen[1]).toContain('No file changed')
    expect(seen[3]).toContain('结果没有变化')
    expect(session!.toolReceipts.map((r) => (r.result as { changedPaths: string[] }).changedPaths)).toEqual([
      [],
      [],
      [],
      [],
    ])
    expect(session!.revisions).toEqual([])
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
}, 20000)


it.each(['repeat', 'repair', 'other-source'] as const)(
  'recognizes unchanged edits interleaved with one read and lets progress through (%s)',
  async (outcome) => {
    const value = 'export const value = 1\n'
    const path = 'value.ts'
    const hash = codingDigest(value)
    const unchanged = (id: number) =>
      call('patch-' + id, 'apply_patch', { path, expectedHash: hash, before: 'value = 1', after: 'value = 1' })
    const steps = [
      unchanged(1),
      call('initial', 'read_file', { path, startLine: 1, limit: 1 }),
      unchanged(2),
      call('evidence', 'read_ranges', {
        path: outcome === 'other-source' ? 'caller.js' : path,
        ranges: [{ startLine: 1, limit: 2 }],
      }),
      unchanged(3),
      call('check', 'read_file', { path }),
      ...(outcome !== 'repair' ? [unchanged(4)] : []),
      write('fix', path, 'export const value = 2\n', value),
      propose('done'),
    ]
    const warned: number[] = []
    let turn = 0
    const fixture = await codingHarnessFixture(
      async (request) => {
        turn++
        if (JSON.stringify(request.messages.at(-1)).includes('结果没有变化')) warned.push(turn)
        return steps.shift() ?? call('stop', 'report_blocked', { reason: 'unexpected loop' })
      },
      undefined,
      {},
      undefined,
      { userInstruction: 'Update the value', mode: 'agent', baselineFiles: { 'caller.js': 'use(value)' } },
    )
    try {
      await fixture.authorize()
      await fixture.executor.settled('coding')
      const session = (await fixture.store.getNativeCodingSession('native-coding'))!
      expect(session.toolReceipts.slice(0, 6).every((r) => !r.error && !(r.result as { error?: string }).error)).toBe(true)
      expect(warned).toEqual(outcome === 'other-source' ? [] : [6])
      if (outcome === 'repeat') {
        expect(session).toMatchObject({ status: 'paused', pauseReason: 'no_progress' })
        expect(turn).toBe(7)
        expect(session.revisions).toEqual([])
      } else {
        expect(session.status).toBe('review')
        expect(session.revisions[0]?.target.files).toContainEqual(
          expect.objectContaining({ path, hash: codingDigest('export const value = 2\n') }),
        )
      }
    } finally {
      await fixture.executor.shutdown()
      await fixture.store.close()
      await rm(fixture.root, { recursive: true, force: true })
    }
  },
  20000,
)

it('shows the shifted parser error before approval and clears it only after a valid rewrite', async () => {
  const path = 'dom.js'
  const broken = '\n'.repeat(265) + '}\n'
  const fixed = 'export const id = 1\n'
  const shifted = fixed + broken
  const calls = [
    write('one', path, broken),
    propose('first'),
    write('two', path, shifted, broken),
    propose('second'),
    call('missing-context', 'apply_patch', { path, expectedHash: codingDigest(shifted), before: 'absent', after: '' }),
    write('three', path, fixed, shifted),
    propose('done'),
  ]
  const views: Array<import('@ai-devflow/shared').CodingHarnessSnapshot> = []
  const requests: string[] = []
  let capture: () => Promise<void>
  const fixture = await codingHarnessFixture(
    async (req) => {
      await capture()
      requests.push(JSON.stringify(req.messages))
      return calls[requests.length - 1] ?? call('stop', 'report_blocked', { reason: 'Unexpected additional turn' })
    },
    undefined,
    {},
    undefined,
    { userInstruction: 'Add dom.js', mode: 'agent' },
  )
  capture = async () => {
    views.push((await fixture.get()).snapshot)
  }
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    expect(views.map((view) => view.revision)).toEqual(Array(7).fill(undefined))
    expect(views[2]?.development).toMatchObject({
      next: 'repair_syntax',
      syntax: { path, line: 266, code: 1128, column: 1, repeats: 1 },
    })
    expect(views[4]?.development).toMatchObject({
      next: 'replan',
      syntax: { path, line: 267, code: 1128, column: 1, repeats: 2 },
    })
    expect(requests[4]).toContain('replan')
    expect(views[5]?.development).toMatchObject({
      next: 'refresh',
      syntax: { path, line: 267, code: 1128, column: 1, repeats: 2 },
    })
    expect(requests[5]).toContain('Patch context')
    expect(views[6]?.development).not.toHaveProperty('syntax')
    const session = await fixture.store.getNativeCodingSession('native-coding')
    expect(session?.status).toBe('review')
    expect(session?.revisions).toHaveLength(1)
    expect(session?.revisions[0]?.target.files).toContainEqual(
      expect.objectContaining({ path, hash: codingDigest(fixed) }),
    )
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
})


it('returns two concrete TypeScript method positions for repair before freezing a single implementation', async () => {
  const path = 'choices.ts'
  const first = '  choose() { return 1 }'
  const second = '  choose(useLast = false) { return useLast ? 2 : 1 }'
  const candidate = ['export class Choices {', first, second, '}', ''].join('\n')
  const fixed = candidate.replace(first, '  choose(): number\n  choose(useLast: boolean): number')
  const { inputs, files, receipts } = await exercise('Add a class with an option for selecting the last item.', [
    write('initial', path, candidate),
    propose('premature'),
    write('correct', path, fixed, candidate),
    propose('ready'),
  ])
  const saved = receipts.find((r) => r.id === 'initial')?.result
  expect(saved).toMatchObject({
    sourceDiagnostics: [{ scope: 'syntax_only', status: 'no_syntax_errors' }],
    duplicateMethods: [
      { path, hash: codingDigest(candidate), first: { line: 2, column: 3 }, second: { line: 3, column: 3 } },
    ],
  })
  expect(inputs[1]).toContain('one implementation')
  expect(inputs[2]).toContain('duplicate_implementation')
  expect(inputs[1]).toContain('repair_implementation')
  expect(inputs[2]).toContain('repair_implementation')
  expect(inputs[3]).not.toContain('repair_implementation')
  expect(receipts.find((r) => r.id === 'correct')?.result).not.toHaveProperty('duplicateMethods')
  expect(files).toContainEqual(expect.objectContaining({ path, hash: codingDigest(fixed) }))
})

it('separates a newly introduced duplicate from a pre-existing one in an edited TypeScript file', async () => {
  const path = 'state.ts'
  const original = 'export class State { pick() {return 0} }\n'
  const duplicate = 'export class State { pick() {return 0} pick(first=false) {return first ? 1 : 0} }\n'
  const correct = 'export class State { pick(first=false) {return first ? 1 : 0} }\n'
  const base = await exercise(
    'Add the option to this method.',
    [
      write('add', path, duplicate, original),
      propose('early'),
      write('fix', path, correct, duplicate),
      propose('fixed'),
    ],
    undefined,
    { [path]: original },
  )
  expect(base.inputs[2]).toContain('duplicate_implementation')
  expect(base.files).toContainEqual(expect.objectContaining({ path, hash: codingDigest(correct) }))
  const unrelated = await exercise(
    'Append an exported constant named revision.',
    [write('constant', path, duplicate + 'export const revision=2\n', duplicate), propose('ready')],
    undefined,
    { [path]: duplicate },
  )
  expect(unrelated.inputs).toHaveLength(2)
})


it('compares duplicates by class and method instead of exempting a file with a different conflict', async () => {
  const path = 'state.ts'
  const a = 'export class A { pick() {} pick() {} }\n'
  const b = 'export class B { pick() {} }\n'
  const clean = 'export class A { pick() {} }\n'
  const broken = "export class B {\n  pick() {}\n  'pick'() {}\n}\n"
  const original = a + b
  const candidate = a + broken
  const moved = clean + broken
  const fixed = clean + b
  const result = await exercise(
    'Fix the existing duplicate and keep one implementation on each class.',
    [
      write('second-conflict', path, candidate, original),
      propose('still-broken'),
      write('moved', path, moved, candidate),
      propose('still-broken-again'),
      write('fixed', path, fixed, moved),
      propose('ready'),
    ],
    undefined,
    { [path]: original },
  )
  expect(result.inputs[2]).toContain('duplicate_implementation')
  expect(result.inputs[4]).toContain('duplicate_implementation')
  expect(result.receipts.find((r) => r.id === 'second-conflict')?.result).toMatchObject({
    duplicateMethods: [{ first: { line: 3 }, second: { line: 4 } }],
  })
  expect(result.files).toContainEqual(expect.objectContaining({ path, hash: codingDigest(fixed) }))
})

it('does not use this host regexp dialect to veto a non-Node runner', async () => {
  const path = 'browser.js'
  const { receipts } = await exercise(
    'Update the filter in browser.js.',
    [write('regex', path, String.raw`export const target = /[\"]/u`), propose('submit')],
    'npm test',
  )
  expect(receipts[0]?.result).toMatchObject({ changedPaths: [path] })
})

it('gives the implementer a discriminating tie test without making it a separate criterion', async () => {
  const { inputs } = await exercise('Rank products by price, breaking ties by the highest rating.', [
    write('sort', 'rank.js', 'export const rank = (a, b) => a.price - b.price || b.rating - a.rating'),
    propose('ready'),
  ])
  expect(inputs[0]).toContain('reverse only the secondary order')
  expect(inputs[0]).not.toContain('submit_independent_checks')
})

it('leaves deliberate negative fixtures outside the Node literal check', async () => {
  const path = 'test/fixtures/invalid.mjs'
  const { receipts } = await exercise('Add a broken module as a negative fixture.', [
    write('add', path, String.raw`export const data = /[\"]/u`), propose('submit'),
  ], 'node --test runner.test.mjs', {
    'runner.test.mjs': "import assert from 'node:assert/strict'; await assert.rejects(import('./test/fixtures/invalid.mjs'), SyntaxError)",
  })
  expect(receipts[0]?.result).toMatchObject({ changedPaths: [path] })
})

it('never describes an unchanged bad pattern as a new syntax failure on the next turn', async () => {
  const path = 'filter.ts'
  const prior = String.raw`export const filter = /[\"]/u`
  const { inputs } = await exercise('Update the comment in filter.ts.', [
    call('read', 'read_file', { path }), write('note', path, prior + ' // legacy filter', prior), propose('ready'),
  ], 'node --test basic.test.mjs', { [path]: prior, 'basic.test.mjs': 'void 0' })
  expect(inputs[2]).not.toContain('regular expression literal')
})
