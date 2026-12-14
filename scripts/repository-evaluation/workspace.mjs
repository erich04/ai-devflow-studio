import { cp, copyFile, mkdir, readdir, realpath, unlink, lstat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, relative, isAbsolute, dirname, sep } from 'node:path'
import { fileSha, sha } from './study.mjs'
import { assessFiles, testSupport } from './judge.mjs'

const ignored = new Set([
  'node_modules',
  '.git',
  '.next',
  'out',
  'dist',
  'coverage',
  '.cache',
  '.df-offline-store',
  'playwright-report',
  'test-results',
])
export async function contained(root, candidate) {
  if (!isAbsolute(candidate)) throw Error('Expected absolute path')
  const actual = await realpath(candidate)
  if (actual !== candidate || !actual.startsWith((await realpath(root)) + sep))
    throw Error('Path outside trusted root')
  return actual
}
export async function safeJson(root, file) {
  const path = await contained(root, file)
  const stat = await lstat(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 * 1024) throw Error('Invalid result file')
  return path
}

async function index(root, modes = false) {
  const files = new Map()
  async function visit(dir, depth) {
    if (depth > 50) throw Error('Invalid tree depth')
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (ignored.has(item.name)) continue
      const path = join(dir, item.name)
      if (item.isDirectory()) await visit(path, depth + 1)
      else {
        const info = await lstat(path)
        if (!info.isFile() || info.nlink > 1 || info.size > 128 * 1024 * 1024)
          throw Error('Unsupported link or oversized file')
        files.set(relative(root, path), modes ? [info.mode & 0o777, fileSha(path)] : fileSha(path))
        if (files.size > 20000) throw Error('Tree limit exceeded')
      }
    }
  }
  await visit(root, 0)
  return files
}
export async function treeDigest(root) {
  const files = [...(await index(root, true))].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return sha(JSON.stringify(files))
}
export async function compareTrees(base, work) {
  const before = await index(base),
    after = await index(work)
  const changes = []
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (before.get(path) === after.get(path)) continue
    changes.push({
      path,
      kind: before.has(path) ? (after.has(path) ? 'modified' : 'deleted') : 'added',
      before: before.get(path) ?? null,
      after: after.get(path) ?? null,
    })
  }
  return changes
}

// Start from a clean, evaluator-owned Git export. Never overlay config or historical tests from an agent.
export async function materialize({ base, work, patch, destination, sources, tests }) {
  const files = assessFiles(patch)
  await cp(base, destination, {
    recursive: true,
    errorOnExist: true,
    force: false,
    mode: constants.COPYFILE_FICLONE,
  })
  for (const item of patch) {
    const support = item.kind === 'added' && testSupport(item.path)
    if (files.protected.includes(item.path) || !(support || files.newTests.includes(item.path) ? tests : sources))
      continue
    if (item.path.split('/').some((part) => !part || part === '..' || part === '.' || ignored.has(part)))
      throw Error('Unexpected file identity')
    const target = join(destination, item.path)
    if (item.kind === 'deleted') await unlink(target)
    else {
      const file = await contained(work, join(work, item.path))
      if (fileSha(file) !== item.after) throw Error('Patch changed during assessment')
      await mkdir(dirname(target), { recursive: true })
      await copyFile(file, target, constants.COPYFILE_FICLONE)
    }
  }
  return files
}

// An aborted executor can discard its worktree. A claimed delivery must still be inspected.
export async function deliveryPath(root, { workspace, claimedCompleted }) {
  if (!workspace && !claimedCompleted) return null
  if (!workspace || !workspace.startsWith((await realpath(root)) + sep) || join(workspace) !== workspace) {
    throw Error('Invalid delivery path')
  }
  try {
    return await contained(root, workspace)
  } catch (error) {
    if (error.code === 'ENOENT' && !claimedCompleted) return null
    throw error
  }
}
