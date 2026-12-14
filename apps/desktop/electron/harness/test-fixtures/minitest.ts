import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, readdir } from 'node:fs/promises'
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
// macOS can link individual Ruby libraries. Copy only the trusted system
// runtime as regular files. Exclude packaging helpers (hoe) and never
// relax the candidate scanner's refusal to follow repository symlinks.
export async function installMinitestFixture(cwd: string, lib = hasMinitest ? join(path, 'lib') : undefined) {
  if (!lib) throw new Error('No local Minitest')
  const target = join(cwd, 'vendor/minitest/lib')
  await mkdir(join(target, 'minitest'), { recursive: true })
  await copyFile(join(lib, 'minitest.rb'), join(target, 'minitest.rb'))
  for (const file of await readdir(join(lib, 'minitest'))) {
    if (/^[\w-]+\.rb$/u.test(file)) {
      await copyFile(join(lib, 'minitest', file), join(target, 'minitest', file))
    }
  }
}
