// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { createIsolatedNextBuild } from './e2e-next-build.mjs'

it('isolates the Next project including routes and tsconfig, even if a second suite starts after generation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'next-build-isolation-'))
  const web = path.join(root, 'apps/web')
  try {
    await mkdir(path.join(web, 'app'), {recursive:true})
    await mkdir(path.join(web, 'node_modules'))
    await writeFile(path.join(web, 'node_modules/owned'), 'kept')
    await writeFile(path.join(web, 'app/page.tsx'), 'export default function Page() {}')
    for (const file of ['tsconfig.json','package.json','next.config.ts','next-env.d.ts']) await writeFile(path.join(web,file), '{}')
    await writeFile(path.join(web, '.env.local'), 'PRIVATE=local')
    const first = await createIsolatedNextBuild(web)
    expect(first.directory).toBeDefined()
    for (const file of ['tsconfig.json','next-env.d.ts']) await writeFile(path.join(first.directory,file), 'generated')
    const second = await createIsolatedNextBuild(web)
    expect(first.directory).not.toBe(second.directory)
    expect(await readFile(path.join(second.directory,'tsconfig.json'), 'utf8')).toBe('{}')
    expect(await readFile(path.join(second.directory,'app/page.tsx'), 'utf8')).toContain('Page')
    await expect(readFile(path.join(second.directory,'.env.local'))).rejects.toThrow()
    await writeFile(path.join(web, 'next-env.d.ts'), 'independent edit')
    await first.close()
    await expect(readFile(path.join(first.directory,'tsconfig.json'))).rejects.toThrow()
    expect(await readFile(path.join(second.directory,'node_modules/owned'), 'utf8')).toBe('kept')
    await second.close()
    expect(await readFile(path.join(web,'node_modules/owned'), 'utf8')).toBe('kept')
    expect(await readFile(path.join(web, 'next-env.d.ts'), 'utf8')).toBe('independent edit')
    expect(await readFile(path.join(web, 'tsconfig.json'), 'utf8')).toBe('{}')
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('keeps a failed Next typecheck away from production output and propagates its exit status', async () => {
  const { spawnSync } = await import('node:child_process')
  const { readdir } = await import('node:fs/promises')
  const root = await mkdtemp(path.join(os.tmpdir(), 'next-typecheck-'))
  const web = path.join(root, 'apps/web')
  try {
    await mkdir(path.join(web, '.next'), { recursive: true })
    await mkdir(path.join(web, 'features'))
    await mkdir(path.join(web, 'node_modules/next/dist/bin'), { recursive: true })
    await writeFile(path.join(web, 'package.json'), '{}')
    await writeFile(path.join(web, 'features/.env.local'), 'PRIVATE=local')
    await writeFile(path.join(web, 'features/helper.ts'), 'export const answer = 42')
    await writeFile(path.join(web, '.next/BUILD_ID'), 'production')
    await writeFile(path.join(web, 'node_modules/next/dist/bin/next'), [
      "const fs = require('node:fs')",
      "if (process.argv[2] !== 'build' || process.env.DEVFLOW_NEXT_DIST_DIR !== '.next') process.exit(2)",
      "if (!fs.existsSync('features/helper.ts') || fs.existsSync('.next/BUILD_ID')) process.exit(3)",
      "if (fs.existsSync('features/.env.local')) process.exit(4)",
      "fs.mkdirSync('.next')",
      "fs.writeFileSync('.next/BUILD_ID','failed-check')",
      'process.exit(7)',
    ].join('\n'))
    const check = spawnSync(process.execPath, [path.resolve('scripts/typecheck-web.mjs')], {
      cwd: web, env: { ...process.env, DEVFLOW_NEXT_DIST_DIR: 'operator' }, encoding: 'utf8',
    })
    expect(check.status, check.stderr).toBe(7)
    expect(await readFile(path.join(web, '.next/BUILD_ID'), 'utf8')).toBe('production')
    expect(await readdir(path.join(root, '.tmp'))).toEqual([])
  } finally { await rm(root, { recursive: true, force: true }) }
})
