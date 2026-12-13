// @vitest-environment node
import { mkdtemp, rm, writeFile, readFile, readdir, stat, symlink, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { digestExecutionJson, ExecutionJobError, sha256Text, type DeliveryHistory } from '@ai-devflow/shared'
import { exportDelivery } from '../delivery-export'
import { buildIncidentPlan, prepareDelivery, compileDeliveryPlan, publishDeliveryPlan } from './verified-delivery'

const roots:string[] = []
afterEach(async () => { for (const dir of roots.splice(0)) await rm(dir,{recursive:true,force:true}) })

const job = { id:'prior',workRequestId:null, orgId:'org',projectId:'p',inputDigest:'a'.repeat(64),leaseEpoch:2 }
const sources = [{ id:'labels', path:'docs/labels.md',text:'Use the shipping labels domain helper for every normalization.' },
  { id:'unrelated', path:'docs/other.md',text:'Account reconciliation batch runs monthly.' }]
const plan = {version:2,orgId:job.orgId,projectId:job.projectId,entry:'app.py',files:{'app.py':'base'},
  knowledge:{ lessons:true, sources },
  criteria:[{id:'LABEL',requirement:'Normalize shipping labels',layers:['unit'],
    examples:[{paths:['app.py'],probe:{layer:'unit',file:'app.py',symbol:'normalize',args:['blind input']},
      before:'old',after:'private oracle'}]}] }
const current = { ...job,id:'current' }
async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(),'reviewed-memory-'))
  roots.push(root)
  const run = async (files:Record<string,string>)=>({ stdout:JSON.stringify(files['app.py']==='private source'?'private oracle':'old'),
    stderr:'',exitCode:0,timedOut:false,truncated:false })
  async function attempt(input:unknown) { return prepareDelivery(root,current,await publishDeliveryPlan(root,input),run) }
  const digest = await publishDeliveryPlan(root,plan)
  const proof = await (await prepareDelivery(root,job,digest,run)).check({'app.py':'private source'})
  if (proof.status !== 'passed') throw new Error()
  const reference = { id:job.id, inputDigest:job.inputDigest,leaseEpoch:job.leaseEpoch,artifactDigest:proof.artifactDigest,
    updatedAt:new Date().toISOString(), casesDigest:await digestExecutionJson(proof.cases), deliveryDigest:digest,repaired:['LABEL.1'] }
  const history:DeliveryHistory = { evidence:[reference],invalid:0,quarantined:0 }
  return { root,attempt,reference,history }
}

it('ranks reviewed references with applicable, deduplicated repairs without exposing previous content', async () => {
  const { attempt,reference,history } = await setup()
  const target = await attempt(plan)
  const recall = await target.recall('shipping labels',async()=>({...history, evidence:[reference,reference]}))
  expect(recall.report).toMatchObject({status:'ready',sources:[{id:'labels'}],lessons:[{jobId:'prior',criterionId:'LABEL'}],
    rejected:{duplicate:1} })
  expect(recall.text).toContain('LABEL.1')
  expect(recall.text).toContain('app.py')
  expect(recall.text).not.toMatch(/private|blind input|monthly/)
  expect(JSON.stringify(recall.report)).not.toContain('domain helper')
  expect((await target.recall('shipping',async()=>({...history,evidence:[],quarantined:1}))).report)
    .toMatchObject({lessons:[],rejected:{quarantined:1}})
})

it('rejects stale rules, sources, baselines, expired, mismatched and unavailable evidence', async () => {
  const { root,attempt,reference,history } = await setup()
  for (const change of [{ files:{'app.py':'drifted'} },{knowledge:{lessons:true,sources:[]}},
    { criteria:[{...plan.criteria[0],requirement:'Updated labels'}] },
    { criteria:[{...plan.criteria[0],examples:[{...plan.criteria[0]!.examples[0],after:'new contract'}]}] }]) {
    const recall = await (await attempt({...plan,...change})).recall('labels',async()=>history)
    expect(recall.report).toMatchObject({lessons:[],rejected:{stale:1}})
  }
  const target = await attempt(plan)
  const invalid = [{leaseEpoch:1},{id:'other'},{casesDigest:'a'.repeat(64)},{inputDigest:'b'.repeat(64)}]
  const recall = await target.recall('labels',async()=>({...history,evidence:[
    ...invalid.map(extra=>({...reference,...extra})),{...reference,updatedAt:'2000-01-01T00:00:00Z'},
  ]}))
  expect(recall.report).toMatchObject({lessons:[],rejected:{invalid:4,expired:1}})
  await writeFile(path.join(root,'artifacts',reference.artifactDigest+'.json'),'{}')
  expect((await target.recall('labels',async()=>history)).report).toMatchObject({lessons:[],rejected:{invalid:1}})
  expect((await target.recall('labels',async()=>{throw new Error('path')})).report).toMatchObject({status:'unavailable',lessons:[]})
  await expect(target.recall('labels',async()=>{throw new ExecutionJobError('FENCED')})).rejects.toMatchObject({code:'FENCED'})
})

