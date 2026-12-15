import { parseArgs } from 'node:util'
import { redactSecrets, type CodingHarnessCommand, type CodingHarnessSnapshot } from '@ai-devflow/shared'

const flags = new Set([
  'execute',
  'no-install',
  'include-new-tests',
  'verify-regression',
  'registry',
  'allow-remote',
])
export type Options = Record<string, string | boolean | undefined>
export function parse(argv: string[], allowed: string[]): Options {
  const { values, tokens } = parseArgs({
    args: argv,
    options: Object.fromEntries(allowed.map((name) => [name, { type: flags.has(name) ? 'boolean' : 'string' }])),
    tokens: true,
  })
  if (tokens.length !== Object.keys(values).length) throw new Error('Duplicate or empty option')
  if (values['verify-regression'] && (!values['include-new-tests'] || values.registry || values.image))
    throw new Error('--verify-regression requires --include-new-tests and the offline OS sandbox')
  return values as Options
}
export function text(options: Options, key: string, max = 8000) {
  const value = options[key]
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    value.includes('\0') ||
    redactSecrets(value).redacted
  )
    throw new Error('Invalid --' + key)
  return value.trim()
}
export function integer(options: Options, key: string, max: number) {
  const value = text(options, key)
  if (!/^[1-9][0-9]*$/u.test(value) || Number(value) > max) throw new Error('Invalid --' + key)
  return Number(value)
}

export function modelOptions(options: Options) {
  const maxCalls = options['max-calls'] === undefined ? 40 : integer(options, 'max-calls', 256)
  const model = text(options, 'model', 128)
  if (!/^[a-zA-Z0-9_.:/-]+$/u.test(model)) throw new Error('Invalid model')
  if (options.provider === 'deepseek') {
    if (
      !options['allow-remote'] ||
      options.endpoint !== undefined ||
      !['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'].includes(model)
    )
      throw new Error('Remote use requires explicit permission')
    const amount = text(options, 'max-usd')
    if (!/^\d+(?:\.\d{1,6})?$/u.test(amount) || !(Number(amount) > 0 && Number(amount) <= 100))
      throw new Error('Invalid spend cap')
    return {
      provider: 'deepseek' as const,
      model,
      endpoint: 'https://api.deepseek.com',
      maxCalls,
      maxUsd: Number(amount),
    }
  }
  const endpoint = text(options, 'endpoint', 200)
  if (
    (options.provider !== undefined && options.provider !== 'local') ||
    options['allow-remote'] ||
    options['max-usd'] !== undefined ||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/u.test(endpoint) ||
    new URL(endpoint).href !== endpoint
  )
    throw new Error('Expected http://127.0.0.1:PORT/v1')
  return { provider: 'local' as const, model, endpoint, maxCalls, maxUsd: 0 }
}

export function pinnedImage(options: Options) {
  if (options.image === undefined) return undefined
  const image = text(options, 'image', 512)
  if (
    !/^(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)?@sha256:[0-9a-f]{64}$/u.test(
      image,
    )
  )
    throw new Error('Use a local image with a fixed SHA256 digest')
  if (options.registry || options['include-new-tests'])
    throw new Error('Registry and extra suites require the OS sandbox')
  return image
}

export const creation = [
  'image',
  'repo',
  'task',
  'test',
  'agent',
  'squad',
  'model',
  'endpoint',
  'provider',
  'max-calls',
  'max-usd',
  'allow-remote',
  'execute',
  'include-new-tests',
  'verify-regression',
  'registry',
  'language',
  'no-install',
]
const authorization = ['include-new-tests', 'verify-regression', 'registry']
const commands: Record<string, string[]> = {
  status: ['offset', 'diff', 'revision', 'position'],
  authorize: authorization,
  pause: [],
  resume: [],
  recover: [],
  cancel: [],
  renew: [],
  extend: ['max-steps', 'max-active-ms'],
  'retry-unknown': [],
  patch: ['revision'],
  approve: ['revision', 'review-override', 'comparison-override'],
  reject: ['revision'],
  review: ['revision'],
  compare: ['revision'],
  reply: ['text', 'question'],
  steer: ['text'],
  permission: ['permission', 'decision'],
}
export function controls(name: string, argv: string[]) {
  if (!Object.hasOwn(commands, name)) throw new Error('Invalid command')
  const options = parse(argv, [
    'run',
    ...commands[name]!,
    ...(name === 'status' ? [] : ['version']),
    ...(['authorize', 'recover', 'review', 'compare', 'approve', 'reject', 'patch', 'extend', 'renew'].includes(
      name,
    )
      ? []
      : ['child']),
  ])
  if (name !== 'status') integer(options, 'version', Number.MAX_SAFE_INTEGER)
  return options
}

