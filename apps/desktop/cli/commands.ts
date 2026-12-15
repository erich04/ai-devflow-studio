import { privateLanguageFor } from '../electron/harness/extra-tests'
import { comparisonRunner } from '../electron/harness/regression-scope'
import { suiteCommand } from './suites'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises'
import { openLibrary, privateDirectory, readExplicitFile, readSkill } from './library'
import { controls, creation, modelOptions, parse, pinnedImage, text, type Options } from './options'
import { execute, inspectRun, exportRunPatch, type Service } from './execution'

const runId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const exec = promisify(execFile)
async function catalog(home: string, kind: 'skill' | 'agent' | 'squad', args: string[]) {
  const [name, ...rest] = args
  const options = parse(
    rest,
    name === 'put' ? ['file', 'expect'] : name === 'remove' ? ['name', 'expect'] : name === 'show' ? ['name'] : [],
  )
  const db = openLibrary(home)
  try {
    if (name === 'list') return db.list(kind)
    if (name === 'remove') return db.remove(kind, text(options, 'name'), text(options, 'expect'))
    if (name === 'show') return db.get(kind, text(options, 'name'))
    if (name !== 'put') throw new Error('Invalid catalogue command')
    const file = text(options, 'file')
    const body = kind === 'skill' ? await readSkill(file) : JSON.parse(await readExplicitFile(file))
    return db.put(kind, body, options.expect === undefined ? undefined : text(options, 'expect'))
  } finally {
    db.close()
  }
}
function selection(options: Options, home: string) {
  if (options.agent === undefined && options.squad === undefined) return {}
  const db = openLibrary(home)
  try {
    return {
      assignment: db.resolve(
        options.agent !== undefined ? { agent: text(options, 'agent') } : { squad: text(options, 'squad') },
      ),
    }
  } finally {
    db.close()
  }
}
function nested(a: string, b: string) {
  return b === sep || a === b || a.startsWith(b + sep)
}
// Resolve every existing ancestor before creating even one data directory.
async function futurePath(path: string) {
  let current = path
  const missing: string[] = []
  for (;;) {
    try {
      return join(await realpath(current), ...missing)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(current) === current) throw error
      missing.unshift(basename(current))
      current = dirname(current)
    }
  }
}
async function rootOf(repo: string, home: string) {
  const directory = await realpath(resolve(repo))
  if (directory === sep || nested(directory, home) || nested(home, directory))
    throw new Error('Keep the CLI data outside the project')
  const git = async (...args: string[]) =>
    (await exec('git', ['-c', 'core.fsmonitor=false', '-C', directory, ...args], { timeout: 15000 })).stdout.trim()
  if (
    (await realpath(await git('rev-parse', '--show-toplevel'))) !== directory ||
    (await git('status', '--porcelain=v1', '--untracked-files=normal'))
  )
    throw new Error('Expected a clean Git repository root')
  return directory
}

