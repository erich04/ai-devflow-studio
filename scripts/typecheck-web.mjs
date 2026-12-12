import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { createIsolatedNextBuild } from './e2e-next-build.mjs'

// pnpm runs this script in apps/web. Preserve Next's generated route and page
// checks while leaving a concurrent dev server or production build alone.
const web = process.cwd()
const cli = createRequire(path.join(web, 'package.json')).resolve('next/dist/bin/next')
const project = await createIsolatedNextBuild(web)
try {
  const result = spawnSync(process.execPath, [cli, 'build'], {
    cwd: project.directory,
    env: { ...process.env, ...project.env },
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  await project.close()
}
