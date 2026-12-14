import { testSelection, rubyRunner, minitestRunner } from '../electron/harness/extra-tests'
import { pythonSuite, rubySuite } from '../electron/harness/languages'
import { privateCodingInput } from '../electron/harness/input-policy'

const nodeSuite = /\.(?:test|spec)\.[cm]?[jt]sx?$/u

export function suiteCommand(language: string, tracked: string[]) {
  const suite =
    language === 'node'
      ? nodeSuite
      : language === 'python'
        ? pythonSuite
        : language === 'ruby' || language === 'minitest'
          ? rubySuite
          : undefined
  if (!suite) throw new Error('Use --test for this runner')
  const files = tracked.filter((p) => suite.test(p.trimEnd())).sort()
  const unique = new Set(files.map((p) => p.toLowerCase()))
  if (
    !files.length ||
    files.length > 64 ||
    files.length !== unique.size ||
    files.some(
      (path) =>
        !/^(?:[\w][\w.-]*\/)*[\w][\w.-]*$/u.test(path) ||
        /[\r\n]/u.test(path) ||
        privateCodingInput(path) ||
        path
          .split('/')
          .some((p) => ['node_modules', 'dist', 'coverage', '__pycache__'].includes(p.toLowerCase())) ||
        (language === 'node' && !/\.[cm]?[tj]s$/u.test(path)),
    )
  )
    throw new Error('Choose an explicit test command')
  const prefix =
    language === 'node'
      ? 'node --test'
      : language === 'python'
        ? 'python3 -B -m unittest'
        : language === 'minitest'
          ? minitestRunner
          : rubyRunner
  const command = prefix + ' ' + files.join(' ')
  if (command.length > 2048 || !testSelection(command)) throw new Error('Use --test for this suite')
  return command
}
