// Reuse the sealed fault triggers, assertions and project generator verbatim from
// the product under evaluation. Bind only a local transport and a fresh project.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha } from './study.mjs'
import { model } from './local-driver.mjs'

const groups = [
  ['deep-native-v2', 'deep-native-v3', 'deep-opencode'],
  ['clarification'],
  ['steering'],
  ['unknown'],
  ['application', 'verification'],
  ['children', 'child_cancel'],
  ['file_conflict', 'file_success'],
  ['mutation', 'business', 'manual'],
]
export const faultCases = groups.flat()
export function faultScores(rows) {
  if (
    rows.length !== faultCases.length ||
    rows.some(
      (row, i) =>
        row.id !== faultCases[i] ||
        !Number.isSafeInteger(row.calls) ||
        row.calls < 1 ||
        row.calls > (row.id.startsWith('deep-') ? 192 : 48) ||
        !Number.isSafeInteger(row.unknown) ||
        row.unknown < 0 ||
        row.unknown > row.calls ||
        !Number.isSafeInteger(row.durationMs) ||
        row.durationMs < 0 ||
        typeof row.passed !== 'boolean' ||
        !/^[a-f0-9]{64}$/u.test(row.receipt),
    )
  )
    throw Error('Invalid fault series')
  const passed = Object.fromEntries(rows.map((row) => [row.id, row.passed]))
  return {
    groups: groups.length,
    passedGroups: groups.filter((ids) => ids.every((id) => passed[id])).length,
    observations: rows.length,
    passed,
    calls: rows.reduce((n, r) => n + r.calls, 0),
    unknown: rows.reduce((n, r) => n + r.unknown, 0),
  }
}

function section(text, start, end) {
  const a = text.indexOf(start),
    b = text.indexOf(end, a + start.length)
  if (a === -1 || b === -1) throw Error('Changed interactive operator')
  return text.slice(a, b)
}

