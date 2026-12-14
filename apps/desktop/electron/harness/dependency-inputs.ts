// Match basenames, not "lock" anywhere in a path. In particular a
// no-install Python job must be able to change clock.py and test_clock.py.
const lock =
  /^(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|uv\.lock|poetry\.lock|Pipfile\.lock|pdm\.lock|pylock(?:\.[\w-]+)?\.toml|Gemfile\.lock|gems\.locked|Cargo\.lock|go\.sum)$/iu
const manifest =
  /^(?:package\.json|pyproject\.toml|(?:requirements|constraints)(?:[-_.][\w.-]+)?\.(?:txt|in)|Pipfile|setup\.(?:py|cfg)|Gemfile|gems\.rb|.+\.gemspec|Cargo\.toml|go\.mod)$/iu
const configuration =
  /^(?:\.npmrc|pnpm-workspace\.yaml|\.pnpmfile\.cjs|\.yarnrc(?:\.yml)?|\.node-version|\.nvmrc|\.python-version|\.ruby-version)$/iu

export function dependencyInput(path: string) {
  const leaf = path.split('/').at(-1)!
  if (lock.test(leaf)) return 'locks'
  if (manifest.test(leaf) || /(?:^|\/)(?:constraints|requirements)\/[^/]+\.(?:in|txt)$/iu.test(path))
    return 'manifests'
  if (configuration.test(leaf) || /(?:^|\/)\.bundle\/config$/u.test(path)) return 'configuration'
}
