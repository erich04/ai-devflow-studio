import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  hasSupportedCodingDiffSanitization,
  sanitizeCodingDiffArtifact,
} from '@ai-devflow/shared'
import type { CodingAgentRun, CodingDiffArtifact, LocalProject, ManagedCodingWorkspace } from '@ai-devflow/shared'
import {
  createFakeCodingRunBundle,
  createManagedCodingWorkspace,
  captureWorktreeDiff,
  commitManagedCodingWorkspace,
  completeFakeCodingRun,
  deleteManagedCodingWorkspace,
  findActiveCodingRun,
  isGitRepository,
} from './coding-runner'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
  tempDirs.length = 0
})

describe('coding worktree manager', () => {
  it('rejects an empty selected directory inside another repository without creating a branch', async () => {
    const parent = await gitRepo()
    const selected = path.join(parent, 'empty-project')
    await mkdir(selected)
    const branchesBefore = (await execFileAsync('git', ['-C', parent, 'branch', '--list'])).stdout

    await expect(createManagedCodingWorkspace({
      project: project(selected),
      codingRunId: 'coding-run-nested-empty',
      runId: 'run-nested-empty',
      nodeId: 'node-build',
      worktreeRoot: await tempDir('devflow-worktrees-'),
    })).rejects.toThrow(/not a git repository/)

    expect((await execFileAsync('git', ['-C', parent, 'branch', '--list'])).stdout).toBe(branchesBefore)
    expect(await isGitRepository(selected)).toBe(false)
  })

  it('rejects non-git repositories before creating a managed worktree', async () => {
    const repo = await tempDir('devflow-non-git-')
    expect(await isGitRepository(repo)).toBe(false)

    await expect(
      createManagedCodingWorkspace({
        project: project(repo),
        codingRunId: 'coding-run-1',
        runId: 'run-1',
        nodeId: 'node-build',
        worktreeRoot: await tempDir('devflow-worktrees-'),
      }),
    ).rejects.toThrow(/not a git repository/)
  })

  it('recognizes independent nested repositories and physical root aliases', async () => {
    const parent = await gitRepo()
    const nested = path.join(parent, 'nested-repository')
    await mkdir(nested)
    await execFileAsync('git', ['init', nested])
    const alias = path.join(await tempDir('devflow-repository-alias-'), 'selected')
    await symlink(nested, alias, process.platform === 'win32' ? 'junction' : 'dir')

    expect(await isGitRepository(nested)).toBe(true)
    expect(await isGitRepository(alias)).toBe(true)
    expect(await isGitRepository(path.join(parent, '.git'))).toBe(false)
  })

  it('creates an isolated git worktree and branch for a coding run', async () => {
    const repo = await gitRepo()
    const worktreeRoot = await tempDir('devflow-worktrees-')

    const workspace = await createManagedCodingWorkspace({
      project: project(repo),
      codingRunId: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      worktreeRoot,
    })

    expect(workspace.sourcePath).toBe(repo)
    expect(workspace.worktreePath.startsWith(worktreeRoot)).toBe(true)
    expect(workspace.branchName).toContain('devflow/run-1-node-build')
    expect(await isGitRepository(workspace.worktreePath)).toBe(true)
    expect(await readFile(path.join(workspace.worktreePath, 'package.json'), 'utf8')).toContain('fixture')

    const { stdout } = await execFileAsync('git', ['-C', workspace.worktreePath, 'branch', '--show-current'])
    expect(stdout.trim()).toBe(workspace.branchName)
  })

  it('bounds real UUID worktree and ref paths while keeping same-prefix runs isolated', async () => {
    const repo = await gitRepo(), worktreeRoot = await tempDir('devflow-worktrees-')
    const runId = 'run-516ab561-3c06-410d-9912-8de948c4eda8'
    const common = { project: project(repo), runId, nodeId: `${runId}-build`, worktreeRoot }
    const first = await createManagedCodingWorkspace({ ...common, codingRunId: 'coding-run-d665162f-d27e-42d8-9c1d-f3d5a5b37977' })
    const second = await createManagedCodingWorkspace({ ...common, codingRunId: 'coding-run-d665162f-d27e-42d8-9c1d-f3d5a5b37978' })
    for (const workspace of [first, second]) {
      expect(workspace.branchName.length).toBeLessThanOrEqual(72)
      expect(path.basename(workspace.worktreePath).length).toBeLessThanOrEqual(64)
      expect((await execFileAsync('git', ['-C', workspace.worktreePath, 'status', '--porcelain'])).stdout).toBe('')
    }
    expect(first.branchName).not.toBe(second.branchName)
    expect(first.worktreePath).not.toBe(second.worktreePath)
    await writeFile(path.join(first.worktreePath, 'isolated.txt'), 'first only')
    await expect(readFile(path.join(second.worktreePath, 'isolated.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(path.join(repo, 'isolated.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('marks a managed worktree as deleted after removing it', async () => {
    const repo = await gitRepo()
    const worktreeRoot = await tempDir('devflow-worktrees-')
    const workspace = await createManagedCodingWorkspace({
      project: project(repo),
      codingRunId: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      worktreeRoot,
    })

    const deleted = await deleteManagedCodingWorkspace(workspace)

    expect(deleted).toMatchObject({
      id: workspace.id,
      cleanupStatus: 'deleted',
    })
    await expect(readFile(path.join(workspace.worktreePath, 'package.json'), 'utf8')).rejects.toThrow()
  })

  it('commits only the reviewed changed paths and replays the same clean expected commit', async () => {
    const repo = await gitRepo()
    const workspace = await createManagedCodingWorkspace({
      project: project(repo),
      codingRunId: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      worktreeRoot: await tempDir('devflow-worktrees-'),
    })
    await writeFile(path.join(workspace.worktreePath, 'delivery.txt'), 'reviewed\n')
    const expectedDiffArtifact = await reviewedDiff(workspace, 'run-1', 'node-build')

    const committed = await commitManagedCodingWorkspace({
      workspace,
      expectedDiffArtifact,
      runId: 'run-1',
    })
    const recoveredAfterCommitBeforePersistence = await commitManagedCodingWorkspace({
      workspace,
      expectedDiffArtifact,
      runId: 'run-1',
    })
    const replay = await commitManagedCodingWorkspace({
      workspace: committed.workspace,
      expectedDiffArtifact,
      runId: 'run-1',
    })
    const { stdout: status } = await execFileAsync(
      'git',
      ['-C', workspace.worktreePath, 'status', '--porcelain=v1'],
    )

    expect(committed.workspace).toMatchObject({
      id: workspace.id,
      baseCommitSha: workspace.baseCommitSha,
      headCommitSha: committed.expectedCommitSha,
    })
    expect(committed.baseCommitSha).toBe(workspace.baseCommitSha)
    expect(committed.expectedCommitSha).toMatch(/^[a-f0-9]{40}$/)
    expect(committed.expectedCommitSha).not.toBe(committed.baseCommitSha)
    expect(recoveredAfterCommitBeforePersistence).toEqual(committed)
    expect(replay).toEqual(committed)
    expect(status).toBe('')
  })

  it('refuses to commit unreviewed paths from a managed worktree', async () => {
    const repo = await gitRepo()
    const workspace = await createManagedCodingWorkspace({
      project: project(repo),
      codingRunId: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      worktreeRoot: await tempDir('devflow-worktrees-'),
    })
    await writeFile(path.join(workspace.worktreePath, 'reviewed.txt'), 'reviewed\n')
    await writeFile(path.join(workspace.worktreePath, 'unexpected.txt'), 'unexpected\n')
    const expectedDiffArtifact: CodingDiffArtifact = {
      id: 'diff-reviewed-only',
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: workspace.projectId,
      changedPaths: ['reviewed.txt'],
      patch: '',
      sourceDigest: createHash('sha256').update('', 'utf8').digest('hex'),
      truncated: false,
      redacted: true,
      createdAt: '2026-08-11T13:00:00.000Z',
    }

    await expect(commitManagedCodingWorkspace({
      workspace,
      expectedDiffArtifact,
      runId: 'run-1',
    })).rejects.toThrow('Managed workspace changed paths do not match reviewed Coding evidence')
  })

  it('refuses a same-path content change after the Coding Diff was reviewed', async () => {
    const repo = await gitRepo()
    const workspace = await createManagedCodingWorkspace({
      project: project(repo),
      codingRunId: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      worktreeRoot: await tempDir('devflow-worktrees-'),
    })
    await writeFile(path.join(workspace.worktreePath, 'delivery.txt'), 'reviewed\n')
    const expectedDiffArtifact = await reviewedDiff(workspace, 'run-1', 'node-build')
    await writeFile(path.join(workspace.worktreePath, 'delivery.txt'), 'changed after review\n')

    await expect(commitManagedCodingWorkspace({
      workspace,
      expectedDiffArtifact,
      runId: 'run-1',
    })).rejects.toThrow('Managed workspace contents do not match reviewed Coding evidence')
  })

  it('refuses delivery commits from legacy workspaces without a recorded base SHA', async () => {
    const repo = await gitRepo()
    const workspace = await createManagedCodingWorkspace({
      project: project(repo),
      codingRunId: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      worktreeRoot: await tempDir('devflow-worktrees-'),
    })
    await writeFile(path.join(workspace.worktreePath, 'delivery.txt'), 'reviewed\n')
    const expectedDiffArtifact = await reviewedDiff(workspace, 'run-1', 'node-build')
    const { baseCommitSha: _baseCommitSha, ...legacyWorkspace } = workspace

    await expect(commitManagedCodingWorkspace({
      workspace: legacyWorkspace,
      expectedDiffArtifact,
      runId: 'run-1',
    })).rejects.toThrow('Managed workspace is missing its recorded base commit')
  })
})

describe('fake coding harness helpers', () => {
  it('detects an active coding run for a project', () => {
    const active: CodingAgentRun = {
      id: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      engine: 'fake',
      status: 'waiting_permission',
      managedWorkspaceId: 'workspace-1',
      branchName: 'devflow/run-1-node-build',
      userInstruction: 'Do it.',
      prompt: 'local prompt',
      summary: 'Waiting for permission.',
      changedPaths: [],
      startedAt: '2026-06-17T00:00:00.000Z',
      redacted: true,
    }

    expect(findActiveCodingRun([active], 'project-1')).toEqual(active)
    expect(findActiveCodingRun([{ ...active, status: 'completed' }], 'project-1')).toBeUndefined()
  })

  it('creates a pending fake coding run bundle with a permission request and assembled prompt', async () => {
    const repo = await gitRepo()
    const workspace = await createManagedCodingWorkspace({
      project: project(repo),
      codingRunId: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      worktreeRoot: await tempDir('devflow-worktrees-'),
    })

    const bundle = createFakeCodingRunBundle({
      id: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      project: project(repo),
      requestedBy: 'user-1',
      userInstruction: 'Add the fake marker file.',
      workspace,
      now: '2026-06-17T00:00:00.000Z',
    })

    expect(bundle.codingRun.status).toBe('waiting_permission')
    expect(bundle.codingRun.prompt).toContain('Add the fake marker file.')
    expect(bundle.permissionRequest.status).toBe('pending')
    expect(bundle.permissionRequest.permission).toBe('edit')
    expect(bundle.events.map((event) => event.kind)).toEqual(['brief', 'permission'])
  })

  it('completes an approved fake coding run with a worktree diff and bootstrap evidence', async () => {
    const repo = await gitRepo()
    const workspace = await createManagedCodingWorkspace({
      project: project(repo),
      codingRunId: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      worktreeRoot: await tempDir('devflow-worktrees-'),
    })
    const bundle = createFakeCodingRunBundle({
      id: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      project: project(repo),
      requestedBy: 'user-1',
      userInstruction: 'Add the fake marker file.',
      workspace,
      now: '2026-06-17T00:00:00.000Z',
    })

    const completed = await completeFakeCodingRun({
      codingRun: bundle.codingRun,
      workspace,
      project: project(repo),
      now: '2026-06-17T00:01:00.000Z',
    })

    expect(completed.codingRun.status).toBe('completed')
    expect(completed.codingRun.changedPaths).toEqual(['devflow-fake-change.txt'])
    expect(completed.diff.changedPaths).toEqual(['devflow-fake-change.txt'])
    expect(completed.diff.patch).toContain('DevFlow fake coding adapter')
    expect(completed.diff.redacted).toBe(false)
    expect(hasSupportedCodingDiffSanitization(completed.diff)).toBe(true)
    expect(completed.bootstrapEvidence.status).toBe('skipped')
    expect(await readFile(path.join(workspace.worktreePath, 'devflow-fake-change.txt'), 'utf8')).toContain(
      'Add the fake marker file.',
    )
  })
})

describe('worktree diff capture', () => {
  it('omits private settings from the artifact and refuses a delivery with unrelated staged settings', async () => {
    const repo = await gitRepo()
    const git = async (cwd: string, ...args: string[]) => (await execFileAsync('git', args, { cwd })).stdout
    await writeFile(path.join(repo, '.env'), 'original settings')
    await git(repo, 'add', '-f', '.env')
    await git(repo, 'commit', '-m', 'fixture settings')
    const workspace = await createManagedCodingWorkspace({
      project: project(repo), codingRunId: 'private', runId: 'run-1', nodeId: 'node-build',
      worktreeRoot: await tempDir('devflow-worktrees-'),
    })
    const cwd = workspace.worktreePath
    await writeFile(path.join(cwd, '.env'), 'private settings')
    await git(cwd, 'add', '-f', '.env')
    await writeFile(path.join(cwd, '.env.local'), 'private local data')
    await writeFile(path.join(cwd, 'fix [1].txt'), 'public fix')
    const expectedDiffArtifact = await reviewedDiff(workspace, 'run-1', 'node-build')
    expect(expectedDiffArtifact.changedPaths).toEqual(['fix [1].txt'])
    expect(expectedDiffArtifact.patch).toContain('public fix')
    expect(expectedDiffArtifact.patch).not.toContain('private')
    expect(await git(cwd, 'ls-files', '.env.local')).toBe('')
    await expect(commitManagedCodingWorkspace({ workspace, runId: 'run-1', expectedDiffArtifact })).rejects.toThrow(/private/i)
    expect((await git(cwd, 'rev-parse', 'HEAD')).trim()).toBe(workspace.baseCommitSha)
    expect(await readFile(path.join(cwd, '.env'), 'utf8')).toBe('private settings')
  })

  it('captures untracked files from the managed worktree as reviewable diffs', async () => {
    const repo = await gitRepo()
    const workspace = await createManagedCodingWorkspace({
      project: project(repo),
      codingRunId: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      worktreeRoot: await tempDir('devflow-worktrees-'),
    })
    await writeFile(path.join(workspace.worktreePath, 'probe-marker.txt'), 'ok\n')

    const diff = await captureWorktreeDiff({ worktreePath: workspace.worktreePath })

    expect(diff.changedPaths).toEqual(['probe-marker.txt'])
    expect(diff.patch).toContain('diff --git a/probe-marker.txt b/probe-marker.txt')
    expect(diff.patch).toContain('+ok')
  })
})

async function tempDir(prefix: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function reviewedDiff(
  workspace: ManagedCodingWorkspace,
  runId: string,
  nodeId: string,
): Promise<CodingDiffArtifact> {
  const captured = await captureWorktreeDiff({ worktreePath: workspace.worktreePath })
  return sanitizeCodingDiffArtifact({
    id: `diff-${workspace.id}`,
    runId,
    nodeId,
    projectId: workspace.projectId,
    changedPaths: captured.changedPaths,
    patch: captured.patch,
    sourceDigest: createHash('sha256').update(captured.patch, 'utf8').digest('hex'),
    createdAt: '2026-08-11T13:00:00.000Z',
  })
}

async function gitRepo() {
  const repo = await tempDir('devflow-git-')
  await writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }))
  await writeFile(path.join(repo, 'sum.js'), 'export function sum(a, b) { return a + b }\\n')
  await execFileAsync('git', ['init'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.email', 'devflow@example.com'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.name', 'DevFlow'], { cwd: repo })
  await execFileAsync('git', ['add', '.'], { cwd: repo })
  await execFileAsync('git', ['commit', '-m', 'fixture'], { cwd: repo })
  return repo
}

function project(repo: string): LocalProject {
  return {
    id: 'project-1',
    name: 'Fixture',
    path: repo,
    packageManager: 'npm',
    detectedTestCommand: 'npm test',
    testCommand: 'npm test',
    createdAt: '2026-06-17T00:00:00.000Z',
    updatedAt: '2026-06-17T00:00:00.000Z',
  }
}
