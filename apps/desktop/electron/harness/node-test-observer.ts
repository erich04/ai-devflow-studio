// This module runs in Node's test runner process. Workers'
// stdout, stack traces and test titles are never interpreted as test reports.
// Require a real per-file summary; an empty file is otherwise a passing test.
export function testObserver(paths: string[], detailed = false) {
  const success = detailed
    ? `{
      const failures=new Set(failed)
      for(const key of ids){
        const [file,...identity]=JSON.parse(key)
        record(resolve(root,file),identity,failures.has(key)?'assertion':'pass')
      }
      save()
    }`
    : 'yield JSON.stringify({tests:ids.length,assertionsFailed:failed.length,casesDigest:digest(ids),failuresDigest:digest(failed),locations})'
  return `import {createHash} from 'node:crypto'
import {relative} from 'node:path'
const expected=new Set(${JSON.stringify(paths)})
const digest=items=>createHash('sha256').update(JSON.stringify(items.sort())).digest('hex')
export default async function* observe(events){
 const ids=[],failed=[],perFile=new Map(),locations=[]
 let invalid=false,total,parents=0
 for await(const event of events){
   const d=event.data
   const file=d.file && relative(process.cwd(),d.file)
   if(event.type==='test:summary'){
     if(!d.file){
       if(total)invalid=true
       total=d.counts
     }else{
       if(!expected.has(file) || perFile.has(file)) invalid=true
       perFile.set(file,d.counts)
     }
     continue
   }
   if(event.type!=='test:pass'&&event.type!=='test:fail')continue
   const error=d.details?.error
   const rejected=event.type==='test:fail'
   ${detailed ? 'if(rejected)noticeSetup(d.file,error?.cause)' : ''}
   if(d.skip||d.todo||!expected.has(file))invalid=true
   if(d.details?.type==='suite'){
     if(rejected&&error?.failureType!=='subtestsFailed')invalid=true
     continue
   }
   if(d.details?.type!=='test'||!d.line||!d.column||typeof d.name!=='string'||ids.length>=10000){
     invalid=true
     continue
   }
   const identity=JSON.stringify([file,d.line,d.column,d.nesting,d.name])
   ids.push(identity)
   if(rejected){
     if(error?.failureType==='subtestsFailed'){
       parents++
       continue
     }
     if(error?.failureType!=='testCodeFailure'||error.cause?.code!=='ERR_ASSERTION')invalid=true
     failed.push(identity)
     const index=[...expected].indexOf(file)
     if(locations.length<5&&!locations.some(x=>x.file===index&&x.line===d.line))
       locations.push({file:index,line:d.line})
   }
 }
 const complete=c=>c && c.tests>0 && c.tests===c.failed+c.passed && !c.cancelled && !c.skipped && !c.todo
 if(invalid||!complete(total)||total.tests!==ids.length||total.failed!==failed.length+parents||(parents&&!failed.length)||
     perFile.size!==expected.size||![...perFile.values()].every(complete)||
     new Set(ids).size!==ids.length)${detailed ? '{save(false)}' : "yield '{}'"}
 else ${success}
}
`
}
