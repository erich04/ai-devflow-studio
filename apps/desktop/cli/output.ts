import { redactSecrets } from '@ai-devflow/shared'

// Scrub leaf strings before quoting. A regex over the serialized object can
// swallow a closing quote and silently turn a valid response into broken JSON.
export function serializeResult(result: unknown, env: NodeJS.ProcessEnv) {
  const credentials = [env.DEVFLOW_LOCAL_TOKEN, env.DEVFLOW_DEEPSEEK_API_KEY].filter((v): v is string => !!v)
  return JSON.stringify(result, (key, value: unknown) => {
    if (
      /^(?:api[_-]?key|token|secret|password|private[_-]?key|cookie|authorization)$/iu.test(key) &&
      typeof value === 'string'
    )
      return '[redacted]'
    if (typeof value !== 'string') return value
    let text = value
    for (const credential of credentials)
      if (credential.length >= 8 || text === credential) text = text.replaceAll(credential, '[redacted]')
    return redactSecrets(text).value
  })
}

// Only known diagnostics are public. parseArgs can quote the value that
// caused a failure, and a Git or provider error can include the whole task.
const optionProblems = new Set([
  '--verify-regression needs explicit Node, Vitest, unittest or Minitest files',
  '--verify-regression requires --include-new-tests and the offline OS sandbox',
  'Choose --test or --language',
  'Choose an explicit test command',
  'Use --test for this runner',
  'Use --test for this suite',
  'Select only one profile',
  'Attach execution options to authorize',
  'Duplicate or empty option',
  'Expected http://127.0.0.1:PORT/v1',
  'Use a local image with a fixed SHA256 digest',
  'Registry and extra suites require the OS sandbox',
  '--no-install requires offline execution',
  'Interpreter checks require offline isolation',
  'Expected an explicit decision',
  'Only a paused root task at its execution limit can be extended',
  'Increase at least one execution limit without reducing the other',
  'Separate the run directory and repository',
  'Keep the CLI data outside the project',
  'No matching task',
  'Run identity changed',
  'Invalid catalogue command',
  'Unsettled usage',
  'Patch path already in use',
  'Unsupported patch input',
  'No verified delivery',
  'Delivery changed after verification',
  'Existing call ledger missing, damaged or inconsistent. Restore the original run before continuing.',
])

export function commandError(error: unknown, aborted: boolean) {
  if (aborted) return 'Interrupted. Check the saved task.'
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_')) return 'Invalid option or value. See --help.'
  const message = error instanceof Error ? error.message : ''
  if (message === 'Remote use requires explicit permission')
    return 'DeepSeek requires --allow-remote, --max-usd and a supported model. Omit --endpoint.'
  if (message === 'Invalid spend cap') return 'Choose --max-usd above 0 and at most 100, with up to six decimals.'
  if (
    optionProblems.has(message) ||
    /^(?:Stale (?:task version|change digest|recovery|digest)|Invalid (?:--[\w-]+|model|run ID|command)|Expected a clean Git repository root|Missing (?:skill|squad|agent) [a-z0-9-]+|Entry in use|Remote credential required|database is locked)$/u.test(
      message,
    )
  )
    return message
  return 'Command rejected. Check help, the run ID, parameters, permissions and local state.'
}
