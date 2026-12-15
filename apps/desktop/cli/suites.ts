import { isMinitestLibraryFile, testSelection, suiteForLanguage } from '../electron/harness/extra-tests'
import { privateCodingInput } from '../electron/harness/input-policy'

export function suiteCommand(language: string, tracked: string[]) {
  const suite = suiteForLanguage(language)
  if (!suite) throw new Error('Use --test for this runner')
  const files = tracked
    .filter((p) => suite.pattern.test(p.trimEnd()) && !isMinitestLibraryFile(suite.runner, p))
    .sort()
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
  const command = suite.prefixes[0] + files.join(' ')
  if (command.length > 2048 || !testSelection(command)) throw new Error('Use --test for this suite')
  return command
}
