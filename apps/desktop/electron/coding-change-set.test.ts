import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyCodingChangeSetAtomically,
  prepareCodingChangeSet,
  verifyCodingChangeSetDigest,
  verifyCodingChangeSetDisplay,
} from './coding-change-set.js'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.map((directory) => rm(directory, { recursive: true, force: true })),
  )
  temporaryDirectories.length = 0
})

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-change-set-'))
  temporaryDirectories.push(root)
  const worktreePath = path.join(root, 'worktree')
  await mkdir(worktreePath)
  await writeFile(path.join(worktreePath, 'alpha.ts'), 'export const alpha = "old"\n', 'utf8')
  await writeFile(path.join(worktreePath, 'beta.ts'), 'export const beta = 1\n', 'utf8')
  return { root, worktreePath }
}

describe('Coding Change Set v2', () => {
  it('keeps dollar patterns literal in the displayed proposal and after writer approval', async()=>{
    const {worktreePath}=await fixture()
    const newText='"$& $$ $\' $1"'
    const changeSet=await prepareCodingChangeSet({
      id:'literal',codingRunId:'coding',projectId:'project',workspaceId:'workspace',worktreePath,phase:'initial',
      configVersion:1,providerId:'fixture',createdAt:'2026-10-31T00:00:00.000Z',expiresAt:'2026-10-31T00:15:00.000Z',
      proposal:[{path:'alpha.ts',replacements:[{oldText:'"old"',newText}]}],
    })
    expect(verifyCodingChangeSetDisplay(changeSet)[0]?.after).toContain(newText)
    await applyCodingChangeSetAtomically({worktreePath,changeSet,now:'2026-10-31T00:02:00.000Z'})
    expect(await readFile(path.join(worktreePath,'alpha.ts'),'utf8')).toBe('export const alpha = '+newText+'\n')
  })

  it('verifies the displayed old/new text and binds revision metadata into the approval digest', async () => {
    const { worktreePath } = await fixture()
    const input = { id: 'initial', codingRunId: 'coding', projectId: 'project', workspaceId: 'workspace', worktreePath, phase: 'initial' as const, configVersion: 1, providerId: 'fixture', createdAt: '2026-10-31T00:00:00.000Z', expiresAt: '2026-10-31T00:15:00.000Z', proposal: [{ path: 'alpha.ts', replacements: [{ oldText: '"old"', newText: '"new"' }] }] }
    const initial = await prepareCodingChangeSet(input)
    const revision = await prepareCodingChangeSet({ ...input, id: 'revision', revision: { index: 1, previous: { id: initial.id, digest: initial.changeSetDigest }, changeRequest: '补充检查', itemCount: 1 } })
    expect(revision.changeSetDigest).not.toBe(initial.changeSetDigest)
    expect(() => verifyCodingChangeSetDigest({ ...revision, revision: { ...revision.revision!, changeRequest: 'tampered' } })).toThrow()
    expect(verifyCodingChangeSetDisplay(initial)[0]?.after).toContain('"new"')
    expect(() => verifyCodingChangeSetDisplay({ ...initial, unifiedDiff: initial.unifiedDiff.replace('+export const alpha = "new"', '+export const alpha = "forged"') })).toThrow()
    expect(() => verifyCodingChangeSetDisplay({ ...initial, unifiedDiff: initial.unifiedDiff.replace('-export const alpha = "old"', '-export const alpha = "forged"') })).toThrow()
  })
  it('binds a normalized multi-file proposal to exact digests and applies it atomically', async () => {
    const { worktreePath } = await fixture()
    await chmod(path.join(worktreePath, 'alpha.ts'), 0o744)
    const changeSet = await prepareCodingChangeSet({
      id: 'change-set-1',
      codingRunId: 'coding-run-1',
      projectId: 'project-1',
      workspaceId: 'workspace-1',
      worktreePath,
      phase: 'initial',
      configVersion: 1,
      providerId: 'deepseek',
      createdAt: '2026-08-29T08:00:00.000Z',
      expiresAt: '2026-08-29T08:15:00.000Z',
      proposal: [
        { path: 'beta.ts', replacements: [{ oldText: 'beta = 1', newText: 'beta = 2' }] },
        { path: 'alpha.ts', replacements: [{ oldText: 'alpha = "old"', newText: 'alpha = "new"' }] },
      ],
    })

    expect(changeSet.changes.map((change) => change.path)).toEqual(['alpha.ts', 'beta.ts'])
    expect(changeSet.changeSetDigest).toMatch(/^[a-f0-9]{64}$/u)
    expect(changeSet.unifiedDiff).toContain('diff --git a/alpha.ts b/alpha.ts')
    expect(changeSet.unifiedDiff).toContain('diff --git a/beta.ts b/beta.ts')
    expect(() => verifyCodingChangeSetDigest(changeSet)).not.toThrow()

    const result = await applyCodingChangeSetAtomically({
      changeSet,
      worktreePath,
      now: '2026-08-29T08:01:00.000Z',
    })
    await expect(readFile(path.join(worktreePath, 'alpha.ts'), 'utf8')).resolves.toContain('"new"')
    await expect(readFile(path.join(worktreePath, 'beta.ts'), 'utf8')).resolves.toContain('= 2')
    const alphaStat = await stat(path.join(worktreePath, 'alpha.ts'))
    if (process.platform === 'win32') {
      expect(alphaStat.isFile()).toBe(true)
    } else {
      expect(alphaStat.mode & 0o777).toBe(0o744)
      const backups = (await readdir(result.transactionDirectory)).filter(name => name.endsWith('.backup'))
      expect(backups).toHaveLength(2)
      for (const file of backups) {
        expect((await stat(path.join(result.transactionDirectory, file))).mode & 0o777).toBe(0o600)
      }
    }
  })

  async function twoFileApproval(options: { nearLimit?: boolean } = {}) {
    const { worktreePath } = await fixture()
    const alpha = path.join(worktreePath, 'alpha.ts')
    const beta = path.join(worktreePath, 'beta.ts')
    if (options.nearLimit) await writeFile(beta, 'beta = 1'.padEnd(512 * 1024))
    await chmod(alpha, 0o664)
    await chmod(beta, 0o750)
    const changeSet = await prepareCodingChangeSet({
      id: 'change-set-recovery',
      codingRunId: 'coding-run-recovery',
      projectId: 'project-1',
      workspaceId: 'workspace-1',
      worktreePath,
      phase: 'initial',
      configVersion: 1,
      providerId: 'deepseek',
      createdAt: '2026-08-29T08:00:00.000Z',
      expiresAt: '2026-08-29T08:15:00.000Z',
      proposal: [
        { path: 'alpha.ts', replacements: [{ oldText: '"old"', newText: '"new"' }] },
        { path: 'beta.ts', replacements: [{ oldText: '= 1', newText: options.nearLimit ? '= 20' : '= 2' }] },
      ],
    })
    return { alpha, beta, worktreePath, changeSet }
  }

  it('allows a clean retry when the last file drifted before any workspace writes', async () => {
    const { alpha, beta, worktreePath, changeSet } = await twoFileApproval()
    const original = await readFile(beta)
    const apply = () => applyCodingChangeSetAtomically({ worktreePath, changeSet, now: '2026-08-29T08:01:00.000Z' })
    await writeFile(beta, 'later edit')
    await expect(apply()).rejects.toThrow('digest drifted')
    expect(await readFile(alpha, 'utf8')).toContain('"old"')
    await writeFile(beta, original)
    await expect(apply()).resolves.toMatchObject({ changedPaths: ['alpha.ts', 'beta.ts'] })
  })

  async function interruptedChangeSet(options: { nearLimit?: boolean } = {}) {
    const { alpha, beta, worktreePath, changeSet } = await twoFileApproval(options)
    const { transactionDirectory } = await applyCodingChangeSetAtomically({
      changeSet,
      worktreePath,
      now: '2026-08-29T08:01:00.000Z',
    })
    const manifestPath = path.join(transactionDirectory, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      status: string
      entries: Array<{ backupPath: string; fileMode?: number }>
    }
    manifest.status = 'applying'
    const resume = async () => {
      await writeFile(manifestPath, JSON.stringify(manifest), 'utf8')
      return applyCodingChangeSetAtomically({ changeSet, worktreePath, now: '2026-08-29T08:02:00.000Z' })
    }
    return { alpha, beta, manifest, resume }
  }

  it('restores every file and its individual permissions after an interrupted application', async () => {
    const { alpha, beta, resume } = await interruptedChangeSet()
    await expect(resume()).rejects.toThrow('rolled back safely')
    expect(await readFile(alpha, 'utf8')).toBe('export const alpha = "old"\n')
    expect(await readFile(beta, 'utf8')).toBe('export const beta = 1\n')
    if (process.platform !== 'win32') {
      expect((await stat(alpha)).mode & 0o777).toBe(0o664)
      expect((await stat(beta)).mode & 0o777).toBe(0o750)
    }
  })

  it('recovers a bounded original when the approved replacement grew past the input limit', async () => {
    const { beta, resume } = await interruptedChangeSet({ nearLimit: true })
    expect((await stat(beta)).size).toBe(512 * 1024 + 1)
    await expect(resume()).rejects.toThrow('rolled back safely')
    expect(await readFile(beta, 'utf8')).toBe('beta = 1'.padEnd(512 * 1024))
  })

  it('keeps legacy recovery private when the manifest predates saved file modes', async () => {
    const { alpha, manifest, resume } = await interruptedChangeSet()
    delete manifest.entries[0]!.fileMode
    await expect(resume()).rejects.toThrow('rolled back safely')
    expect(await readFile(alpha, 'utf8')).toContain('"old"')
    if (process.platform !== 'win32') expect((await stat(alpha)).mode & 0o777).toBe(0o600)
  })

  it('leaves an already restored file in place while resuming the other entry', async () => {
    const { alpha, beta, resume } = await interruptedChangeSet()
    await writeFile(alpha, 'export const alpha = "old"\n')
    const inode = (await stat(alpha)).ino
    await expect(resume()).rejects.toThrow('rolled back safely')
    expect((await stat(alpha)).ino).toBe(inode)
    expect(await readFile(beta, 'utf8')).toBe('export const beta = 1\n')
  })

  it.runIf(process.platform !== 'win32')('keeps a subsequent permission change private during recovery', async () => {
    const { alpha, beta, resume } = await interruptedChangeSet()
    await chmod(beta, 0o600)
    await expect(resume()).rejects.toThrow(/recovery conflict/)
    expect((await stat(beta)).mode & 0o777).toBe(0o600)
    expect(await readFile(alpha, 'utf8')).toContain('"new"')
  })

  it.each(['damaged backup', 'external edit', 'invalid mode', 'misplaced backup'])(
    'leaves the entire tree intact when the second entry has a recovery conflict (%s)',
    async problem => {
      const { alpha, beta, manifest, resume } = await interruptedChangeSet()
      const entry = manifest.entries[1]!
      if (problem === 'damaged backup') await writeFile(entry.backupPath, 'incomplete')
      if (problem === 'external edit') await writeFile(beta, 'later edit')
      if (problem === 'invalid mode') entry.fileMode = 0o1777
      if (problem === 'misplaced backup') entry.backupPath = manifest.entries[0]!.backupPath
      await expect(resume()).rejects.toThrow(/recovery conflict/)
      expect(await readFile(alpha, 'utf8')).toBe('export const alpha = "new"\n')
      expect(await readFile(beta, 'utf8')).toBe(problem === 'external edit' ? 'later edit' : 'export const beta = 2\n')
    },
  )

  it('rejects symlinks, repeated anchors, digest drift, and tampered canonical state', async () => {
    const { worktreePath } = await fixture()
    await writeFile(path.join(worktreePath, 'duplicate.txt'), 'same same\n', 'utf8')
    await symlink(path.join(worktreePath, 'alpha.ts'), path.join(worktreePath, 'linked.ts'))
    const outside = path.join(path.dirname(worktreePath), 'outside')
    await mkdir(outside)
    await writeFile(path.join(outside, 'escaped.ts'), 'export const escaped = "old"\n', 'utf8')
    await symlink(outside, path.join(worktreePath, 'linked-directory'))

    await expect(prepareCodingChangeSet({
      id: 'change-set-duplicate', codingRunId: 'coding-run-1', projectId: 'project-1',
      workspaceId: 'workspace-1', worktreePath, phase: 'initial', configVersion: 1,
      providerId: 'deepseek', createdAt: '2026-08-29T08:00:00.000Z',
      expiresAt: '2026-08-29T08:15:00.000Z',
      proposal: [{ path: 'duplicate.txt', replacements: [{ oldText: 'same', newText: 'other' }] }],
    })).rejects.toThrow('exactly once')
    await expect(prepareCodingChangeSet({
      id: 'change-set-link', codingRunId: 'coding-run-1', projectId: 'project-1',
      workspaceId: 'workspace-1', worktreePath, phase: 'initial', configVersion: 1,
      providerId: 'deepseek', createdAt: '2026-08-29T08:00:00.000Z',
      expiresAt: '2026-08-29T08:15:00.000Z',
      proposal: [{ path: 'linked.ts', replacements: [{ oldText: 'old', newText: 'new' }] }],
    })).rejects.toThrow('does not follow symlinks')
    await expect(prepareCodingChangeSet({
      id: 'change-set-parent-link', codingRunId: 'coding-run-1', projectId: 'project-1',
      workspaceId: 'workspace-1', worktreePath, phase: 'initial', configVersion: 1,
      providerId: 'deepseek', createdAt: '2026-08-29T08:00:00.000Z',
      expiresAt: '2026-08-29T08:15:00.000Z',
      proposal: [{
        path: 'linked-directory/escaped.ts',
        replacements: [{ oldText: 'old', newText: 'new' }],
      }],
    })).rejects.toThrow('does not follow symlinks')

    const changeSet = await prepareCodingChangeSet({
      id: 'change-set-drift', codingRunId: 'coding-run-1', projectId: 'project-1',
      workspaceId: 'workspace-1', worktreePath, phase: 'initial', configVersion: 1,
      providerId: 'deepseek', createdAt: '2026-08-29T08:00:00.000Z',
      expiresAt: '2026-08-29T08:15:00.000Z',
      proposal: [{ path: 'alpha.ts', replacements: [{ oldText: 'old', newText: 'new' }] }],
    })
    expect(() => verifyCodingChangeSetDigest({ ...changeSet, providerId: 'forged' })).toThrow('digest')
    await writeFile(path.join(worktreePath, 'alpha.ts'), 'export const alpha = "drift"\n', 'utf8')
    await expect(applyCodingChangeSetAtomically({
      changeSet, worktreePath, now: '2026-08-29T08:01:00.000Z',
    })).rejects.toThrow('digest drifted')
  })
})
