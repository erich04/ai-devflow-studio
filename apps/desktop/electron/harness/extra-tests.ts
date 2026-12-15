import type { NativeCodingSession } from '../native-coding-session'
import { checks, completed, observedSelection, row } from './public-checks'
import { codingDigest, type CodingFileEntry, type CodingFileOperation } from '../coding-candidate-workspace'
import type { CodingCommandPlan, CodingCommandRunner } from '../coding-command-runner'
import { isCodingTestInput } from '../coding-test-inputs'
import { privateCodingInput } from './input-policy'
import { pythonSuite, rubySuite } from './languages'

// Ruby normally runs just one script and passes the rest as arguments. Use
// the same host-owned loader for the base run and for explicit new files.
const rubyLoader = "ARGV.shift(ARGV.length).map { |file| File.expand_path(file) }.each { |file| load file }' --"
export const rubyRunner = "ruby --disable-gems -Ilib -e '" + rubyLoader
// minitest/autorun would load RubyGems, including directories outside
// the project's grants. Use the checked-in library and start it explicitly.
export const minitestRunner =
  "MT_NO_PLUGINS=1 ruby --disable-gems -Ivendor/minitest/lib -Ilib -rminitest -rminitest/spec -rminitest/mock -e 'Minitest.autorun; " +
  rubyLoader
const safePython = (path: string) =>
  /^(?:[a-zA-Z_]\w*\/)*[a-zA-Z_]\w*\.py$/u.test(path) && !path.split('/').includes('__pycache__')
const suite = /\.(?:test|spec)\.[cm]?[jt]sx?$/u
const pathPattern = /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u

function safePath(path: string) {
  return (
    path.length <= 240 &&
    pathPattern.test(path) &&
    !/[\r\n]/u.test(path) &&
    !privateCodingInput(path) &&
    !path.split('/').some((part) => ['node_modules', 'coverage', 'dist'].includes(part.toLowerCase()))
  )
}

