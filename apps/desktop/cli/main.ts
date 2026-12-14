import { serializeResult, commandError } from './output'
import { runCli } from './commands'

process.umask(0o077)
const credentials: NodeJS.ProcessEnv = {}
for (const name of ['DEVFLOW_HOME', 'DEVFLOW_LOCAL_TOKEN', 'DEVFLOW_DEEPSEEK_API_KEY']) {
  if (process.env[name]) credentials[name] = process.env[name]
  delete process.env[name]
}
// Do not propagate provider credentials or inherited Git targeting into Git workers.
for (const name of Object.keys(process.env))
  if (/^GIT_|(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN)$/u.test(name)) delete process.env[name]
Object.assign(process.env, {
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_CONFIG_KEY_1: 'core.fsmonitor',
  GIT_CONFIG_VALUE_1: 'false',
})
const controller = new AbortController()
const stop = () => controller.abort()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
try {
  const args = process.argv.slice(2)
  if (args[0] === '--json') args.shift()
  const result = await runCli(args, credentials, controller.signal)
  const line = serializeResult(result, credentials)
  process.stdout.write(line + '\n')
  if (controller.signal.aborted) process.exitCode = 130
  else if (
    result &&
    typeof result === 'object' &&
    'status' in result &&
    ['failed', 'delivery_conflict', 'reconciling'].includes(String(result.status))
  )
    process.exitCode = 2
} catch (error) {
  const reason = commandError(error, controller.signal.aborted)
  process.stderr.write(serializeResult({ error: reason }, credentials) + '\n')
  process.exitCode = controller.signal.aborted ? 130 : 1
}
