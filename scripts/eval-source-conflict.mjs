import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { evaluateSourceConflictSuite, normalizeTargetPath, validateSourceConflictManifest } from '../packages/shared/src/eval/source-conflict-eval.ts'
import { validateReportOutput, writeEvalReport } from '../packages/shared/src/eval/eval-report.ts'

export { evaluateSourceConflictSuite, normalizeTargetPath }
export { verifySourceDocumentCase, summarizeSourceConflictResults } from '../packages/shared/src/eval/source-conflict-eval.ts'
export { formatSourceConflictMarkdown } from '../packages/shared/src/eval/eval-report.ts'

const defaultFixture = new URL('../docs/evaluation/fixtures/source-conflict-suite.json', import.meta.url)
const readJson = async file => JSON.parse(await readFile(file, 'utf8'))

async function loadWorkspaceSuite(workspace, manifest) {
  if (!workspace || !manifest) throw new Error('Live verification requires --workspace <dir> and --manifest <path>')
  const root = await realpath(workspace)
  if (!(await stat(root)).isDirectory()) throw new Error('Invalid --workspace directory')
  const suite = await readJson(manifest)
  validateSourceConflictManifest(suite, true)
  // Embedded replay contents never supply live evidence. Read each referenced file
  // once so different claims about one file see the same bytes.
  const files = new Map()
  for (const c of suite.cases) {
    const snapshot = Object.create(null)
    for (const anchor of c.candidate.anchors) {
      const key = normalizeTargetPath(anchor.targetPath)
      if (key === null) continue // The verifier records unsafe_path.
      if (!files.has(key)) {
        try {
          const path = await realpath(resolve(root, key))
          const rel = relative(root, path)
          if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error(`File outside workspace: ${key}`)
          if (!(await stat(path)).isFile()) throw new Error(`Expected a regular workspace file: ${key}`)
          // Preserve a UTF-8 BOM and refuse lossy decoding before hashing.
          files.set(key, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(path)))
        } catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
          files.set(key, null)
        }
      }
      if (files.get(key) !== null) snapshot[key] = files.get(key)
    }
    c.codeSnapshot = snapshot
  }
  return suite
}

async function main() {
  const { values } = parseArgs({ options: {
    mode: { type: 'string', default: 'replay' }, fixture: { type: 'string' }, workspace: { type: 'string' },
    manifest: { type: 'string' }, format: { type: 'string' }, 'output-json': { type: 'string' }, 'output-md': { type: 'string' },
  } })
  validateReportOutput(values)
  if (!['replay', 'live'].includes(values.mode)) throw new Error('Invalid --mode (expected replay or live)')
  if (values.mode === 'live' && values.fixture !== undefined) throw new Error('Live verification takes --manifest')
  if (values.mode === 'replay' && (values.workspace !== undefined || values.manifest !== undefined)) throw new Error('Workspace manifests require live mode')
  const suite = values.mode === 'live' ? await loadWorkspaceSuite(values.workspace, values.manifest)
    : await readJson(values.fixture ?? defaultFixture)
  await writeEvalReport(evaluateSourceConflictSuite(suite, values.mode), values)
}
if (import.meta.main) main().catch(error => { console.error(error.message); process.exitCode = 1 })
