// @vitest-environment node
import { mkdtemp, stat, readFile, rm, mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { it, expect } from 'vitest'
import { checkedPatch } from './patch'
import { codingDigest, type CodingFileEntry } from '../electron/coding-candidate-workspace'

it('exports exactly the reviewed bytes and modes, including new paths, without project Git settings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devflow-bundle-'))
  try {
    const blobs = new Map<string, Buffer>()
    function entry(path: string, value: string, mode = 0o644): CodingFileEntry {
      const bytes = Buffer.from(value),
        hash = codingDigest(bytes)
      blobs.set(hash, bytes)
      return { path, hash, size: bytes.length, mode }
    }
    const blob = async (h: string) => blobs.get(h)!
    const before = [
      entry('a old.txt', 'first\n'),
      entry('工具.sh', 'echo ok\n'),
      entry('gone', 'last'),
      entry('updated', 'a\n'),
    ]
    const after = [
      entry('工具.sh', 'echo ok\n', 0o755),
      entry('new file', 'last'),
      entry('updated', 'b'),
      entry('added/new.ts', 'export const answer = 42\n'),
    ]
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root })
    git('init', '--quiet', '-b', 'main')
    for (const item of before) await writeFile(join(root, item.path), await blob(item.hash))
    await mkdir(join(root, 'extras'))
    await writeFile(join(root, 'extras', 'not-reviewed.txt'), 'untouched')
    const patch = await checkedPatch(root, before, after, blob)
    expect(patch.toString()).not.toContain(root)
    expect(patch.toString()).not.toContain('not-reviewed')
    execFileSync('git', ['apply', '--check', '-'], { input: patch, cwd: root })
    execFileSync('git', ['apply', '-'], { input: patch, cwd: root })
    for (const item of after) {
      expect(codingDigest(await readFile(join(root, item.path)))).toBe(item.hash)
      expect((await stat(join(root, item.path))).mode & 0o111).toBe(item.mode & 0o111)
    }
    for (const old of ['a old.txt', 'gone'])
      await expect(stat(join(root, old))).rejects.toMatchObject({ code: 'ENOENT' })
    for (const path of ['.env.local', 'secrets/.ssh/file', '../out', '.git/config']) {
      await expect(checkedPatch(root, [], [entry(path, 'test')], blob)).rejects.toThrow()
    }
    await expect(checkedPatch(root, [], [entry('bad', 'a\0b')], blob)).rejects.toThrow()
    await expect(
      checkedPatch(root, [], [entry('new.txt', 'different')], async () => Buffer.from('wrong')),
    ).rejects.toThrow()
    await expect(
      checkedPatch(root, [], [entry('not-public', 'api_key=' + 'sk-' + 'q'.repeat(40))], blob),
    ).rejects.toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
