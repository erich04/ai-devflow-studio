import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { CodingCandidateWorkspace, codingDigest } from './coding-candidate-workspace'
import { inspectCodingInput } from './coding-input'

it('keeps private project settings outside the approved baseline, candidate and blob store', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-input-'))
  try {
    const delivery = path.join(root, 'delivery')
    await mkdir(path.join(delivery, 'app'), { recursive: true })
    await mkdir(path.join(delivery, '.aws'))
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: delivery })
    await git('init', '-q')
    const settings = ['.env', 'app/.Env.production.local', '.aws/config', 'app/.ENV.private\nlocal']
    await writeFile(path.join(delivery, 'app/source.ts'), 'export const n = 1')
    await writeFile(path.join(delivery, '.env'), 'old fixture')
    await git('add', '.')
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Base')
    const sha = (await git('rev-parse', 'HEAD')).stdout.trim()
    for (const name of settings) await writeFile(path.join(delivery, name), 'private fixture')
    const input = await inspectCodingInput(delivery, sha)
    expect(input.dirtyPaths).toEqual([])
    expect(input.fileCount).toBe(1)
    const workspace = await CodingCandidateWorkspace.create({
      root: path.join(root, 'protected'), delivery, baseCommitSha: sha, excludedPaths: input.excludedPaths,
    })
    expect(workspace.identity.base.digest).toBe(input.digest)
    expect((await workspace.inspect()).files.map(f => f.path)).toEqual(['app/source.ts'])
    for (const name of settings) {
      await expect(access(path.join(workspace.candidatePath, name))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(path.join(delivery, name), 'utf8')).toBe('private fixture')
    }
    await expect(access(path.join(workspace.root, 'blobs', codingDigest('private fixture')))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

it('reports the automated contract from the base commit independently of local additions or deletions', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-acceptance-presence-'))
  try {
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: root })
    const commit = async () => {
      await git('add', '.')
      await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture')
      return (await git('rev-parse', 'HEAD')).stdout.trim()
    }
    await git('init', '-q')
    await writeFile(path.join(root, 'main.js'), 'run()')
    const before = await commit()
    await mkdir(path.join(root, '.devflow'))
    const manifest = path.join(root, '.devflow/acceptance.json')
    await writeFile(manifest, '{}')
    expect((await inspectCodingInput(root, before)).hasBaseAcceptance).toBeUndefined()
    const base = await commit()
    await rm(manifest)
    expect((await inspectCodingInput(root, base)).hasBaseAcceptance).toBe(true)
  } finally { await rm(root, { recursive: true, force: true }) }
})