export function mutation(name: string, options: Options, current: CodingHarnessSnapshot): CodingHarnessCommand {
  const expectedVersion = integer(options, 'version', Number.MAX_SAFE_INTEGER)
  if (expectedVersion !== current.version) throw new Error('Stale task version')
  const base = {
    protocolVersion: 2 as const,
    codingRunId: current.codingRunId,
    expectedVersion,
    commandId: 'headless-' + crypto.randomUUID(),
  }
  const objectiveVersion = current.objectiveVersion
  switch (name) {
    case 'authorize':
      if (options['verify-regression'] && !current.execution?.canVerifyRegression)
        throw new Error('--verify-regression needs explicit Node, Vitest, unittest or Minitest files')
      if (pinnedImage(options)) return { ...base, type: 'authorize', profile: 'container', permissionMode: 'ask' }
      return {
        ...base,
        type: 'authorize',
        profile: 'os_sandbox',
        network: options.registry ? 'npm_registry' : 'none',
        permissionMode: 'ask',
        ...(options['include-new-tests'] && { includeNewTests: true as const }),
        ...(options['verify-regression'] && { verifyRegression: true as const }),
      }
    case 'cancel':
    case 'resume':
    case 'pause':
      return { ...base, type: name }
    case 'extend': {
      const limits = current.limits
      if (!limits || current.parent || current.status !== 'paused' || current.pauseReason !== 'task_limit')
        throw new Error('Only a paused root task at its execution limit can be extended')
      const maxSteps = options['max-steps'] === undefined ? limits.maxSteps : integer(options, 'max-steps', 10000)
      const maxActiveMilliseconds =
        options['max-active-ms'] === undefined
          ? limits.maxActiveMilliseconds
          : integer(options, 'max-active-ms', 24 * 60 * 60_000)
      if (
        maxSteps < limits.maxSteps ||
        maxActiveMilliseconds < limits.maxActiveMilliseconds ||
        (maxSteps === limits.maxSteps && maxActiveMilliseconds === limits.maxActiveMilliseconds)
      )
        throw new Error('Increase at least one execution limit without reducing the other')
      return { ...base, type: 'extend_limits', maxSteps, maxActiveMilliseconds }
    }
    case 'renew':
      return { ...base, type: 'renew_authorization' }
    case 'retry-unknown':
      return { ...base, type: 'retry_unknown' }
    case 'steer':
      return { ...base, type: 'steer', text: text(options, 'text') }
    case 'reply':
      return {
        ...base,
        type: 'reply',
        text: text(options, 'text'),
        objectiveVersion,
        questionId: text(options, 'question'),
      }
    case 'permission': {
      const decision = options.decision
      if (decision !== 'approved' && decision !== 'rejected') throw new Error('Expected an explicit decision')
      return { ...base, type: 'permission', decision, scope: 'once', permissionId: text(options, 'permission') }
    }
    case 'approve':
    case 'review':
    case 'compare':
    case 'reject': {
      const revisionDigest = text(options, 'revision')
      if (!current.revision || revisionDigest !== current.revision.digest) throw new Error('Stale change digest')
      const scope = { ...base, objectiveVersion, revisionDigest }
      if (name === 'approve')
        return {
          ...scope,
          type: 'approve',
          confirmedCriteria: [],
          ...(options['review-override'] !== undefined && {
            reviewOverride: text(options, 'review-override', 2000),
          }),
          ...(options['comparison-override'] !== undefined && {
            comparisonOverride: text(options, 'comparison-override', 2000),
          }),
        }
      if (name === 'reject') return { ...scope, type: 'reject' }
      if (name === 'review') return { ...scope, type: 'request_review' }
      return { ...scope, type: 'compare_tests' }
    }
  }
  throw new Error('Unknown action')
}
