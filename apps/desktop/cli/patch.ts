import { execFileSync } from 'node:child_process'
import { constants } from 'node:fs'
import { link, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isUtf8 } from 'node:buffer'
import { redactSecrets } from '@ai-devflow/shared'
import {
  CodingCandidateWorkspace,
  codingRelativePath,
  codingDigest,
  codingManifestChanges,
  snapshotCodingTree,
  type CodingFileEntry,
} from '../electron/coding-candidate-workspace'
import { privateCodingInput } from '../electron/harness/input-policy'
import type { NativeCodingSession } from '../electron/native-coding-session'
import { privateDirectory } from './library'

// Construct two trees of changed files in a private, empty object database.
// No checkout, staging of project files, repository hooks or local diff drivers.
export async function checkedPatch(
  home: string,
  before: CodingFileEntry[],
  after: CodingFileEntry[],
  blob: (hash: string) => Promise<Buffer>,
) {
  const temp = await mkdtemp(join(home, '.pack-'))
  const git = (args: string[], input?: Buffer | string) =>
    execFileSync('git', args, {
      cwd: temp,
      input,
      timeout: 15000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        HOME: temp,
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    })
  const treeId = () => git(['write-tree']).toString().trim()
  const tree = async (files: CodingFileEntry[]) => {
    git(['read-tree', '--empty'])
    const index = []
    for (const entry of files) {
      const path = codingRelativePath(entry.path)
      if (privateCodingInput(path) || redactSecrets(path).redacted || ![0o644, 0o755].includes(entry.mode))
        throw Error('Unsupported patch input')
      const bytes = await blob(entry.hash)
      if (
        codingDigest(bytes) !== entry.hash ||
        bytes.length !== entry.size ||
        !isUtf8(bytes) ||
        bytes.includes(0) ||
        redactSecrets(bytes.toString()).redacted
      )
        throw Error('Unsupported patch input')
      const id = git(['hash-object', '-w', '--no-filters', '--stdin'], bytes).toString().trim()
      index.push('100' + entry.mode.toString(8) + ' ' + id + '\t' + path + '\0')
    }
    if (index.length) git(['update-index', '-z', '--index-info'], index.join(''))
    return treeId()
  }
  try {
    git(['init', '--bare', '--quiet', '--template=', '.'])
    const base = await tree(before)
    const target = await tree(after)
    const patch = git([
      'diff-tree',
      '-r',
      '-p',
      '--no-commit-id',
      '--binary',
      '--full-index',
      '--no-color',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      base,
      target,
    ])
    if (!patch.length) throw Error('No patch')
    git(['read-tree', base])
    git(['apply', '--cached', '--whitespace=nowarn', '-'], patch)
    if (treeId() !== target) throw Error('Patch mismatch')
    return patch
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

async function publish(home: string, revision: string, patch: Buffer) {
  const temp = await mkdtemp(join(home, '.prepare-'))
  const file = join(home, revision + '.patch')
  try {
    const source = join(temp, 'reviewed.patch')
    await writeFile(source, patch, { flag: 'wx', mode: 0o600 })
    try {
      await link(source, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const existing = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const info = await existing.stat()
        if (
          !info.isFile() ||
          info.uid !== process.getuid?.() ||
          info.nlink !== 1 ||
          info.mode & 0o077 ||
          info.size !== patch.length ||
          !(await existing.readFile()).equals(patch)
        )
          throw Error('Patch path already in use')
      } finally {
        await existing.close()
      }
    }
    return file
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

export async function exportDelivery(home: string, root: NativeCodingSession, version: number, revision: string) {
  if (root.version !== version) throw Error('Stale task version')
  const saved = root.revisions.at(-1)
  const last = root.deliveryEvidence.at(-1)
  const binding = root.binding
  const directory = binding?.context.workspace.worktreePath
  if (!saved || saved.digest !== revision || last?.revisionDigest !== revision) throw Error('Stale change digest')
  if (
    !binding ||
    root.parent ||
    root.privateAcceptanceFor ||
    root.status !== 'completed' ||
    !directory ||
    last.status !== 'technical_completed' ||
    !last.approvalId ||
    last.result?.publicVerification?.status !== 'passed' ||
    last.result.independentVerification?.status !== 'passed' ||
    last.testPlanDigest !== saved.testPlanDigest ||
    saved.sessionId !== root.id ||
    saved.codingRunId !== root.codingRunId ||
    saved.objectiveVersion !== root.objectiveVersion ||
    saved.base.digest !== binding.input?.digest ||
    [last.targetDigest, last.deliveryAfter, last.verificationBefore, last.verificationAfter].some(
      (d) => d !== saved.target.digest,
    )
  )
    throw Error('No verified delivery')
  const owned = async (path: string, parent: string) =>
    dirname(path) === join(home, parent) && (await realpath(path)) === path
  if (!(await owned(binding.workspaceRoot, 'harness')) || !(await owned(directory, 'worktrees')))
    throw Error('Run identity changed')
  const workspace = await CodingCandidateWorkspace.open(binding.workspaceRoot)
  const frozen = await workspace.revision(saved.id)
  if (
    !frozen ||
    frozen.digest !== revision ||
    workspace.identity.delivery !== directory ||
    frozen.baseCommitSha !== workspace.identity.baseCommitSha ||
    frozen.target.digest !== last.targetDigest
  )
    throw Error('Run identity changed')
  const changes = codingManifestChanges(frozen.base, frozen.target)
  const dest = join(home, 'exports')
  privateDirectory(dest)
  const patch = await checkedPatch(
    dest,
    changes.flatMap((c) => (c.before ? [c.before] : [])),
    changes.flatMap((c) => (c.after ? [c.after] : [])),
    (hash) => workspace.blob(hash),
  )
  if ((await snapshotCodingTree(directory, frozen.base.excludedPaths)).digest !== last.targetDigest)
    throw Error('Delivery changed after verification')
  return {
    patch: await publish(dest, revision, patch),
    digest: codingDigest(patch),
    base: frozen.baseCommitSha,
    files: changes.length,
    revision,
  }
}
