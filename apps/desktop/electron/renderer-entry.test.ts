import { describe, expect, it } from 'vitest'
import { resolveDesktopRendererEntry, confirmableLink, rendererPolicy } from './renderer-entry'

describe('Desktop renderer entry', () => {
  it('allows only loopback development entries, and distinct HTTP links after confirmation', () => {
    const entry = (developmentServerUrl: string) => resolveDesktopRendererEntry({ isPackaged: false, developmentServerUrl })
    expect(entry('http://127.0.0.1:5173/')).toEqual({ kind: 'development_url', url: 'http://127.0.0.1:5173/' })
    for (const url of ['https://example.org/', 'file:///index.html', 'http://user@localhost:5173']) {
      expect(() => entry(url)).toThrow(/loopback/)
    }
    expect(confirmableLink('https://example.org/docs')).toBe('https://example.org/docs')
    for (const url of ['file:///index.html', 'app:launch', 'https://user@example.org', 'invalid']) {
      expect(confirmableLink(url)).toBeUndefined()
    }
    expect(rendererPolicy(false)).toContain("script-src 'self';")
    expect(rendererPolicy(false)).toContain("connect-src 'none';")
    expect(rendererPolicy(false)).not.toContain('unsafe-eval')
    expect(rendererPolicy(true)).toContain('ws://127.0.0.1:*')
  })

  it('ignores the development server environment variable in a packaged application', () => {
    expect(
      resolveDesktopRendererEntry({
        isPackaged: true,
        developmentServerUrl: 'http://127.0.0.1:5173/hostile',
      }),
    ).toEqual({ kind: 'file' })
  })
})