it('confines source metadata to reviewed plans and applies byte and item budgets', async () => {
  const {attempt} = await setup()
  for (const value of [{path:'../private.md'},{path:'app.py'},{text:'a'.repeat(4000)},{text:' '},{other:'bad'}]) {
    expect(()=>compileDeliveryPlan({...plan,knowledge:{lessons:false,sources:[{...sources[0],...value}]}})).toThrow()
  }
  const many = Array.from({length:12},(_,i)=>({...sources[0],id:'item'+i,path:'docs/rule'+i+'.md',text:'labels '+('中文'.repeat(200))}))
  const target = await attempt({...plan,knowledge:{lessons:false,sources:many}})
  let called = false
  const {text,report} = await target.recall('labels',async()=>{called=true;throw new Error()})
  expect(called).toBe(false)
  expect(report.sources.length).toBeGreaterThan(0)
  expect(report.sources.length).toBeLessThan(4)
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4000)
})

it('turns an incident into a new change against the accepted code, with old checks now regressions', async () => {
  const {root,attempt,reference,history} = await setup()
  const incident = { source:{id:'unicode',path:'docs/unicode.md',text:'Keep non-Latin labels legible.'},
    criterion:{id:'CJK',requirement:'Normalize CJK whitespace in labels',layers:['unit'],
      examples:[{paths:['app.py'],probe:{layer:'unit',file:'app.py',symbol:'normalize',args:['中文  标签']},
        before:'private oracle',after:'中文 标签'}]} }
  const next = await buildIncidentPlan(root,job,reference,incident)
  expect(next.files).toEqual({'app.py':'private source'})
  expect(compileDeliveryPlan(next).cases.map(row=>row.kind)).toEqual(['regression','change'])
  expect((await (await attempt(next)).recall('labels',async()=>history)).report)
    .toMatchObject({lessons:[{jobId:'prior'}],sources:expect.arrayContaining([expect.objectContaining({id:'unicode'})])})
  await expect(buildIncidentPlan(root,{...job,projectId:'other'},reference,incident)).rejects.toThrow()
  await expect(buildIncidentPlan(root,job,reference,{...incident, files:{}})).rejects.toThrow()
  await expect(buildIncidentPlan(root,job,reference,{...incident,criterion:plan.criteria[0]})).rejects.toThrow()
})

it('exports fresh private review trees only for the verified scope, lease and checks', async () => {
  const {root, reference}=await setup()
  const parent=await mkdtemp(path.join(os.tmpdir(),'operator-review-'))
  roots.push(parent)
  const linked=path.join(root,'link')
  await symlink(parent,linked,'dir')
  await expect(exportDelivery(root,job,reference,linked)).rejects.toThrow()
  await expect(exportDelivery(root,{...job,projectId:'foreign'},reference,parent)).rejects.toThrow()
  await expect(exportDelivery(root,job,{...reference,leaseEpoch:1},parent)).rejects.toThrow()
  await expect(exportDelivery(root,job,{...reference,casesDigest:'b'.repeat(64)},parent)).rejects.toThrow()
  expect(await readdir(parent)).toEqual([])
  const review=await exportDelivery(root,{...job,workRequestId:'request'},reference,parent)
  expect(review.changed).toEqual(['app.py'])
  expect(path.dirname(review.directory)).toBe(await realpath(parent))
  const candidate=path.join(review.directory,'candidate','app.py')
  expect((await stat(review.directory)).mode & 0o077).toBe(0)
  expect((await stat(candidate)).mode & 0o177).toBe(0)
  expect(await readFile(path.join(review.directory,'baseline','app.py'),'utf8')).toBe('base')
  expect(await readFile(candidate,'utf8')).toBe('private source')
  const manifest=await readFile(path.join(review.directory,'manifest.json'),'utf8')
  expect(manifest).not.toMatch(/private|blind input|domain helper/)
  expect(await sha256Text(manifest)).toBe(review.manifestDigest)
  expect(JSON.parse(manifest)).toMatchObject({
    jobId:job.id,workRequestId:'request',artifactDigest:reference.artifactDigest,leaseEpoch:job.leaseEpoch,
    files:[{path:'app.py',before:await sha256Text('base'),after:await sha256Text('private source')}],
  })
  await writeFile(candidate,'local edit')
  expect((await exportDelivery(root,job,reference,parent)).directory).not.toBe(review.directory)
  expect(await readFile(candidate,'utf8')).toBe('local edit')
})
