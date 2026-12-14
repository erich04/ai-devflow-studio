// @vitest-environment node
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { CodingCandidateWorkspace } from './coding-candidate-workspace'
import { codingDependencyPlan } from './coding-dependency-preparation'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

it('restores the pinned package manager from B without importing candidate or post-bootstrap changes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-toolchain-seed-')); roots.push(root)
  const delivery = path.join(root, 'delivery'); await mkdir(delivery)
  await writeFile(path.join(delivery, 'package.json'), '{"packageManager":"pnpm@9.15.0","private":true}')
  await writeFile(path.join(delivery, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  const workspace = await CodingCandidateWorkspace.create({ root: path.join(root, 'workspace'), delivery, baseCommitSha: 'a'.repeat(40), excludedPaths: ['node_modules', '.cache'] })
  const options = { isolatedStore: true, corepackCache: true }
  const plan = await codingDependencyPlan(delivery, { kind: 'trusted_local' }, workspace.identity.base.excludedPaths, options)
  const baseline = path.join(root, 'baseline'); await workspace.materialize(workspace.identity.base, baseline)
  const manager = '.cache/devflow-corepack/v1/pnpm/9.15.0/bin/pnpm.cjs'
  const packageFile = '.cache/devflow-pnpm-store/v3/files/package'
  for (const [file, content] of [[manager, 'baseline manager'], [packageFile, 'baseline package']]) {
    await mkdir(path.dirname(path.join(baseline, file!)), { recursive: true })
    await writeFile(path.join(baseline, file!), content!)
  }
  const { captureCodingDependencySeed, restoreCodingDependencySeed } = await import('./coding-dependency-seed')
  await captureCodingDependencySeed({ workspace, directory: baseline, plan, preparationLogId: 'baseline-install' })
  await restoreCodingDependencySeed({ workspace, directory: workspace.candidatePath, plan })
  // The same source used for final verification must survive candidate poisoning.
  await mkdir(path.dirname(path.join(workspace.candidatePath, manager)), { recursive: true })
  await writeFile(path.join(workspace.candidatePath, manager), 'candidate manager')
  await writeFile(path.join(baseline, manager), 'post-bootstrap check changed manager')
  const verification = path.join(root, 'verification'); await workspace.materialize(workspace.identity.base, verification)
  await restoreCodingDependencySeed({ workspace: await CodingCandidateWorkspace.open(workspace.root), directory: verification, plan })
  expect(await readFile(path.join(verification, manager), 'utf8')).toBe('baseline manager')
  expect(await readFile(path.join(verification, packageFile), 'utf8')).toBe('baseline package')
  const seed = path.join(workspace.root, 'dependency-seeds', (await readdir(path.join(workspace.root, 'dependency-seeds')))[0]!)
  await writeFile(path.join(seed, 'corepack/v1/pnpm/9.15.0/bin/pnpm.cjs'), 'corrupt seed manager')
  const fresh = path.join(root, 'fresh'); await workspace.materialize(workspace.identity.base, fresh)
  await expect(restoreCodingDependencySeed({ workspace, directory: fresh, plan })).rejects.toThrow('identity or bytes changed')
})

