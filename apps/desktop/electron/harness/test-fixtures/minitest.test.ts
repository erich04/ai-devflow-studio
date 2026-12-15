// @vitest-environment node
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { snapshotCodingTree } from '../../coding-candidate-workspace'
import { installMinitestFixture } from './minitest'

it.runIf(process.platform !== 'win32')(
  'stages regular runtime files even for a linked system Minitest install',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'devflow-minitest-'))
    try {
      const lib = join(root, 'lib')
      const repo = join(root, 'checkout')
      const shared = join(root, 'shared')
      for (const dir of [shared, join(lib, 'hoe'), join(lib, 'minitest')]) await mkdir(dir, { recursive: true })
      for (const file of ['minitest.rb', 'minitest/test.rb', 'hoe/minitest.rb']) {
        const target = join(shared, file.replace('/', '-'))
        await writeFile(target, '# library fixture\n')
        await symlink(target, join(lib, file))
      }
      await installMinitestFixture(repo, lib)
      const manifest = await snapshotCodingTree(repo, [])
      expect(manifest.files.map((file) => file.path).sort()).toEqual([
        'vendor/minitest/lib/minitest.rb',
        'vendor/minitest/lib/minitest/test.rb',
      ])
      await symlink(join(shared, 'minitest.rb'), join(repo, 'other.rb'))
      await expect(snapshotCodingTree(repo, [])).rejects.toThrow('Unsupported coding file: other.rb')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
