// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { createNpmMirror } from './npm-mirror'

it('routes the verified registry tarball back through this same mirror without changing integrity', async () => {
  const tar = 'is-number/-/is-number-7.0.0.tgz'
  const npm = 'https://registry.npmjs.org/'
  const metadata = { versions: { '7.0.0': {
    dist: { tarball: npm + tar, integrity: 'sha512-test' }, description: npm + 'keep',
  } } }
  const upstream = vi.fn(async (url: string) => new Response(url.endsWith('.tgz') ? 'tar' : JSON.stringify(metadata)))
  const mirror = await createNpmMirror(upstream)
  try {
    const result = await (await fetch(mirror.url + 'is-number')).json()
    expect(result.versions['7.0.0']).toEqual({
      dist: { tarball: mirror.url + tar, integrity: 'sha512-test' }, description: npm + 'keep',
    })
    expect(await (await fetch(result.versions['7.0.0'].dist.tarball)).text()).toBe('tar')
    expect(upstream.mock.calls[1]?.[0]).toBe(npm + tar)
  } finally { mirror.close() }
})

it('serves only package metadata and tarballs without forwarding caller secrets or redirects', async () => {
  const upstream = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"name":"public"}', {
    headers: { 'Set-Cookie': 'should-not-be-forwarded' },
  }))
  const mirror = await createNpmMirror(upstream)
  try {
    const result = await fetch(mirror.url + '@scope%2fpkg', { headers: { authorization: 'private' } })
    expect(await result.json()).toEqual({ name: 'public' })
    expect(result.headers.has('set-cookie')).toBe(false)
    expect(upstream).toHaveBeenCalledWith('https://registry.npmjs.org/@scope%2fpkg', expect.objectContaining({ redirect: 'error' }))
    expect(JSON.stringify(upstream.mock.calls)).not.toContain('private')
    expect((await fetch(mirror.url + '@scope/pkg/-/pkg-1.0.0.tgz')).ok).toBe(true)
    for (const path of ['//other.test/pkg', 'pkg?data=private', 'pkg/%2fother', '-/whoami', 'https://other.test']) {
      expect((await fetch(mirror.url + path)).ok).toBe(false)
    }
    expect((await fetch(mirror.url + 'pkg', { method: 'POST' })).ok).toBe(false)
    expect((await fetch(new URL('/pkg', mirror.url))).ok).toBe(false)
    expect((await fetch(mirror.url + 'pnpm/9.15.0')).ok).toBe(true)
    expect(upstream).toHaveBeenCalledTimes(3)
  } finally {
    mirror.close()
  }
  await expect(fetch(mirror.url + 'pkg')).rejects.toThrow()
})