it('keeps historical plans unchanged and copies only a baseline dependency store into independent consumers', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-dependency-seed-')); roots.push(root)
  const delivery = path.join(root, 'delivery'); await mkdir(delivery)
  await writeFile(path.join(delivery, 'package.json'), '{"packageManager":"pnpm@9.15.0","dependencies":{"example":"1.0.0"}}')
  await writeFile(path.join(delivery, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  const workspace = await CodingCandidateWorkspace.create({ root: path.join(root, 'workspace'), delivery, baseCommitSha: 'a'.repeat(40), excludedPaths: ['node_modules', '.cache'] })
  const profile = { kind: 'os_sandbox' as const, network: 'none' as const }
  const legacy = await codingDependencyPlan(delivery, profile, workspace.identity.base.excludedPaths)
  const plan = await codingDependencyPlan(delivery, profile, workspace.identity.base.excludedPaths, { isolatedStore: true })
  expect(legacy.command).toBe('corepack pnpm install --frozen-lockfile')
  expect(plan.command).toContain('--store-dir .cache/devflow-pnpm-store')
  expect(plan.inputDigest).toBe(legacy.inputDigest); expect(plan.digest).not.toBe(legacy.digest)
  const { captureCodingDependencySeed, restoreCodingDependencySeed } = await import('./coding-dependency-seed')
  const baseline = path.join(root, 'baseline'); await workspace.materialize(workspace.identity.base, baseline)
  const packageFile = '.cache/devflow-pnpm-store/v3/files/ab/package-content'
  await mkdir(path.dirname(path.join(baseline, packageFile)), { recursive: true })
  await writeFile(path.join(baseline, packageFile), 'registry package bytes')
  const large = path.join(baseline, '.cache/devflow-pnpm-store/v3/files/ab/large-native-artifact')
  await writeFile(large, ''); await truncate(large, 33 * 1024 * 1024)
  // The candidate already differs from B. It must never become the seed source.
  await workspace.write('candidate-only.txt', 'untrusted', null)
  await expect(captureCodingDependencySeed({ workspace, directory: workspace.candidatePath, plan, preparationLogId: 'candidate' })).rejects.toThrow('baseline')
  const saved = await captureCodingDependencySeed({ workspace, directory: baseline, plan, preparationLogId: 'baseline-install' })
  expect(saved).toMatchObject({ status: 'captured' })
  await restoreCodingDependencySeed({ workspace, directory: workspace.candidatePath, plan })
  await writeFile(path.join(workspace.candidatePath, packageFile), 'candidate-poison')
  await writeFile(path.join(baseline, packageFile), 'private-check-after-bootstrap')
  const verification = path.join(root, 'verification'); await workspace.materialize(workspace.identity.base, verification)
  const reopened = await CodingCandidateWorkspace.open(workspace.root)
  expect(await restoreCodingDependencySeed({ workspace: reopened, directory: verification, plan })).toMatchObject({ status: 'restored' })
  expect(await readFile(path.join(verification, packageFile), 'utf8')).toBe('registry package bytes')
  expect(await restoreCodingDependencySeed({ workspace, directory: verification, plan: legacy })).toMatchObject({ status: 'unavailable' })
  // Restore cannot follow an existing candidate cache link outside its workspace.
  await rm(path.join(workspace.candidatePath, '.cache'), { recursive: true })
  const outside = path.join(root, 'outside'); await mkdir(outside)
  await symlink(outside, path.join(workspace.candidatePath, '.cache'), process.platform === 'win32' ? 'junction' : 'dir')
  await expect(restoreCodingDependencySeed({ workspace, directory: workspace.candidatePath, plan })).rejects.toThrow()
  const seedDirectory = path.join(workspace.root, 'dependency-seeds', (await readdir(path.join(workspace.root, 'dependency-seeds')))[0]!)
  await writeFile(path.join(seedDirectory, 'store/v3/files/ab/package-content'), 'corrupt seed')
  const fresh = path.join(root, 'fresh'); await workspace.materialize(workspace.identity.base, fresh)
  await expect(restoreCodingDependencySeed({ workspace, directory: fresh, plan })).rejects.toThrow('identity or bytes changed')
}, 15000)

it('preserves the v1 digest and removes a cancelled partial restore before retry', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-cancel-seed-')); roots.push(root)
  const delivery = path.join(root, 'delivery'); await mkdir(delivery)
  await writeFile(path.join(delivery, 'package.json'), '{"packageManager":"pnpm@9.15.0","private":true}')
  await writeFile(path.join(delivery, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  const workspace = await CodingCandidateWorkspace.create({ root: path.join(root, 'workspace'), delivery, baseCommitSha: 'a'.repeat(40), excludedPaths: ['node_modules', '.cache'] })
  const plan = await codingDependencyPlan(delivery, {kind:'trusted_local'}, workspace.identity.base.excludedPaths, {isolatedStore:true})
  const baseline = path.join(root, 'baseline'); await workspace.materialize(workspace.identity.base, baseline)
  const cache = '.cache/devflow-pnpm-store'
  const files = []
  const {codingDigest} = await import('./coding-candidate-workspace')
  const {captureCodingDependencySeed,restoreCodingDependencySeed}=await import('./coding-dependency-seed')
  for (let i=0;i<40;i++) {
    const relative = 'v3/shared/'+String(i).padStart(2,'0')
    const file = path.join(baseline,cache,relative)
    await mkdir(path.dirname(file),{recursive:true})
    const bytes = Buffer.alloc(i === 1 ? 65537 : i,i)
    await writeFile(file, bytes)
    files.push({path:relative,hash:codingDigest(bytes),mode:0o644,size:bytes.length})
  }
  const manifestDigest = codingDigest(JSON.stringify({schemaVersion:1,files,excludedPaths:[]}))
  const link=path.join(baseline,cache,'v3/link')
  await symlink(path.join(delivery,'package.json'),link)
  await expect(captureCodingDependencySeed({ workspace, plan, directory:baseline, preparationLogId:'test' })).rejects.toThrow('Unsupported dependency')
  await rm(link)
  expect(await captureCodingDependencySeed({ workspace, plan, directory:baseline, preparationLogId:'test' })).toEqual({status:'captured',manifestDigest})
  const input = {workspace,plan,directory:workspace.candidatePath}
  const {existsSync}=await import('node:fs')
  const controller = new AbortController()
  const check = controller.signal.throwIfAborted.bind(controller.signal)
  controller.signal.throwIfAborted=()=>{
    if(existsSync(path.join(input.directory,cache,'v3/shared/00'))) controller.abort(new Error('cancel during copy'))
    check()
  }
  await expect(restoreCodingDependencySeed({...input,signal:controller.signal})).rejects.toThrow('cancel during copy')
  expect(existsSync(path.join(input.directory,cache))).toBe(false)
  expect(await restoreCodingDependencySeed(input)).toEqual({status:'restored',manifestDigest})
})


it('seeds only this locked project from a host package kit and rejects a changed source or destination', async () => {
  const { prepareOfflinePackages } = await import('./coding-dependency-seed')
  const { codingDigest } = await import('./coding-candidate-workspace')
  const root = await mkdtemp(path.join(os.tmpdir(), 'df-kit-'))
  roots.push(root)
  const setup = async (name: string, lock = 'allowed') => {
    const cwd = path.join(root, name)
    await mkdir(cwd)
    await writeFile(path.join(cwd, 'pnpm-lock.yaml'), lock)
    return cwd
  }
  const seed = path.join(root, 'kit')
  for (const name of ['store', 'corepack']) {
    await mkdir(path.join(seed, name), { recursive: true })
    await writeFile(path.join(seed, name, 'p'), name)
  }
  const kit = await prepareOfflinePackages(seed, codingDigest('allowed'))
  const first = await setup('B')
  const second = await setup('V')
  const store = '.cache/devflow-pnpm-store/p'
  const manager = '.cache/devflow-corepack/p'
  await kit.stage(first)
  await writeFile(path.join(first, store), 'candidate')
  await kit.stage(first)
  expect(await readFile(path.join(first, store), 'utf8')).toBe('candidate')
  await kit.stage(second)
  expect(await readFile(path.join(second, store), 'utf8')).toBe('store')
  expect(await readFile(path.join(second, manager), 'utf8')).toBe('corepack')
  await expect(kit.stage(await setup('other', 'changed'))).rejects.toThrow(/lockfile/)
  const linked = await setup('link')
  await symlink(second, path.join(linked, '.cache'), 'dir')
  await expect(kit.stage(linked)).rejects.toThrow()
  await writeFile(path.join(seed, 'corepack', 'p'), 'changed')
  const failed = await setup('fail')
  await expect(kit.stage(failed)).rejects.toThrow(/mismatch/)
  await expect(readFile(path.join(failed, store))).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await prepareOfflinePackages(seed, codingDigest('allowed'))).digest).not.toBe(kit.digest)
})