export async function runCli(argv: string[], env: NodeJS.ProcessEnv, signal = new AbortController().signal) {
  const [command, ...rest] = argv
  if (!command || command === 'help' || command === '--help') return { help }
  const base = resolve(env.DEVFLOW_HOME ?? join(homedir(), '.devflow-cli'))
  if (command === 'skill' || command === 'agent' || command === 'squad') return catalog(base, command, rest)
  const options =
    command === 'run' ? parse(rest, creation) : command === 'list' ? parse(rest, []) : controls(command, rest)
  if (command === 'run') {
    const model = modelOptions(options)
    const image = pinnedImage(options)
    if (options.agent !== undefined && options.squad !== undefined) throw new Error('Select only one profile')
    if (!options.execute && (options.registry || options['include-new-tests']))
      throw new Error('Attach execution options to authorize')
    if (model.provider === 'deepseek' && !env.DEVFLOW_DEEPSEEK_API_KEY)
      throw new Error('Remote credential required')
    if ((options.language === undefined) === (options.test === undefined))
      throw new Error('Choose --test or --language')
    const task = text(options, 'task')
    const repo = text(options, 'repo')
    const prospective = await realpath(resolve(repo))
    const destination = await futurePath(base)
    if (nested(destination, prospective) || nested(prospective, destination))
      throw new Error('Separate the run directory and repository')
    privateDirectory(base)
    const home = await realpath(base)
    const repository = await rootOf(repo, home)
    const language = options.language === undefined ? undefined : text(options, 'language')
    const test =
      language === undefined
        ? text(options, 'test', 2048)
        : suiteCommand(
            language,
            (
              await exec('git', ['-C', repository, 'ls-files', '--cached', '-z'], {
                maxBuffer: 8 * 1024 * 1024,
                timeout: 15000,
              })
            ).stdout.split('\0'),
          )
    if (options['verify-regression'] && !comparisonRunner(test))
      throw new Error('--verify-regression needs explicit Node, Vitest, unittest or Minitest files')
    if (options['no-install'] && options.registry) throw new Error('--no-install requires offline execution')
    const id = randomUUID()
    const privateLanguage = privateLanguageFor(test)
    const service: Service = {
      ...model,
      ...(options['no-install'] && { noInstall: true as const }),
      ...(privateLanguage && { privateLanguage }),
      ...(image && { image }),
      id,
      projectId: 'project-' + id,
      ...selection(options, home),
    }
    privateDirectory(join(home, 'runs'))
    const folder = join(home, 'runs', id)
    await mkdir(folder, { mode: 0o700 })
    return execute(folder, id, command, options, env, signal, { service, task, test, repository })
  }
  if (command === 'list') {
    privateDirectory(base)
    privateDirectory(join(base, 'runs'))
    return (await readdir(join(base, 'runs'), { withFileTypes: true }))
      .filter((d) => d.isDirectory() && runId.test(d.name))
      .map((d) => d.name)
  }
  const id = text(options, 'run')
  if (!runId.test(id)) throw new Error('Invalid run ID')
  privateDirectory(base)
  const parent = join(await realpath(base), 'runs')
  privateDirectory(parent)
  const folder = join(parent, id)
  if (!(await lstat(folder)).isDirectory()) throw new Error('Invalid run directory')
  if (command === 'status') return inspectRun(folder, id, options)
  if (command === 'patch') return exportRunPatch(folder, id, options)
  return execute(folder, id, command, options, env, signal)
}

const help = [
  'devflow run --repo DIR --task TEXT (--test COMMAND | --language node|python|ruby|minitest) --model ID --endpoint http://127.0.0.1:PORT/v1 [--agent NAME | --squad NAME] [--max-calls N] [--image NAME@sha256:DIGEST] [--no-install] [--execute [--include-new-tests [--verify-regression]] [--registry]]',
  'Offline --verify-regression checks the saved controls and added Node, Vitest, unittest or Minitest tests on four clean snapshots before review. Requires an assertion failure on the original.',
  'Local uses DEVFLOW_LOCAL_TOKEN when configured. Keep DEVFLOW_HOME outside the trusted Git root (default ~/.devflow-cli). Calls default to 40, maximum 256.',
  'Remote sends task and repository context. Replace --endpoint with --provider deepseek --allow-remote --max-usd LIMIT. Requires DEVFLOW_DEEPSEEK_API_KEY and a supported model.',
  'devflow [--json] COMMAND prints one JSON value. Check status and delivery. Exit 0 includes waiting_permission and review. Exit 1 indicates a rejected command, 2 covers failed, delivery_conflict or reconciling, and 130 signals interruption.',
  'devflow list | status --run ID [--child ID] [--offset N] [--diff FILE --revision SHA256 [--position N]]',
  'devflow authorize --run ID --version N [--include-new-tests [--verify-regression]] [--registry]',
  'devflow patch --run ID --version N --revision SHA256  Export the verified text changes after approval. No publication.',
  'devflow reject|review|compare --run ID --version N --revision SHA256',
  'devflow approve --run ID --version N --revision SHA256 [--review-override REASON] [--comparison-override REASON]',
  'devflow permission --run ID --version N --permission ID --decision approved|rejected [--child ID]',
  'devflow reply --run ID --version N --question ID --text TEXT [--child ID]',
  'devflow steer --run ID --version N --text TEXT',
  'devflow resume|cancel|pause|recover|retry-unknown|renew --run ID --version N',
  'devflow extend --run ID --version N [--max-steps N] [--max-active-ms N]',
  'Use higher absolute execution limits. Model calls and money stay capped. Resume separately.',
  'devflow skill|agent|squad put --file PATH [--expect SHA256] | list | show --name NAME | remove --name NAME --expect SHA256',
  'Select trusted local repositories only. Uses a managed worktree with the OS sandbox or a pinned container. Review the revision before approving. No automatic publication.',
]
