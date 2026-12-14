import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { sha } from './study.mjs'
export const model = 'qwen3.5-4b-local'

export function localEndpoint(port) {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw Error('Invalid loopback port')
  return 'http://127.0.0.1:' + port + '/v1'
}
export function transportBody(endpoint, url, body, max) {
  if (!/^http:\/\/127\.0\.0\.1:\d{4,5}\/v1$/u.test(endpoint) || String(url) !== endpoint + '/chat/completions')
    throw Error('Restricted to the local completion server')
  const data = JSON.parse(body)
  if (data.model !== model || !Array.isArray(data.messages)) throw Error('Incorrect local trial model')
  if (!Number.isSafeInteger(max) || max <= 0 || max > 32768) throw Error('Invalid local output limit')
  const limit = data.max_tokens ?? max
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > max) throw Error('Output limit changed')
  return JSON.stringify({ ...data, temperature: 0.2, seed: 719, max_tokens: limit })
}

// The trial entry point and approval policy are reviewed together. Pin both
// parts and use the same pair for every engine in a comparison, even if the
// compared product also adds opt-in features to its own trial script.
const operatorPairs = new Map([
  [
    '8f470a0d18d37cc6d9380f7c1793439434bfa499e1860cc16a523c8e01aa4ee8',
    'e456451ec082b992ffb1d4fbc30a02a4fe1f616edb0d37edf727f6a514d56676',
  ],
  [
    'ff2cdbea755328aa78e47ab38bace867a2ddc5757da62768197f7125d77494e9',
    'cc78d781df160121e6456febb25a22f5e16e92fbb135435e144ecf88c6e1c8c4',
  ],
])
export function localSources(source, template = source) {
  for (const root of [source, template]) {
    if (!isAbsolute(root) || /['"\r\n\\]/u.test(root)) throw Error('Invalid source')
  }
  const read = (name, digest) => {
    const text = readFileSync(join(template, 'scripts', name), 'utf8')
    if (sha(text) !== digest) throw Error('Changed operator: ' + name)
    return text
  }
  const resolve = (s) =>
    s.replaceAll("from '../", "from '" + source + '/').replaceAll("from './", "from '" + source + '/scripts/')
  const original = readFileSync(join(template, 'scripts', 'native-coding-trial-live.mts'), 'utf8')
  const expected = operatorPairs.get(sha(original))
  if (!expected) throw Error('Changed operator: native-coding-trial-live.mts')
  const operator = resolve(read('native-coding-live-operator.ts', expected))
  const meter = read(
    'native-coding-live-support.ts',
    '2f0350ed88d1e91b74a0bd694d851d615945888aafe36c3c9a922097f6b86ed7',
  )
  // Process-local inference has no API invoice. Preserve the request count, state
  // transitions, token receipts and cancellation; there is no remote credential.
  const support = resolve(
    meter.slice(0, meter.indexOf('  const root = input.roundRoot')) +
      "  if (input.scopeId || input.roundRoot || process.env.DEVFLOW_NATIVE_EVALUATION_ROUND) throw Error('Offline trials reject remote billing scopes')\n" +
      meter.slice(meter.indexOf('  let rows: LedgerRow[] = []')),
  )
    .replace(
      'verifiedModelCallBound(quote)?.costUsd ?? projectedModelCallCost(quote)',
      "quote.model === '" + model + "' && quote.providerId === 'loopback-evaluation' ? 0 : null",
    )
    .replace('settledModelCallCost(row.quote, settlement)', '0')
    .replace(
      'Frozen isolated evaluation limits; unknown calls retain the full request reservation.',
      'No external API. Count and wall time limited on device.',
    )
  const client =
    "import {initializeLocalLedger,localEndpoint,transportBody} from '" +
    import.meta.url +
    "'\n" +
    resolve(original.slice(0, original.indexOf('\nif (process.argv[1]')))
      .replace(source + '/scripts/native-coding-live-support.ts', './support.mts')
      .replace(source + '/scripts/native-coding-live-operator.ts', './operator.mts')
      .replace('paid trial', 'local-only trial')
      .replace(
        'await mkdir(input.output)',
        'await mkdir(input.output)\n  await initializeLocalLedger(input, projectId, ledger)',
      )
      .replaceAll('deepseek-evaluation', 'loopback-evaluation')
      .replaceAll('DeepSeek V4.1 Flash', 'Qwen3.5 4B Q4_K_M')
      .replaceAll('DeepSeek-V4.1-Flash', 'Qwen3.5-4B-Q4_K_M')
      .replaceAll('deepseek-flash', model)
      .replaceAll("'https://api.deepseek.com'", 'endpoint')
      .replace("thinking: { mode: 'enabled', effort: 'high' }", "wireProtocol: 'chat_completions'")
      .replace('context: 1048576', 'context: 131072')
      .replace("options: { thinking: { type: 'enabled' }, reasoningEffort: 'high' }", 'options: {}')
      .replace("provider: 'deepseek'", "provider: 'loopback'")
      .replace(
        '  const start = Date.now()',
        '  const endpoint=localEndpoint(input.port)\n  const start = Date.now()',
      )
      .replace(
        '    await writeFile(path.join(input.output, `wire-',
        '    init={...init,body:transportBody(endpoint,url,init?.body,input.maxOutputTokens)}\n    await writeFile(path.join(input.output, `wire-',
      )
  if (
    !client.includes("from './operator.mts'") ||
    !client.includes('body:transportBody(') ||
    !client.includes('await initializeLocalLedger(input, projectId, ledger)') ||
    client.includes('deepseek') ||
    !client.includes('baseUrl: endpoint') ||
    !support.includes("quote.providerId === 'loopback-evaluation'") ||
    support.includes('openInteractiveRound')
  )
    throw Error('Incomplete offline transport')
  return { client, support, operator }
}

// The governed ledger normally persists on its first reserve. Preserve the
// difference between a failed engine startup and a missing accounting file.
// This runs only after creation of a fresh output directory, never on resume.
export async function initializeLocalLedger(input, projectId, ledger) {
  const { output, maxCalls, maxCostUsd } = input
  if (
    input.roundRoot ||
    input.scopeId ||
    process.env.DEVFLOW_NATIVE_EVALUATION_ROUND ||
    typeof projectId !== 'string' ||
    !projectId ||
    !Number.isSafeInteger(maxCalls) ||
    maxCalls < 1 ||
    !Number.isFinite(maxCostUsd) ||
    maxCostUsd < 0
  )
    throw Error('Invalid offline ledger scope')
  const rows = ledger.records()
  if (!Array.isArray(rows) || rows.length) throw Error('Expected a new local trial')
  const record = { schemaVersion: 1, projectId, maxCalls, maxCostUsd, rows }
  await writeFile(join(output, 'ledger.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
}

export async function generateLocalClient(source, directory, template = source) {
  const texts = localSources(source, template)
  await mkdir(directory, { mode: 0o700 })
  const files = {}
  for (const [name, text] of Object.entries(texts)) {
    await writeFile(join(directory, name + '.mts'), text, { flag: 'wx', mode: 0o600 })
    files[name] = sha(text)
  }
  return { client: join(directory, 'client.mts'), files }
}