export function localFaultSources(source) {
  const read = (name, digest) => {
    const text = readFileSync(join(source, 'scripts/native-coding-' + name), 'utf8')
    if (![digest].flat().includes(sha(text))) throw Error('Unexpected operator ' + name)
    return text
  }
  // Apply the same additional manual check on the archived (pre-fix) operator.
  const op = read('interactive-live.mjs', [
    '90975705a2e1c23f32f71d904e70c856646587249099956252d087441db801a2',
    '16bb20b62a5efbc2e128c3856fd24bffad02146b03254f8a5e1eb72e2b6b224c',
  ]).replace(
    "  const final = await approve(client, view, { manualValidationEvidence: 'Operator inspected the actual value.js bytes: export const value = 1. No automated test ran.' })",
    "  const final = await approve(client, view, { manualValidationEvidence: manualEvidence(view, await deliveredValue('manual'), baseFiles['value.js']) })\n  manualEvidence(view, await deliveredValue('manual'), baseFiles['value.js'])",
  )
  const child = read('interactive-worker.mts', '3aaffabab1f15ab3710b2524d5ffc5812dfb89583d98a97bbb10fa8cd0d2c03b')
  const deepOp = read('deep-live.mts', 'e5f7b4f4ca281be0a8fbab7dfafae183e830230943fb8653d7678ca8166ff9d9')
  const deep =
    section(deepOp, 'const files:', "await saveJson(path.join(root, 'frozen.json')").replace(
      /const files:[^\n]+ = \{/u,
      'const files = {',
    ) + '\nexport { files,prompt,independent }\n'
  const evidence = new URL('./manual-evidence.mjs', import.meta.url).href
  const scenarios =
    "import {manualEvidence} from '" +
    evidence +
    "'\n" +
    section(op, 'import { spawn', 'import { createInteractiveRound') +
    `export async function execute({output,scenarioList,revision,budget,startWorker,checkedCommand}){
 const roundRoot=path.dirname(output),attempt='on-device'
 ` +
    section(op, 'const save =', 'if (results.some(result => !result.passed))')
      .replace("execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim()", 'revision')
      .replace("model: 'deepseek-flash', thinking: 'high'", "model: '" + model + "', thinking: 'off'")
      .replace(/  const child = spawn\(process\.execPath, .+\n/u, '  const child=startWorker(output,id,mode)\n')
      .replace("profile: 'trusted_local'", "profile: 'os_sandbox', network:'none'")
      .replaceAll('execFileSync(process.execPath,', 'await checkedCommand(')
      .replace('console.log(JSON.stringify(record))', '')
      .replace('paid worker', 'worker') +
    'return results\n}finally{budget.close()}\n}\n'
  const driver = new URL('./local-driver.mjs', import.meta.url).href
  if (/['"\\\r\n]/u.test(source)) throw Error('Invalid source path')
  const worker =
    section(child, 'import { readFile', 'import { openInteractiveRound')
      .replaceAll("from '../", "from '" + source + '/')
      .replace("from './native-coding-live-support.ts'", "from './support.mts'") +
    `import {createEvaluationLedger} from './support.mts'
 import {localEndpoint,transportBody,model} from '${driver}'
 const [configPath,mode]=process.argv.slice(2)
 const config=JSON.parse(await readFile(configPath,'utf8'))
 const root=config.root,delivery=path.join(root,'delivery')
 await mkdir(root,{recursive:true,mode:0o700})
 let wire=''
 for await(const chunk of process.stdin) wire+=String(chunk)
 const {port,key:apiKey,limits}=JSON.parse(wire)
 const endpoint=localEndpoint(port)
 const meter=await createEvaluationLedger({file:path.join(path.dirname(configPath),'local-meter.json'),projectId:'interactive',maxCalls:limits.maxCalls,maxCostUsd:limits.maxCostUsd})
 const ledger={...meter,limits}
 ` +
    child
      .slice(child.indexOf('const send ='))
      .replace(
        "id: 'deepseek-interactive', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', apiKey, thinking: { mode: 'enabled', effort: 'high' }",
        "id: 'loopback-evaluation', model,baseUrl:endpoint,apiKey,wireProtocol:'chat_completions'",
      )
      .replace(
        "const response = await fetch(url, { ...init, redirect: 'error' })",
        "const response = await fetch(url, { ...init, body:transportBody(endpoint,url,String(init?.body),limits.maxOutputTokens), redirect: 'error' })",
      )
      .replace(/    if \(ledger\.limits\.cny[^\n]+\n/u, '')
  if (
    /deepseek|keyPath|keyFile|trusted_local|execFileSync\(process.execPath/iu.test(worker + scenarios) ||
    !worker.includes('body:transportBody(') ||
    !scenarios.includes('const child=startWorker(') ||
    scenarios.split("manualEvidence(view, await deliveredValue('manual')").length !== 3 ||
    !scenarios.includes("profile: 'os_sandbox'") ||
    !deep.includes('const files = {')
  )
    throw Error('Changed fault protocol')
  return { deep, scenarios, worker }
}

const hash = (object) => sha(JSON.stringify(object))
const keys = (object, names) => JSON.stringify(Object.keys(object).sort()) === JSON.stringify([...names].sort())
export function faultReceipt(result, protocol) {
  if (
    !keys(result, ['id', 'calls', 'unknown', 'durationMs', 'stop', 'passed', 'record', 'ledger']) ||
    ![result.record, result.ledger, protocol].every((x) => typeof x === 'string' && /^[a-f0-9]{64}$/u.test(x)) ||
    (result.passed
      ? result.stop !== null
      : !['not_ready', 'time_limit', 'scope', 'assertion', 'unknown_replay'].includes(result.stop)) ||
    (result.id === 'unknown' && result.passed && !result.unknown)
  )
    throw Error('Invalid fault evidence')
  return { ...result, receipt: hash({ protocol, result }) }
}
export function checkFaultReport(report, studyDigest, revision) {
  if (
    !keys(report, [
      'schemaVersion',
      'releaseReady',
      'provider',
      'model',
      'studyDigest',
      'revision',
      'protocol',
      'rows',
      'scores',
    ]) ||
    report.schemaVersion !== 1 ||
    report.releaseReady !== false ||
    report.provider !== 'loopback' ||
    report.model !== model ||
    report.studyDigest !== studyDigest ||
    report.revision !== revision ||
    !Array.isArray(report.rows) ||
    report.rows.some(({ receipt, ...result }) => receipt !== faultReceipt(result, report.protocol).receipt) ||
    hash(faultScores(report.rows)) !== hash(report.scores)
  )
    throw Error('Inconsistent interactive evidence')
  return report.scores
}
