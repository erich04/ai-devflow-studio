import {
  type AcceptanceExpectation, cliOutcome, acceptanceText, canonicalExecutionJson, compileAcceptanceCases, executionChoice, executionRecord,
} from '@ai-devflow/shared'

export type ServiceProbe =
  | { layer:'unit'; file:string; symbol:string; args: unknown[] }
  | { layer:'api'; method:'GET' | 'POST'; path:string; body?:unknown }
  | { layer:'browser'; path:string; result:string; form?:{ field:string; value:string; submit:string; action:string } }

const layers = ['unit','api','browser'] as const
function only(row: Record<string,unknown>, keys: string[]) {
  if (Object.keys(row).some(key => !keys.includes(key))) throw new Error('Unknown check field')
}
function identifier(input: unknown) {
  if (typeof input !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(input)) throw new Error('Invalid check identifier')
  return input
}
function requestPath(value: unknown) {
  const path = acceptanceText(value, 1024)
  if (!/^\/(?!\/)[A-Za-z0-9_./?&=%+~-]*$/.test(path) || /(?:^|\/)\.{1,2}(?:\/|\?|$)/.test(path) ||
      /%(?![A-F0-9]{2})|%(?:0[0-9a-f]|1[0-9a-f]|2f|5c|2e)/i.test(path)) throw new Error('Expected a relative application route')
  return path
}
export function checkProbe(value: unknown, files: string[]): ServiceProbe {
  const row = executionRecord(value)
  const layer = executionChoice(row.layer, layers, 'check layer')
  if (layer === 'unit') {
    only(row, ['layer','file','symbol','args'])
    const file = acceptanceText(row.file,180)
    if (!files.includes(file) || !file.endsWith('.py') || !Array.isArray(row.args) || row.args.length > 16)
      throw new Error('Invalid unit check')
    return { layer, file, symbol:identifier(row.symbol), args:row.args }
  }
  const path = requestPath(row.path)
  if (layer === 'api') {
    only(row, ['layer','method','path','body'])
    const method = executionChoice(row.method, ['GET','POST'] as const, 'HTTP method')
    if (method === 'GET' && 'body' in row) throw new Error('GET does not accept a body')
    return { layer, path, method, ...(method === 'POST' && Object.hasOwn(row, 'body') && {body:row.body}) }
  }
  only(row, ['layer','path','result','form'])
  const result = identifier(row.result)
  if (!('form' in row)) return { layer, path, result }
  const form = executionRecord(row.form)
  only(form, ['field','value','submit','action'])
  const action = requestPath(form.action)
  if (action.includes('?')) throw new Error('Form action must be a path')
  return { layer, path, result, form:{ field:identifier(form.field), value:acceptanceText(form.value, 1024),
    submit:identifier(form.submit), action } }
}

export function serviceExpected(probe: ServiceProbe, value: unknown) {
  if (probe.layer === 'browser') acceptanceText(value, 4096)
  if (probe.layer === 'api') {
    const response = executionRecord(value)
    only(response,['status','body'])
    if (!Number.isInteger(response.status) || Number(response.status) < 200 ||
        Number(response.status) > 599 || !('body' in response)) throw new Error('Invalid HTTP expectation')
  }
  return canonicalExecutionJson(value)
}

type Compiled = ReturnType<typeof compileAcceptanceCases>
export type DeliveryCase = Compiled['cases'][number] & { probe?: ServiceProbe; paths: string[] }
export function compileChecks(version: 1 | 2, criteria: unknown, files: string[]) {
  if (version === 1) {
    const cli = compileAcceptanceCases(criteria)
    const cases: DeliveryCase[] = cli.cases.map(row => ({ ...row, paths:files }))
    return { ...cli, cases }
  }
  if (!Array.isArray(criteria) || criteria.length > 12) throw new Error('Expected reviewed criteria')
  const checks: Array<{ probe: ServiceProbe; paths:string[] }> = []
  const seen = new Set<string>()
  // Reuse the same criterion IDs, bounds and baseline witness rule as CLI plans.
  const compiled = compileAcceptanceCases(criteria.map(item => {
    const row = executionRecord(item)
    only(row, ['id','requirement','layers','examples'])
    if (!Array.isArray(row.layers) || !row.layers.length || !Array.isArray(row.examples)) throw new Error('Missing check layers')
    const required = new Set(row.layers.map(value => executionChoice(value, layers, 'required layer')))
    if (required.size !== row.layers.length) throw new Error('Duplicate check layer')
    const covered = new Set<string>()
    const examples = row.examples.map(sample => {
      const example = executionRecord(sample)
      only(example, ['probe','before','after','paths'])
      const probe = checkProbe(example.probe, files)
      const key = acceptanceText(canonicalExecutionJson(probe), 8192)
      if (seen.has(key) || !required.has(probe.layer) || !Array.isArray(example.paths)) throw new Error('Invalid or duplicate probe')
      const paths = example.paths.map(path => acceptanceText(path,180))
      if (!paths.length || paths.some(p => !files.includes(p)) || new Set(paths).size !== paths.length ||
          (probe.layer === 'unit' && !paths.includes(probe.file))) throw new Error('Invalid check impact map')
      seen.add(key)
      covered.add(probe.layer)
      checks.push({ probe, paths })
      return { argv:[String(checks.length)], before:serviceExpected(probe,example.before), after:serviceExpected(probe,example.after) }
    })
    if (required.size !== covered.size) throw new Error('Missing required layer')
    return { id:row.id, requirement:row.requirement, examples }
  }))
  const cases: DeliveryCase[] = compiled.cases.map((row, i) => ({ ...row, ...checks[i]!, argv:[] }))
  return { ...compiled, cases }
}

export function impactPlan(cases: DeliveryCase[], files: string[], changed: string[], failed: Set<string>) {
  const mapped = new Set(cases.flatMap(row => row.paths))
  const unmapped = files.filter(file => !mapped.has(file))
  const all = !changed.length || changed.some(path => !mapped.has(path))
  const focus = cases.filter(row => all || failed.has(row.id) || row.paths.some(file => changed.includes(file)))
  return { focus, remaining:cases.filter(row => !focus.includes(row)), unmapped }
}

// Only the failed comparison crosses the private oracle boundary. Neither
// the candidate's output nor the expected status, values or inputs do.
export function mismatchDimension(row:DeliveryCase, observed:AcceptanceExpectation) {
  if(!row.probe) {
    const actual=cliOutcome(observed),expected=cliOutcome(row.after)
    return actual.exitCode!==expected.exitCode?'exit_code':actual.stdout!==expected.stdout?'stdout':'stderr'
  }
  if(typeof observed!=='string'||typeof row.after!=='string')return 'service_execution'
  const actual=JSON.parse(observed), expected=JSON.parse(row.after)
  switch(row.probe.layer) {
    case 'api':
      return actual?.status!==expected.status?'http_status':'response_body'
    case 'browser':
      return typeof actual==='string'?'rendered_text':'page_contract'
    case 'unit':{
      const shape=(value:unknown)=>value===null?'null':Array.isArray(value)?'array':typeof value
      return shape(actual)===shape(expected)?'return_value':'return_type'
    }
  }
}
