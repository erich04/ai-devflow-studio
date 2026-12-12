import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import path from 'node:path'

/** Next rewrites tsconfig and route declarations even with a private distDir.
 * Give each server a small source snapshot at the same depth as apps/web,
 * sharing installed dependencies but never writing to the operator checkout.
 */
export async function createIsolatedNextBuild(webDir) {
  const parent = path.resolve(webDir, '../../.tmp')
  await mkdir(parent, { recursive: true })
  const directory = await mkdtemp(path.join(parent, 'next-e2e-'))
  const close = () => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
  try {
    const sources = new Set(['app', 'src', 'public', 'pages', 'middleware.ts', 'instrumentation.ts',
      'next-env.d.ts', 'next.config.ts', 'tsconfig.json', 'package.json'])
    for (const name of await readdir(webDir)) {
      if (sources.has(name)) await cp(path.join(webDir, name), path.join(directory, name), { recursive: true })
    }
    await symlink(path.resolve(webDir, 'node_modules'), path.join(directory, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    return { directory, env: { DEVFLOW_NEXT_DIST_DIR: '.next', DEVFLOW_E2E_NEXT_DIST_DIR: '' }, close }
  } catch (error) {
    await close()
    throw error
  }
}
