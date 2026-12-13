import { codingDigest } from '../../apps/desktop/electron/coding-candidate-workspace'
import { observeNodeResult, testObserver } from '../../apps/desktop/electron/native-coding-regression-runner'
import { observe } from '../issue-judge'
import type { IssueFiles } from '../issue-workloads'

// Out-of-band evaluation only. Use the same reporter and result checks as
// the desktop, without feeding a mutant or its diagnostics to any agent.
export async function probePublicSuite(files: IssueFiles, path: string, test: string, image: string) {
  const output = await observe(
    { ...files, [path]: test, 'observer.mjs': testObserver([path]) },
    ['--test', '--test-reporter=./observer.mjs', '--', './' + path],
    image,
  )
  if (output.syntax) return { state: 'invalid' } as const
  const bytes = Buffer.from(output.stdout)
  return observeNodeResult(
    { status: output.exit ? 'failed' : 'passed', exitCode: output.exit, stdoutDigest: codingDigest(bytes) },
    bytes,
    1,
  )
}
