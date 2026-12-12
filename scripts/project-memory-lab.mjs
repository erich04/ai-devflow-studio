// Disposable Hindsight on the local Docker engine. Preserve only the validation
// report, budget ledger and synthetic local store. No access to desktop banks.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

const key = process.env.DEEPSEEK_API_KEY
delete process.env.DEEPSEEK_API_KEY
const cap = Number(process.env.DEVFLOW_MEMORY_LIVE_MAX_USD)
const args = process.argv.slice(3)
const flags = new Set(args)
const coding = flags.has('--coding')
const reverse = flags.has('--reverse')
const settings = flags.has('--settings')
const holdout = flags.has('--holdout')
const revisions = flags.has('--revisions')
const continuity = flags.has('--continuity')
if (flags.size !== args.length || ((revisions || continuity) && (!coding || settings)) || (revisions && continuity) || (reverse && !coding) || (holdout && !settings) ||
    args.some(arg => !['--coding','--reverse','--settings','--holdout','--revisions','--continuity'].includes(arg)))
  throw new Error('Choose --deepseek [--settings [--holdout]] [--coding [--reverse]], or --deepseek --coding (--revisions|--continuity) [--reverse]')
if (coding && !/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/iu.test(process.env.DEVFLOW_ACCEPTANCE_IMAGE ?? ''))
  throw new Error('Set DEVFLOW_ACCEPTANCE_IMAGE to the pinned Node image')
if (process.argv[2] !== '--deepseek' || !key?.trim() ||
    !Number.isFinite(cap) || cap <= 0) {
  throw new Error('A live lab requires --deepseek, DEEPSEEK_API_KEY and an explicit DEVFLOW_MEMORY_LIVE_MAX_USD')
}
const root = fileURLToPath(new URL('..', import.meta.url))
const project = 'devflow-memory-lab-' + randomBytes(10).toString('hex')
const host = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(?:HOME|PATH|LANG|TMPDIR|DOCKER_(?:CONFIG|CONTEXT|HOST)|XDG_RUNTIME_DIR|SYSTEMROOT|TEMP|TMP)$/u.test(k)))
const endpoint = host.DOCKER_HOST || execFileSync('docker', ['context','inspect','--format','{{.Endpoints.docker.Host}}'],
  { env: host, encoding:'utf8' }).trim()
if (!/^(?:unix|npipe):\/\//u.test(endpoint)) throw new Error('The validation relay requires a local Docker engine')

const probe = createServer()
probe.listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = probe.address().port
probe.close()
await once(probe, 'close')
const relay = { DEVFLOW_MEMORY_RELAY_TOKEN: randomBytes(32).toString('hex'), DEVFLOW_MEMORY_RELAY_PORT: String(port) }
function compose(...args) {
  return execFileSync('docker', ['compose', '--env-file', process.platform === 'win32' ? 'NUL' : '/dev/null',
    '-p', project, '-f', 'deploy/hindsight/compose.yaml', ...args], {
    cwd: root, env: { ...host, ...relay, DEVFLOW_HINDSIGHT_API_PORT:'0', DEVFLOW_HINDSIGHT_UI_PORT:'0' },
    stdio: ['ignore','pipe','inherit'], encoding:'utf8', timeout: 240_000,
  }).trim()
}

let interrupted = false, child
const interrupt = () => { interrupted = true; child?.kill('SIGTERM') }
process.on('SIGINT', interrupt)
process.on('SIGTERM', interrupt)
try {
  compose('up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '180')
  const address = compose('port','hindsight','8888')
  if (!/^127\.0\.0\.1:[1-9]\d{0,4}$/u.test(address) || interrupted) throw new Error('Local validation unavailable')
  child = spawn(process.execPath, ['--import', 'tsx', coding || settings ? 'scripts/project-memory-coding-probe.mts' : 'scripts/project-memory-full-validation.mts'], {
    cwd: root, stdio: 'inherit',
    env: {
      ...host, ...relay, DEEPSEEK_API_KEY: key, HINDSIGHT_ENDPOINT: 'http://' + address,
      DEVFLOW_MEMORY_LIVE_AUTHORIZED: '1', DEVFLOW_MEMORY_LIVE_MAX_USD: String(cap),
      ...(continuity && { DEVFLOW_MEMORY_CONTINUITY_LAB:'1' }),
      ...(revisions && { DEVFLOW_MEMORY_REVISION_LAB:'1' }),
      ...(settings && { DEVFLOW_MEMORY_SETTINGS_LAB: holdout ? 'holdout' : 'pilot' }),
      ...(coding && { DEVFLOW_ACCEPTANCE_IMAGE: process.env.DEVFLOW_ACCEPTANCE_IMAGE, DEVFLOW_MEMORY_CODING_LAB: '1', DEVFLOW_MEMORY_CODING_REVERSE: reverse ? '1' : '0' }),
      DEVFLOW_MEMORY_FULL_LEDGER: 'out/project-memory-validation/ledger-isolated.json',
      DEVFLOW_MEMORY_FULL_LEDGER_CAP_USD: process.env.DEVFLOW_MEMORY_FULL_LEDGER_CAP_USD || String(cap),
    },
  })
  const [code] = await once(child, 'exit')
  process.exitCode = code ?? 1
} finally {
  compose('down', '--volumes', '--timeout', '20')
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', interrupt)
}
