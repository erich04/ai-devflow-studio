import type { CodingRegressionProof } from '@ai-devflow/shared'
import { interpreterObserver } from './interpreter-observer'
import { testObserver } from './node-test-observer'
import { vitestAssertion } from '../native-coding-vitest-assertions'
import { testSelection } from './extra-tests'

// Executed by the project runner inside the same offline sandbox as the
// selected public command. No raw names, assertion values or messages leave it.
const common = String.raw`
import {writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
const root = process.cwd()
const cases = []
let complete = true
let setupIssue
function noticeSetup(path, error) {
 if(setupIssue || !path || !error)return
 const message=typeof error.message==='string'?error.message.slice(0,400):''
 const kind=error.name==='TypeError' && /is not a function\b/u.test(message)?'missing_call':
   ['MODULE_NOT_FOUND','ERR_MODULE_NOT_FOUND'].includes(error.code) ||
   /^(?:Failed to (?:resolve import|load url)|Cannot find (?:package|module)|The requested module .* does not provide an export)/u.test(message)?'import':undefined
 if(kind)setupIssue={file:relative(root,path),kind}
}
function record(path, identity, status) {
 if (cases.length >= 4096 || typeof path !== 'string') { complete = false; return }
 const id = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
 cases.push({file:relative(root, path),id,status})
}
function save(valid=complete) {
 writeFileSync(resolve(root, report), JSON.stringify({marker,complete:valid,cases,setupIssue}), {flag:'wx',mode:0o600})
}
`
const vitest = String.raw`
import {relative} from 'node:path'
import {createHash} from 'node:crypto'
const assertion=${vitestAssertion}
export default class RegressionReporter {
 onFinished(files=[],unhandled=[]) {
  if(unhandled.length)complete=false
  function visit(file,task,parents) {
   const errors=task.result?.errors??[]
   for(const error of errors)noticeSetup(file,error)
   if(['skip','todo'].includes(task.mode))complete=false
   if(task.type!=='test'){
    if(errors.length||!task.tasks?.length)complete=false
    for(const child of task.tasks??[])visit(file,child,task.filepath?parents:[...parents,task.name])
    return
   }
   const state=task.result?.state
   if(!task.name||task.fails||task.result?.retryCount||task.result?.repeatCount)complete=false
   const failed=state==='fail'&&errors.length&&errors.every(error=>assertion(error)&&
       !/any number of assertion|number of assertions to be called/i.test(error.message??''))
   record(file,[...parents,task.name],state==='pass'&&!errors.length?'pass':failed?'assertion':'invalid')
  }
  for(const item of files)visit(item.filepath,item,[])
  save()
 }
}
`
export function regressionObserver(runner: CodingRegressionProof['runner'], command: string, marker: string) {
  const selection = testSelection(command)
  if (!/^[a-f0-9]{32}$/u.test(marker) || selection?.runner !== runner) throw Error('Invalid regression command')
  const stem = '.devflow-regression-' + marker
  if (runner === 'unittest' || runner === 'minitest') return interpreterObserver(runner, command, marker, stem)
  const module = stem + '.mjs',
    report = stem + '.json'
  return {
    module,
    report,
    source:
      `const marker=${JSON.stringify(marker)},report=${JSON.stringify(report)}\n` +
      common +
      (runner === 'node' ? testObserver(selection.files, true) : vitest),
    command:
      runner === 'node'
        ? command.replace('node --test ', 'node --test --test-reporter=./' + module + ' ')
        : command + ' --reporter=./' + module,
  }
}
