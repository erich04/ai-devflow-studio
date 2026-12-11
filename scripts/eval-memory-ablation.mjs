import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { evaluateMemoryAblationSuite, runMemoryAblationLive, verifyFrozenAblationSuite } from '../packages/shared/src/eval/memory-ablation.ts'
import { validateReportOutput, writeEvalReport } from '../packages/shared/src/eval/eval-report.ts'

export { evaluateMemoryAblationSuite, runMemoryAblationLive, verifyFrozenAblationSuite }
export { computeAblationSuiteDigest } from '../packages/shared/src/eval/memory-ablation.ts'
export { formatMemoryAblationMarkdown, serializeEvalReportJson } from '../packages/shared/src/eval/eval-report.ts'
const defaultFixture = new URL('../docs/evaluation/fixtures/memory-ablation-suite.json', import.meta.url)

async function main() {
  const { values } = parseArgs({ options: {
    mode: { type: 'string', default: 'replay' }, fixture: { type: 'string' },
    'expected-sha256': { type: 'string' }, adapter: { type: 'string' },
    format: { type: 'string' }, 'output-json': { type: 'string' }, 'output-md': { type: 'string' },
  } })
  validateReportOutput(values)
  if (!['replay', 'live'].includes(values.mode)) throw new Error('Invalid --mode (expected replay or live)')
  if (values.mode === 'replay' && values.adapter !== undefined) throw new Error('--adapter requires live mode')
  const suite = JSON.parse(await readFile(values.fixture ?? defaultFixture, 'utf8'))
  const expectedTaskManifestSha256 = values['expected-sha256']
  if (values.mode === 'replay') {
    await writeEvalReport(evaluateMemoryAblationSuite(suite, expectedTaskManifestSha256), values)
    return
  }
  // Importing an adapter executes module-level code. Verify the freeze before import.
  verifyFrozenAblationSuite(suite, expectedTaskManifestSha256)
  if (!values.adapter) throw new Error('Live ablation requires --adapter <module>')
  const module = await import(pathToFileURL(resolve(values.adapter)).href)
  const adapter = module.runTrial ?? module.default
  if (typeof adapter !== 'function') throw new Error('Adapter must export runTrial(trial) or a default function')
  await writeEvalReport(await runMemoryAblationLive({ suite, expectedTaskManifestSha256, adapter }), values)
}

if (import.meta.main) main().catch(error => { console.error(error.message); process.exitCode = 1 })
