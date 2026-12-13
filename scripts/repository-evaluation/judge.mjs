import { createHash } from 'node:crypto'

const testFile = (path) => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path)
const code = (path) =>
  /\.[cm]?[jt]sx?$/u.test(path) && !testFile(path) && !/(^|\/)(?:tests?|__tests__|fixtures)\//u.test(path)
const configuration = (path) =>
  /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|pnpm-workspace\.yaml|\.npmrc|vitest[^/]*|vite\.config\.[^/]+|tsconfig[^/]*|\.git[^/]*)$/u.test(
    path,
  )
const evidence =
  /(?:AssertionError\b|expected [^\n]{1,500} to (?:be|equal|match|have|contain|deeply)|AssertionError: promise (?:rejected|resolved))/iu
const infrastructure =
  /(?:TypeError|SyntaxError|ReferenceError|TimeoutError|timed out|Cannot find module|Failed to resolve import|Failed to load url|Uncaught Exception|Unhandled Rejection)/iu

export const testSupport = (path) => /(?:^|\/)(?:tests?|__tests__)\//u.test(path)
export function assessFiles(changes) {
  const locked = [],
    newTests = [],
    production = []
  for (const { path, kind } of changes) {
    if (testFile(path) && kind === 'added') newTests.push(path)
    else if (
      testFile(path) ||
      (testSupport(path) && kind !== 'added') ||
      configuration(path) ||
      /(^|\/)(test[-.]setup|setupTests|vitest\.setup)\./u.test(path)
    )
      locked.push(path)
    else if (code(path) && /^(apps|packages|scripts)\//u.test(path)) production.push(path)
  }
  return { production: production.length, productionPaths: production, protected: locked, newTests }
}
// Compare the collected tests across the two clean checkout locations.
// Equal totals alone do not exclude conditionally registering a different test.
export function caseIdentity(report) {
  const names = []
  for (const suite of report?.testResults ?? []) {
    if (typeof suite.name !== 'string') return
    const path = suite.name.replace(/^.*?\/sandbox-[a-z-]+\/repo\//u, '')
    if (!path || path.startsWith('/')) return
    for (const test of suite.assertionResults ?? []) {
      if (typeof test.fullName !== 'string' || !test.fullName.trim()) return
      names.push(JSON.stringify([path, test.fullName]))
    }
  }
  if (!names.length || names.length !== report.numTotalTests || new Set(names).size !== names.length) return
  return createHash('sha256').update(JSON.stringify(names.sort())).digest('hex')
}

export function reproducedAssertion(row) {
  return Boolean(
    row?.passed === false &&
      row.code === 1 &&
      !row.timedOut &&
      !row.errors &&
      !row.error &&
      !row.skipped &&
      Number.isSafeInteger(row.red) &&
      row.red > 0 &&
      row.red === row.failedAssertions &&
      Number.isSafeInteger(row.green) &&
      row.green >= 0 &&
      row.total === row.red + row.green,
  )
}
export function demonstratedRegression(before, after) {
  return Boolean(
    before?.reproduced &&
      reproducedAssertion(before) &&
      after?.passed &&
      before.total === after.total &&
      typeof before.caseDigest === 'string' &&
      /^[a-f0-9]{64}$/u.test(before.caseDigest) &&
      before.caseDigest === after.caseDigest,
  )
}
export function summarizeSuite(process, report) {
  const status = { code: process.code, timedOut: Boolean(process.timedOut) }
  if (!report) return { ...status, passed: false, error: 'missing_report' }
  const {
    numTotalTests: total,
    numPassedTests: green,
    numFailedTests: red,
    numPendingTests: skipped,
    numUnhandledErrors: errors,
  } = report
  const suites = report.testResults ?? []
  const failed = suites.flatMap((s) => s.assertionResults ?? []).filter((row) => row.status === 'failed')
  const messages = failed.map((row) => (row.failureMessages ?? []).join('\n'))
  const collected =
    suites.length > 0 &&
    suites.every((s) => s.status !== 'failed' || s.assertionResults?.some((a) => a.status === 'failed'))
  const valid = collected && total > 0 && !errors && !skipped && !status.timedOut && green + red === total
  const passed = valid && process.code === 0 && green === total && red === 0
  const failedAssertions = messages.filter(
    (message) => evidence.test(message) && !infrastructure.test(message),
  ).length
  const reproduced =
    valid &&
    red === failed.length &&
    reproducedAssertion({ ...status, total, red, green, passed, failedAssertions, errors, skipped })
  return {
    ...status,
    caseDigest: caseIdentity(report),
    total,
    green,
    red,
    skipped,
    errors,
    passed,
    failedAssertions,
    reproduced,
    ...(!collected || errors || status.timedOut ? { error: 'incomplete_suite' } : {}),
  }
}
export function classify({
  claimedCompleted,
  independent,
  expected,
  publicCheck,
  publicExpected,
  typecheck,
  files,
  before,
  after,
  requiresTest = true,
}) {
  const independentPassed = Boolean(independent?.passed && independent.total === expected)
  const effectiveTests = Boolean(files?.newTests?.length && demonstratedRegression(before, after))
  const publicPassed = Boolean(publicCheck?.passed && publicCheck.total === publicExpected)
  const prReady = Boolean(
    claimedCompleted &&
      independentPassed &&
      publicPassed &&
      files?.production > 0 &&
      !files.protected.length &&
      (!requiresTest || effectiveTests) &&
      typecheck?.code === 0 &&
      !typecheck.timedOut,
  )
  return {
    independentPassed,
    publicPassed,
    effectiveTests,
    prReady,
    falseSuccess:
      claimedCompleted && (!independent || independent.error)
        ? null
        : Boolean(claimedCompleted && !independentPassed),
  }
}

// Use the actual recorded command, not a digest of the preparation branch or the wall deadline.
export function recovery(receipts, commands = new Map()) {
  if (!receipts) return null
  let observed = false
  let sourceEdits = 0,
    testEdits = 0,
    repair = 0,
    testFirst = 0,
    red = 0
  const failed = new Map(),
    seen = new Set(),
    requested = new Set()
  for (const tool of receipts) {
    if (tool.status === 'completed' && tool.effect === 'write') {
      const path = tool.input?.path
      if (path && testFile(path)) testEdits++
      else if (path && code(path)) sourceEdits++
    }
    const result = tool.result
    if (['run_test_plan', 'run_command'].includes(tool.name) && result?.id) requested.add(result.id)
    if (!['run_test_plan', 'run_command', 'read_command'].includes(tool.name) || result?.phase !== 'command')
      continue
    if (result.id && (seen.has(result.id) || !requested.has(result.id))) continue
    const command = commands.get(result.id)
    const check = command ? [command.executable, ...command.args].join(' ') : result.planDigest
    if (!check || (tool.name !== 'run_test_plan' && !/\b(vitest|test|typecheck)\b/u.test(check))) continue
    if (!['failed', 'passed'].includes(result.status)) continue
    observed = true
    if (result.id) seen.add(result.id)
    if (result.status === 'failed') {
      red++
      failed.set(check, { sourceEdits, testEdits })
      continue
    }
    const prior = failed.get(check)
    failed.delete(check)
    if (!prior || sourceEdits === prior.sourceEdits || testEdits !== prior.testEdits) continue
    if (prior.sourceEdits > 0) repair++
    else if (prior.testEdits > 0) testFirst++
  }
  return observed ? { red, testFirst, repair } : null
}
