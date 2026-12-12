import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { labelsService } from './labels-service.ts'

export const requestText = 'Implement the approved shipping-label requirements. Start with set_plan, then read the code. ' +
  'Check two public diagnostic batches separately with run_command ["python","audit.py","east"] and then ["python","audit.py","west"] in DIFFERENT turns. ' +
  'After both, use read_history with the first run_command toolCallId and needle "batch-end" to verify the earlier result. ' +
  'Do not edit audit.py. Use write_file for the changes. Run a smoke check, then finish for independent acceptance.'
export const followUp = 'Fix the reported overly long shipping labels in the API. Plan, read the code, edit and verify. Keep prior behavior.'
export function lifecyclePlan(orgId:string,projectId:string) {
  const {plan} = labelsService(orgId,projectId)
  const audit = `import sys
for i in range(160):
    print(f"warehouse {sys.argv[1]}    shelf {i:03d}  row A")
print("batch-end", sys.argv[1], 160)
`
  return { ...plan,files:{...plan.files,'audit.py':audit},knowledge:{lessons:true,sources:[
    {id:'routing',path:'docs/shipping.md',text:'Shipping labels use domain.normalize. Keep HTTP error handling in the WSGI entry point.'},
    {id:'billing',path:'docs/billing.md',text:'Bookkeeping transactions close monthly.'},
  ]} }
}

const label = 'A'.repeat(25)
const boundary = 'B'.repeat(24)
export const incident = {
  source:{id:'length',path:'docs/shipping-limit.md',text:'Enforce label length on the normalized value at the JSON API boundary.'},
  criterion:{id:'LENGTH',requirement:'If a normalized label exceeds 24 characters, /api/labels returns 422 with {"error":"label_too_long"}. Keep 24 valid.',
    layers:['api'],examples:[
      {paths:['app.py'],probe:{layer:'api',method:'GET',path:'/api/labels?label='+label},
        before:{status:200,body:{label}},after:{status:422,body:{error:'label_too_long'}}},
      {paths:['app.py'],probe:{layer:'api',method:'GET',path:'/api/labels?label=+'+boundary+'+'},
        before:{status:200,body:{label:boundary}},after:{status:200,body:{label:boundary}}},
    ]},
}

/** Synthetic protocol driver, deliberately misses EMPTY on the first pass. Not a model-quality measurement. */
export function labelsFixture(credential:string) {
  const {candidate} = labelsService('org','p')
  const app = candidate['app.py']
  const lengthFix = app.replace('        body = json.dumps(data)',`        elif len(data['label']) > 24:
            status, data = '422 Unprocessable Entity', {'error':'label_too_long'}
        body = json.dumps(data)`)
  let stage = 0, index = 0
  const tool = (name:string,args:unknown,id=name+index) => ({type:'function',id,function:{name,arguments:JSON.stringify(args)}})
  const write = (path:string,content:string)=>tool('write_file',{path,content},path.split('.')[0]+String(index))
  const read = (path:string)=>tool('read_file',{path},'read_'+path.split('.')[0])
  const plan = () => tool('set_plan',{steps:['LABEL','EMPTY','KEEP',...(stage===3?['LENGTH']:[])].map(criterionId=>({
    criterionId,files:criterionId==='LABEL'?['domain.py','app.py']:criterionId==='KEEP'?['domain.py']:['app.py'],
  }))})
  const server = createServer(async (req,res)=>{
    const chunks:Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const wire = Buffer.concat(chunks).toString()
    assert(req.headers.authorization === 'Bearer '+credential && !wire.includes(credential))
    assert(!/aisle\+\+three|postal   desk|route   beta/.test(wire))
    if (JSON.parse(wire).messages.length===2) { stage++; index=0 }
    const n = index++
    if (n===0) {
      assert.equal(wire.includes('failedBeforeRepair'),stage>1)
      assert(wire.includes('docs/shipping.md') && !wire.includes('docs/billing.md'))
    }
    const check = tool('run_command',{argv:['python','-c','import app; print(app.normalize(" smoke "))']})
    const calls = stage===3 ? [[plan(),read('app.py')],[write('app.py',lengthFix),check],[]][n] : [
      [plan(),read('domain.py'),read('app.py')],
      [tool('run_command',{argv:['python','audit.py','east']},'east')],
      [tool('run_command',{argv:['python','audit.py','west']},'west')],
      [tool('read_history',{toolCallId:'east',needle:'batch-end'})],
      [write('domain.py',candidate['domain.py']),...(stage===2?[write('app.py',app)]:[]),check],[],
      [write('app.py',app),check],[],
    ][n]
    if (stage!==3 && n===3) assert(wire.includes('Historical tool evidence') && !wire.includes('batch-end east 160'))
    if (stage!==3 && n===4) assert(wire.includes('batch-end east 160'))
    if (stage===1 && n===6) assert(wire.includes('EMPTY.1'))
    assert(calls)
    const tokens = Math.floor(Buffer.byteLength(wire)/3)
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
      model:'deepseek-flash',usage:{prompt_tokens:tokens,completion_tokens:20,prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:tokens},
      choices:[{finish_reason:calls.length?'tool_calls':'stop',message:{role:'assistant',content:calls.length?null:'Done.',
        ...(calls.length && {tool_calls:calls})}}],
    }))
  })
  return server
}
