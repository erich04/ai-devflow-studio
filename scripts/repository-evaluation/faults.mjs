// Standalone supplement. Never attach to a live paid round or to the 123 trials.
import { existsSync } from 'node:fs'
import { mkdir, writeFile, realpath, stat } from 'node:fs/promises'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual as same } from 'node:util'
import { fileSha, readJson, sha } from './study.mjs'
import { verifiedTrees } from './source-trees.mjs'
import { localSources, model } from './local-driver.mjs'
import { weights, settings, withLoopback } from './local-server.mjs'
import { faultCases, localFaultSources, checkFaultReport, faultReceipt, faultScores } from './fault-adapter.mjs'
import { exerciseDeep, exerciseFault, writeFaultOperator } from './fault-driver.mjs'
import { safeJson } from './workspace.mjs'

const save = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
const script = fileURLToPath(import.meta.url)
const stamp = () =>
  Object.fromEntries(
    [
      'faults',
      'fault-driver',
      'fault-adapter',
      'manual-evidence',
      'source-trees',
      'workspace',
      'study',
      'judge',
      'mac-host',
      'local-child',
      'local-driver',
      'local-launch',
      'fixture-ports',
      'local-server',
    ].map((name) => [name, fileSha(join(dirname(script), name + '.mjs'))]),
  )
async function planFor(config) {
  const { study, studyDigest, sources, repository, executable } = config
  const parent = join(study, 'study.json')
  if (fileSha(parent) !== studyDigest || process.env.DEVFLOW_NATIVE_EVALUATION_ROUND)
    throw Error('Expected an independent frozen local study')
  const p = readJson(parent)
  const { oldSha, newSha } = p
  if (
    process.platform !== 'darwin' ||
    p.platform !== process.platform ||
    p.node !== process.version ||
    p.provider !== 'loopback' ||
    p.model !== model ||
    !same(p.gguf, weights) ||
    !same(p.settings, settings) ||
    p.serverHash !== fileSha(executable) ||
    p.opencodeBinary !== '/opt/homebrew/bin/opencode' ||
    fileSha(p.opencodeBinary) !== p.opencodeHash ||
    fileSha(join(study, 'seed/bin/rg')) !== p.rgDigest ||
    !same(verifiedTrees({ repository, sources, oldSha, newSha }), p.trees)
  )
    throw Error('Unverified local inputs')
  const source = sources.current
  const outputs = { ...localSources(source), ...localFaultSources(source) }
  return {
    schemaVersion: 1,
    studyDigest,
    revision: newSha,
    model,
    cases: faultCases,
    runner: stamp(),
    opencodeBinary: p.opencodeBinary,
    files: Object.fromEntries(Object.entries(outputs).map(([name, body]) => [name, sha(body)])),
  }
}
export async function freezeFaults(config) {
  const { folder, sources } = config
  const plan = await planFor(config)
  await mkdir(folder, { mode: 0o700 })
  const { files } = await writeFaultOperator(sources.current, join(folder, 'operator'))
  if (!same(files, plan.files)) throw Error('Invalid materialized operator')
  await save(join(folder, 'protocol.json'), plan)
  return fileSha(join(folder, 'protocol.json'))
}

export async function runFaults(config, protocol) {
  const { folder, sources, study, studyDigest } = config
  const path = join(folder, 'protocol.json'),
    plan = await planFor(config)
  if (fileSha(path) !== protocol || !same(plan, readJson(path))) throw Error('Changed local fault protocol')
  const client = join(folder, 'operator/client.mts')
  const verifyOperator = () => {
    if (!same(stamp(), plan.runner)) throw Error('Changed driver')
    for (const [name, digest] of Object.entries(plan.files)) {
      const ext = ['deep', 'scenarios'].includes(name) ? '.mjs' : '.mts'
      if (fileSha(join(folder, 'operator', name + ext)) !== digest) throw Error('Changed fault operator')
    }
  }
  const rows = []
  for (const id of faultCases) {
    verifyOperator()
    const directory = join(folder, id)
    const start = join(directory, 'started.json'),
      result = join(directory, 'result.json')
    if (!existsSync(result)) {
      await mkdir(directory, { mode: 0o700 }) // Interrupted runs require explicit review, never retry them automatically.
      await withLoopback({ ...config, log: join(directory, 'server.log') }, async (target) => {
        await save(start, { id, protocol, at: new Date().toISOString() })
        const run = id.startsWith('deep-') ? exerciseDeep : exerciseFault
        const row = await run({
          id,
          directory,
          target,
          client,
          source: sources.current,
          files: plan.files,
          seed: join(study, 'seed'),
          revision: plan.revision,
          opencodeBinary: plan.opencodeBinary,
        })
        await save(result, faultReceipt(row, protocol))
      })
    }
    const opened = readJson(await safeJson(folder, start)),
      row = readJson(await safeJson(folder, result))
    const deep = id.startsWith('deep-')
    const evidence = deep ? join(directory, 'worker/run') : join(directory, 'operator')
    if (
      opened.protocol !== protocol ||
      opened.id !== id ||
      row.id !== id ||
      row.ledger !== fileSha(await safeJson(folder, join(evidence, deep ? 'ledger.json' : 'local-meter.json'))) ||
      row.record !== fileSha(await safeJson(folder, join(evidence, deep ? 'trial.json' : 'results.json')))
    )
      throw Error('Changed observation')
    const { receipt, ...raw } = row
    if (faultReceipt(raw, protocol).receipt !== receipt || row.calls < 1) throw Error('Missing observation')
    rows.push(row)
    console.log('observed', id, row.passed, row.stop, row.calls, row.unknown, row.durationMs)
  }
  const scores = faultScores(rows)
  const publication = {
    schemaVersion: 1,
    releaseReady: false,
    provider: 'loopback',
    model,
    studyDigest,
    revision: plan.revision,
    protocol,
    rows,
    scores,
  }
  checkFaultReport(publication, studyDigest, plan.revision)
  await save(join(folder, 'faults.json'), publication)
  return scores
}
if (process.argv[1] && resolve(process.argv[1]) === script) {
  const [action, root, studyDigest, digest, ...extra] = process.argv.slice(2)
  if (
    !/^\/private\/tmp\/[a-zA-Z0-9_-][a-zA-Z0-9._-]+$/u.test(root) ||
    (await realpath(root)) !== root ||
    !/^[0-9a-f]{64}$/u.test(studyDigest) ||
    extra.length ||
    !((action === 'freeze' && digest === undefined) || (action === 'run' && /^[0-9a-f]{64}$/u.test(digest)))
  )
    throw Error('Expected freeze|run ROOT STUDY_SHA [PROTOCOL_SHA]')
  const statRoot = await stat(root)
  if (!statRoot.isDirectory() || statRoot.uid !== process.getuid() || statRoot.mode & 0o077)
    throw Error('Use a private directory')
  const cfg = {
    folder: join(root, 'faults'),
    study: join(root, 'study'),
    studyDigest,
    repository: resolve(dirname(script), '../..'),
    sources: { old: join(root, 'old'), current: join(root, 'current') },
    modelFile: join(root, weights.name),
    executable: '/opt/homebrew/bin/llama-server',
  }
  console.log(action === 'freeze' ? await freezeFaults(cfg) : await runFaults(cfg, digest))
}
