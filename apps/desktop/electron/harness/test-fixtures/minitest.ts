import { spawnSync } from 'node:child_process'
import { cp } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'

// Only fixtures use an existing system install. No gem access from a project command.
const resolved =
  process.platform === 'win32'
    ? undefined
    : spawnSync('ruby', ['-rminitest', '-e', 'puts Gem.loaded_specs.fetch("minitest").full_gem_path'], {
        encoding: 'utf8',
        timeout: 5000,
      })
const path = resolved?.status === 0 ? resolved.stdout.trim() : ''
export const hasMinitest = isAbsolute(path)
export function installMinitestFixture(cwd: string) {
  if (!hasMinitest) throw new Error('No local Minitest')
  return cp(join(path, 'lib'), join(cwd, 'vendor/minitest/lib'), { recursive: true })
}
