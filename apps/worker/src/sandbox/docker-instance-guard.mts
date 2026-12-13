/** Node-only child. It receives an instance ID and a dedicated root, no
 * authentication, database settings, prompts, model keys or worker tokens. */
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, realpathSync, rmSync, rmdirSync } from 'node:fs'
import { isAbsolute, join, parse } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const [, , base, id] = process.argv
if (
  !process.send ||
  !base ||
  !id ||
  !isAbsolute(base) ||
  base === parse(base).root ||
  realpathSync(base) !== base ||
  !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
)
  throw Error('Invalid Docker instance')
const root = join(base, 'worker-' + id)
mkdirSync(root, { mode: 0o700 })
const owner = lstatSync(root, { bigint: true })

function removeWorkspace(clean: boolean) {
  const current = lstatSync(root, { bigint: true })
  if (realpathSync(root) !== root || !current.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino)
    throw Error('Workspace identity changed')
  if (clean) rmdirSync(root)
  else rmSync(root, { force: true, recursive: true, maxRetries: 2 })
}

function docker(args: string[]) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 3000,
    env: { HOME: process.env.HOME, PATH: process.env.PATH },
  }).trim()
}
function removeContainers() {
  const ids = docker(['ps', '--all', '--quiet', '--no-trunc', '--filter', 'label=io.devflow.instance=' + id])
    .split('\n')
    .filter(Boolean)
  if (!ids.length) return true
  if (!ids.every((item) => /^[a-f0-9]{64}$/.test(item))) throw Error('Invalid instance inventory')
  docker(['rm', '--force', ...ids])
  return false
}

let clean = false
process.on('message', (value) => {
  if (value === 'released') clean = true
})
process.once('disconnect', async () => {
  try {
    if (!clean) {
      // Cover a run still being created as the worker disappears. If the
      // engine is unavailable, the in-container hard lifetime still applies.
      let empty = false
      for (const duration of [0, 250, 750, 2000]) {
        if (duration) await wait(duration)
        try {
          empty = removeContainers()
        } catch {
          empty = false
        }
      }
      if (!empty) process.exitCode = 1
    }
  } finally {
    try {
      removeWorkspace(clean)
    } catch {
      process.exitCode = 1
    }
  }
})
process.send('ready', () => {})
