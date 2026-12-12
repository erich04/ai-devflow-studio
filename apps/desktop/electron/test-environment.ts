import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { acceptancePlanPath, type TestEnvironmentPreview } from '@ai-devflow/shared'
import { loadBaseAcceptance, prepareAcceptance } from './acceptance-verification'
import { codingFilePath } from './coding-candidate-workspace'
import { inspectPinnedTestImage } from './coding-command-runner'
import { codingSandboxAvailability } from './coding-os-sandbox'
import { loadNativeCodingProfile } from './native-coding-profile'

const exec = promisify(execFile)

async function inspectExecution(profileFile: string, signal: AbortSignal): Promise<TestEnvironmentPreview['execution']> {
  try {
    const profile = await loadNativeCodingProfile(profileFile)
    if (profile.testExecution === 'container' && profile.container) {
      const { image } = profile.container
      const available = await inspectPinnedTestImage(image, signal).then(() => true, () => false)
      return { mode: 'container', imageDigest: image.slice(-64), available }
    }
    if (profile.testExecution === 'os_sandbox')
      return { mode: 'os_sandbox', available: (await codingSandboxAvailability()).available }
    return { mode: 'trusted_local' }
  } catch { return { mode: 'invalid' } }
}

async function inspectPlan(cwd: string, signal: AbortSignal): Promise<TestEnvironmentPreview['plan']> {
  // This is HEAD in the selected project. A managed coding workspace can be
  // bound to an older commit and always rechecks it in the normal test path.
  let commit: string
  try {
    const result = await exec('git', ['--no-replace-objects', 'rev-parse', '--show-prefix', 'HEAD'], {
      cwd, signal, maxBuffer: 4096, timeout: 5000, windowsHide: true,
    })
    if (!/^\r?\n(?:[a-f0-9]{40}|[a-f0-9]{64})\r?\n$/u.test(result.stdout)) return { status: 'git_unavailable' }
    commit = result.stdout.trim()
  } catch { return { status: 'git_unavailable' } }
  try {
    const base = await loadBaseAcceptance(cwd, commit, signal)
    if (!base) {
      const filename = await codingFilePath(cwd, acceptancePlanPath)
      try { await lstat(filename) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent' }
        throw error
      }
      return { status: 'uncommitted' }
    }
    try { await prepareAcceptance(base, cwd) }
    catch { return { status: 'changed' } }
    const { cases, requirements } = base.plan
    const changes = cases.filter(item => item.kind === 'change').length
    return { status: 'committed', baseCommitSha: commit, planDigest: base.planDigest, changes,
      regressions: cases.length - changes, criteria: requirements.length }
  } catch { return { status: 'invalid' } }
}

/** No test commands, generation, profile mutations or Docker runs in settings. */
export async function inspectTestEnvironment(cwd: string, profileFile: string): Promise<TestEnvironmentPreview> {
  const signal = AbortSignal.timeout(10_000)
  const [execution, plan] = await Promise.all([inspectExecution(profileFile, signal), inspectPlan(cwd, signal)])
  return { execution, plan }
}
