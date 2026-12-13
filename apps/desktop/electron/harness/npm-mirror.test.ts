// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { createNpmMirror } from './npm-mirror'

it('serves only package metadata and tarballs without forwarding caller secrets or redirects', async () => {
  const upstream = vi.fn(async (_url: string, _init: RequestInit) => new Response('public', {
    headers: { 'Set-Cookie': 'should-not-be-forwarded' },
  }))
  const mirror = await createNpmMirror(upstream)
  try {
    const result = await fetch(mirror.url + '@scope%2fpkg', { headers: { authorization: 'private' } })
    expect(await result.text()).toBe('public')
    expect(result.headers.has('set-cookie')).toBe(false)
    expect(upstream).toHaveBeenCalledWith('https://registry.npmjs.org/@scope%2fpkg', expect.objectContaining({ redirect: 'error' }))
    expect(JSON.stringify(upstream.mock.calls)).not.toContain('private')
    expect((await fetch(mirror.url + '@scope/pkg/-/pkg-1.0.0.tgz')).ok).toBe(true)
    for (const path of ['//other.test/pkg', 'pkg?data=private', 'pkg/%2fother', '-/whoami', 'https://other.test']) {
      expect((await fetch(mirror.url + path)).ok).toBe(false)
    }
    expect((await fetch(mirror.url + 'pkg', { method: 'POST' })).ok).toBe(false)
    expect((await fetch(new URL('/pkg', mirror.url))).ok).toBe(false)
    expect(upstream).toHaveBeenCalledTimes(2)
  } finally {
    mirror.close()
  }
  await expect(fetch(mirror.url + 'pkg')).rejects.toThrow()
})