function literalFiles(command: string, prefix: string | undefined, purpose: 'preflight' | 'append') {
  if (!prefix || !command.startsWith(prefix) || command.length > 4096) return
  // A baseline lookup can resolve a leading "./". Appending to an approved
  // command keeps the stricter, canonical spelling of the original grant.
  const paths = command.slice(prefix.length).split(' ')
  const files = purpose === 'preflight' ? paths.map((path) => path.replace(/^\.\//u, '')) : paths
  if (files.every(safePath)) return files
}

// Preflight runs only the private verifier on the original snapshot. It may
// follow a saved literal test path even if a name like test/basic.mjs would
// not qualify for appending new tests to that command.
export function nodeTestFiles(command: string) {
  const files = literalFiles(command, 'node --test ', 'preflight')
  if (files?.every((file) => /\.[cm]?[jt]s$/u.test(file) && !/\.d\.[cm]?ts$/u.test(file))) return files
}

// A saved Node entry may use "./" or a non-canonical test filename.
// This syntactic hint does not authorize discovery, appending or execution.
// Fixtures may intentionally fail to load. An explicit test entry still wins.
export function checkNodeLiterals(session: NativeCodingSession | undefined, path: string) {
  const entries = nodeTestFiles(session?.binding?.context.project.testCommand ?? '')
  if (!entries || !/\.[cm]?[jt]s$/u.test(path) || /\.d\.[cm]?ts$/u.test(path)) return false
  const fixture = /(?:^|\/)(?:fixtures|__fixtures__|__snapshots__|testdata)\/|(?:^|\/)fixtures?\.[^/]+$/iu
  return entries.includes(path) || !fixture.test(path)
}

// Only commands whose trailing arguments are literal test paths. A shell fragment, flags, glob,
// test-runner script, implicit discovery or another language needs its own explicit plan.
// CLI discovery, saved-command approval and independent checks share the
// same language mapping. Only complete literal commands select an interpreter.
const suiteRules = [
  {
    language: 'node',
    runner: 'node',
    prefixes: ['node --test '],
    pattern: suite,
    example: 'regression.test.mjs',
    privateLanguage: undefined,
  },
  {
    language: 'python',
    runner: 'unittest',
    prefixes: ['python3 -B -m unittest '],
    pattern: pythonSuite,
    example: 'test_regression.py',
    privateLanguage: 'python',
  },
  {
    language: 'ruby',
    runner: 'ruby',
    prefixes: [rubyRunner + ' '],
    pattern: rubySuite,
    example: 'regression_test.rb',
    privateLanguage: 'ruby',
  },
  {
    language: 'minitest',
    runner: 'minitest',
    prefixes: [minitestRunner + ' '],
    pattern: rubySuite,
    example: 'regression_test.rb',
    privateLanguage: 'ruby',
  },
  {
    language: undefined,
    runner: 'vitest',
    prefixes: ['corepack pnpm exec vitest run ', 'pnpm exec vitest run ', 'vitest run '],
    pattern: suite,
    example: 'regression.test.ts',
    privateLanguage: undefined,
  },
] as const
type Runner = (typeof suiteRules)[number]['runner']
export const suiteForLanguage = (language: string) => suiteRules.find((rule) => rule.language === language)
const ruleFor = (runner: Runner) => suiteRules.find((rule) => rule.runner === runner)!

export function testSelection(command: string) {
  for (const { runner, prefixes, pattern } of suiteRules) {
    const prefix = prefixes.find((candidate) => command.startsWith(candidate))
    if (!prefix) continue
    const files = literalFiles(command, prefix, 'append')
    if (!files?.every((file) => pattern.test(file) && (runner !== 'unittest' || safePython(file)))) return
    return { files, runner }
  }
}

export function privateLanguageFor(command: string) {
  const selected = testSelection(command)
  if (selected) return ruleFor(selected.runner).privateLanguage
}

const patternFor = (runner: Runner) => ruleFor(runner).pattern

const nodeTestAdvice =
  " For Node .mjs tests use import { test } from 'node:test' and import assert from 'node:assert/strict'." +
  " Use assert.equal or assert.deepEqual. There is no expect export from node:test." +
  " Include the file's real extension in relative imports."

export function testScope(command: string) {
  const runner = testSelection(command)?.runner
  const example = runner ? ruleFor(runner).example : 'regression.test.ts'
  return (
    'For this candidate only, run_test_plan appends up to eight eligible new test files to the saved command. Choose a literal relative test path such as ' +
    example +
    '. Respect the objective. Check actual coverage. The independent verification command remains unchanged.' +
    (runner === 'node' ? nodeTestAdvice : '')
  )
}

export function eligibleNewTest(command: string, path: string) {
  const selection = testSelection(command)
  if (!selection || !safePath(path)) return false
  return automaticTest(selection.runner, path) && appendable(selection.runner, path)
}

// Minitest can ship test_task.rb as build tooling under its load path.
// Never auto-load a runtime file as an application test by name alone.
export function isMinitestLibraryFile(runner: Runner, path: string) {
  return (runner === 'ruby' || runner === 'minitest') && /^vendor\/minitest\/lib\//iu.test(path)
}

function automaticTest(runner: Runner, path: string) {
  return patternFor(runner).test(path.trimEnd()) && !isMinitestLibraryFile(runner, path)
}

function appendable(runner: Runner, path: string) {
  if (runner === 'unittest') return safePython(path)
  return runner !== 'node' || /\.[cm]?[jt]s$/u.test(path)
}

export function implementationPath(path: string) {
  return (
    !isCodingTestInput(path) &&
    !/(?:^|\/)(?:test_.+|.+_test|[^/]*\.config)\.[^/]+$/iu.test(path) &&
    /\.(?:[cm]?[jt]sx?|py|rs|go|java|rb|kt|cs|swift|c|cpp|php|scala|vue|svelte|html?|css|scss|sass|less|styl)$/iu.test(
      path,
    )
  )
}

// This is only a file-level observation. Other fixture/configuration changes
// cannot stand in for an implementation fix, even when separately authorized.
function testDelta(baseline: readonly CodingFileEntry[], target: Map<string, CodingFileEntry>, paths: string[]) {
  const rest = new Map(target)
  for (const path of paths) rest.delete(path)
  let onlyNewTests = true,
    controlsPreserved = true,
    implementationChanged = false
  const changed = (path: string, content: boolean) => {
    onlyNewTests = false
    if (implementationPath(path)) {
      if (content) implementationChanged = true
    } else if (!/\.(?:md|rst|txt)$/iu.test(path) || isCodingTestInput(path)) controlsPreserved = false
  }
  for (const file of baseline) {
    const after = rest.get(file.path)
    if (after?.hash !== file.hash || after.mode !== file.mode) changed(file.path, after?.hash !== file.hash)
    rest.delete(file.path)
  }
  for (const path of rest.keys()) changed(path, true)
  return { onlyNewTests, implementationChanged, controlsPreserved }
}

export function extendedTestPlan(
  saved: CodingCommandPlan,
  baseline: readonly CodingFileEntry[],
  current: readonly CodingFileEntry[],
): CodingCommandPlan {
  if (
    saved.profile.kind !== 'os_sandbox' ||
    !['none', 'npm_registry'].includes(saved.profile.network) ||
    saved.executable !== '/bin/sh' ||
    saved.args.length !== 2 ||
    saved.args[0] !== '-c'
  )
    throw Error('新增测试只适用于受限系统沙箱')
  const command = saved.args[1]!
  const selection = testSelection(command)
  if (!selection) throw Error('保存的测试命令无法安全地追加文件')
  const original = new Set(baseline.map((file) => file.path))
  const seen = new Set(baseline.map((file) => file.path.toLowerCase()))
  const paths: string[] = []
  for (const { path, size } of current) {
    if (original.has(path) || !automaticTest(selection.runner, path)) continue
    if (
      !safePath(path) ||
      seen.has(path.toLowerCase()) ||
      !size ||
      size > 512 * 1024 ||
      paths.length === 8 ||
      !appendable(selection.runner, path)
    )
      throw Error('新增测试需使用无歧义的相对路径，每个文件最多 512 KiB，每次最多 8 个')
    seen.add(path.toLowerCase())
    if (!selection.files.includes(path)) paths.push(path)
  }
  if (!paths.length) return saved
  paths.sort()
  const target = new Map(current.map((f) => [f.path, f]))
  const selectionDigest = codingDigest(
    JSON.stringify(paths.map((path) => [path, target.get(path)!.hash, target.get(path)!.mode])),
  )
  return {
    ...saved,
    args: ['-c', command + ' ' + paths.join(' ')],
    candidateTests: paths,
    selectionDigest,
    ...testDelta(baseline, target, paths),
  }
}

// A selection is an invocation receipt, not a claim about individual assertions.
// A durable completion can arrive after an asynchronous launch or restart.
export async function unverifiedNewTests(
  session: NativeCodingSession,
  changes: readonly CodingFileOperation[],
  digest: string,
  runner: Pick<CodingCommandRunner, 'get'>,
) {
  const binding = session.binding
  if (!binding?.includeNewTests || session.parent || session.privateAcceptanceFor) return false
  const original = testSelection(binding.context.project.testCommand)
  if (!original) return true
  const added = changes
    .filter(
      (item) =>
        item.kind === 'create' &&
        automaticTest(original.runner, item.path) &&
        !original.files.includes(item.path),
    )
    .map((item) => item.path)
    .sort()
  if (!added.length) return false
  const receipts = completed(session)
  for (const run of checks(session, receipts).reverse()) {
    if (run.digest !== digest) continue
    const launch = row(receipts[run.index]?.result)
    if (!run.passed || !observedSelection(receipts, run)) return true
    const cmd = await runner.get(run.id)
    return !(
      cmd?.id === run.id &&
      cmd.plan.startRevision === digest &&
      cmd.planDigest === launch?.planDigest &&
      cmd.status === 'passed' &&
      cmd.exitCode === 0 &&
      cmd.plan.selectionDigest &&
      cmd.plan.selectionDigest === launch?.selectionDigest &&
      JSON.stringify(cmd.plan.candidateTests) === JSON.stringify(added)
    )
  }
  return true
}
