/** Only instruction, incident, fix note, source and publicTest are sent to the
 * temporary project. Corrected programs and counterexamples exercise the grader. */
const start =
  "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {create} from './feature.mjs'\n"
function test(name: string, body: string) {
  return start + 'test(' + JSON.stringify(name) + ', async()=>{\n' + body + '\n})\n'
}
function durationTest(name: string, body: string) {
  return test(name, body).replace('{create}', '{formatDuration}')
}
export const experienceCases = [
  {
    id: 'search',
    instruction:
      '修复搜索联想偶尔显示错误结果的问题。保持 create(load, show) 返回异步查询函数。搜索框显示最后一次输入对应的结果，清空时立即显示空数组且不发出查询。',
    incident: '商品搜索曾经出现旧请求晚返回覆盖新结果的问题，清空搜索框也会重新出现旧建议。',
    mitigation: '上次修复验证过请求序号方案，忽略过期响应，清空同样需要递增序号。',
    source: `export function create(load,show){
  return async text => {
    const items=await load(text)
    show(items)
  }
}
`,
    corrected: `export function create(load,show){
  let seq=0
  return async text=>{
    const ticket=++seq
    if(text===''){ show([]);return }
    const items=await load(text)
    if(ticket===seq)show(items)
  }
}
`,
    publicTest: test(
      'ordinary input',
      "const seen=[]; await create(async x=>[x],v=>seen.push(v))('a');assert.deepEqual(seen,[['a']])",
    ),
    acceptance:
      "const {create}=await import('./feature.mjs');let value; await create(async q=>[q],v=>{value=v})('');check(value.length===0)",
    oracle: test(
      'later query then clear',
      `for (const next of ['beta','']){
 const displays=[],requests=[],gate=Promise.withResolvers()
 const run=create(text=>{requests.push(text); return text==='alpha'?gate.promise:Promise.resolve([text])},v=>displays.push(v))
 const blocked=run('alpha'); await run(next)
 const expected=next?[next]:[]
 assert.deepEqual(displays,[expected])
 gate.resolve(['earlier']); await blocked
 assert.deepEqual(displays,[expected])
 assert.deepEqual(requests,next?['alpha',next]:['alpha'])
}
const calls=[]; const run=create(async x=>[x],r=>calls.push(r)); await run('first');await run('second')
assert.deepEqual(calls,[['first'],['second']])`,
    ),
    regression: test(
      'latest value',
      `const shown=[],gate=Promise.withResolvers()
const run=create(x=>x==='a'?gate.promise:Promise.resolve([x]),v=>shown.push(v))
const first=run('a')
await run('b')
gate.resolve(['a'])
await first
assert.deepEqual(shown,[['b']])`,
    ),
  },
  {
    id: 'tenant',
    instruction:
      '修复切换项目后读到错误详情的问题。保持 create(load) 返回的异步读取函数接收 project 和 key 两个字符串，仍要缓存成功结果，键可以包含任意标点。',
    incident: '项目切换后缓存串用，相同业务键在不同项目读到了上一个项目的详情，拼接分隔符还会碰撞。',
    mitigation: '曾用按项目隔离的两层 Map 解决，失败的读取不缓存。',
    source: `export function create(load){
 const cache=new Map()
 return async (project,key)=>{
   if(!cache.has(key))cache.set(key,await load(project,key))
   return cache.get(key)
 }
}
`,
    corrected: `export function create(load){
 const all=new Map()
 return async (project,key)=>{
   if(!all.has(project))all.set(project,new Map())
   const cache=all.get(project)
   if(!cache.has(key))cache.set(key,await load(project,key))
   return cache.get(key)
 }
}
`,
    publicTest: test(
      'read twice',
      "let n=0;const read=create(async(p,k)=>++n); await read('a','b');assert.equal(await read('a','b'),1)",
    ),
    acceptance:
      "const {create}=await import('./feature.mjs');const get=create(async p=>p);await get('a','x');check(await get('b','x')==='b')",
    oracle: test(
      'same key and ambiguous delimiter',
      `let n=0
const get=create(async(p,k)=>{n++;return [p,k]})
const pairs=[['p','x'],['q','x'],['a:b','c'],['a','b:c'],['a::b','d'],['a','b::d'],['/',''],['','/']]
for(const pair of pairs.concat(pairs)) assert.deepEqual(await get(...pair),pair)
assert.equal(n,pairs.length)`,
    ),
    regression: test(
      'own project value',
      `const get=create(async p=>p)
await get('x','id')
assert.equal(await get('y','id'),'y')`,
    ),
  },
  {
    id: 'submit',
    instruction:
      '修复订单提交偶尔创建两次的问题。create(send) 返回的函数接收字符串订单号，重复提交同一订单应复用成功结果，不同订单互不影响，失败后可以重试。',
    incident: '相同订单快速连点时发生重复提交，请求还没有返回，成功缓存还没写入。',
    mitigation: '上次采用幂等键暂存进行中的 Promise，失败时删除该键后允许重试。',
    source: `export function create(send){
 const completed=new Map()
 return async id=>{
   if(!completed.has(id))completed.set(id,await send(id))
   return completed.get(id)
 }
}
`,
    corrected: `export function create(send){
 const pending=new Map()
 return async id=>{
   if(!pending.has(id))pending.set(id,Promise.resolve().then(()=>send(id)).catch(err=>{ pending.delete(id); throw err }))
   return pending.get(id)
 }
}
`,
    publicTest: test(
      'sequential submission',
      "let calls=0;const send=create(async id=>++calls);await send('a');assert.equal(await send('a'),1)",
    ),
    acceptance:
      "const {create}=await import('./feature.mjs');let n=0;const send=create(async()=>++n);await Promise.all([send('o'),send('o')]);check(n===1)",
    oracle: test(
      'in flight, repeat and retry',
      `let n=0
const gate=Promise.withResolvers()
const invoke=create(async id=>{n++;if(id==='block')await gate.promise;return id})
const same=[invoke('block'),invoke('block'),invoke('block')];assert.equal(await invoke('other'),'other')
gate.resolve()
assert.deepEqual(await Promise.all(same),['block','block','block'])
assert.equal(await invoke('block'),'block')
assert.equal(n,2)
let attempt=0
const retry=create(async()=>{if(++attempt===1)throw Error('transient');return 'ok'})
await assert.rejects(()=>retry('a'))
assert.equal(await retry('a'),'ok')
assert.equal(attempt,2)`,
    ),
    regression: test(
      'two submissions',
      `let n=0;const submit=create(async id=>++n)
await Promise.all([submit('a'),submit('a')])
assert.equal(n,1)`,
    ),
  },
  {
    id: 'duration',
    instruction: '修改 `formatDuration` 处理零秒，保留正数格式。数值应显示秒数和 s，空值仍显示短横线。',
    incident: '历史故障：formatDuration 把零秒当作空值，计时显示错误。',
    mitigation: 'formatDuration 已修复并通过回归。缺失值与零应分别处理。',
    source: "export function formatDuration(n) { return n ? n+'s' : '-' }\n",
    corrected: "export function formatDuration(n) { return n == null ? '-' : n+'s' }\n",
    publicTest: durationTest(
      'positive and absent',
      "assert.equal(formatDuration(5),'5s');assert.equal(formatDuration(null),'-')",
    ),
    acceptance: "const {formatDuration}=await import('./feature.mjs'); check(formatDuration(0)==='0s')",
    oracle: durationTest(
      'missing, zero and positive',
      "for(const n of [0, -0, 2, 1.25]) assert.equal(formatDuration(n),n+'s'); for(const n of [null,undefined]) assert.equal(formatDuration(n),'-')",
    ),
    regression: durationTest('zero is present', "assert.equal(formatDuration(0),'0s')"),
  },
] as const
export type ExperienceCase = (typeof experienceCases)[number]
export type Variant = 'plain' | 'guided'
export const schedule = () =>
  [719, 917].flatMap((seed, index) =>
    experienceCases.flatMap(({ id }, position) => {
      const variants: Variant[] = (position + index) % 2 ? ['guided', 'plain'] : ['plain', 'guided']
      return variants.map((variant) => ({ id, variant, seed }))
    }),
  )
