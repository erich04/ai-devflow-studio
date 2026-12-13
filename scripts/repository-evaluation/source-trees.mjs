import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Verify the production sources at both pinned revisions before starting or resuming.
export function verifiedTrees({ repository, sources, oldSha, newSha }) {
  const trees = {}
  for (const [variant, commit] of [
    ['old', oldSha],
    ['current', newSha],
  ]) {
    if (!/^[a-f0-9]{40}$/u.test(commit)) throw Error('Expected immutable Git revision')
    const git = (...args) => execFileSync('git', args, { cwd: repository, maxBuffer: 48 * 1024 * 1024 })
    trees[variant] = git('rev-parse', commit + '^{tree}')
      .toString()
      .trim()
    // Check the runtime and the launcher rather than assuming the running archive matches HEAD.
    const paths = git(
      'ls-tree',
      '-r',
      '-z',
      commit,
      'apps/desktop/electron',
      'packages',
      'scripts',
      'package.json',
      'pnpm-lock.yaml',
    )
      .toString()
      .split('\0')
      .filter(Boolean)
    for (const item of paths) {
      const [meta, relative] = item.split('\t')
      if (!/\.(ts|js|mts|mjs|cjs|json|yaml|sql)$/u.test(relative)) continue
      const data = readFileSync(join(sources[variant], relative))
      const blob = createHash('sha1')
        .update('blob ' + data.length + '\0')
        .update(data)
        .digest('hex')
      if (meta.split(' ')[2] !== blob) throw Error('Archive differs from frozen tree: ' + relative)
    }
  }
  return trees
}
