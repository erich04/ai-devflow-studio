import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { acceptancePlanPath } from '@ai-devflow/shared'
import { snapshotCodingTree } from './coding-candidate-workspace'
import { excludedCodingInput, privateInputPaths } from './harness/input-policy'

const exec = promisify(execFile)
export const codingExcludedPaths = ['node_modules', '.cache', 'coverage', ...privateInputPaths]
export async function inspectCodingInput(directory: string, baseCommitSha: string) {
  if (!/^[a-f0-9]{40,64}$/u.test(baseCommitSha)) throw new Error('Invalid input commit')
  await exec('git', ['cat-file', '-e', `${baseCommitSha}^{commit}`], { cwd: directory })
  const manifest = await snapshotCodingTree(directory, codingExcludedPaths)
  const [changed, untracked, acceptance] = await Promise.all([
    exec('git', ['diff', '--name-only', '-z', baseCommitSha, '--'], { cwd: directory, maxBuffer: 16 * 1024 * 1024 }),
    exec('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: directory, maxBuffer: 16 * 1024 * 1024 }),
    // Tell the user about a required container before asking them to authorize.
    // The executor still loads and validates the actual committed contract.
    exec('git', ['ls-tree', '--name-only', '-z', baseCommitSha, '--', acceptancePlanPath], { cwd: directory }),
  ])
  const included = new Set(manifest.files.map(file => file.path))
  const tracked = new Set(changed.stdout.split('\0'))
  const dirtyPaths = [...new Set([...tracked, ...untracked.stdout.split('\0')])]
    .filter(file => file && !excludedCodingInput(file, codingExcludedPaths) && (included.has(file) || tracked.has(file)))
    .sort()
  return { digest: manifest.digest, fileCount: manifest.files.length, dirtyPaths, excludedPaths: codingExcludedPaths,
    ...(acceptance.stdout === acceptancePlanPath + '\0' ? { hasBaseAcceptance: true as const } : {}) }
}
