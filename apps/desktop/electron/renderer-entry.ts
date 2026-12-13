export type DesktopRendererEntry =
  | { kind: 'development_url'; url: string }
  | { kind: 'file' }

export function resolveDesktopRendererEntry(input: {
  isPackaged: boolean
  developmentServerUrl: string | undefined
}): DesktopRendererEntry {
  if (!input.isPackaged && input.developmentServerUrl) {
    const url = webLink(input.developmentServerUrl)
    if (!url || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
      throw new Error('Use a loopback HTTP server for the desktop renderer')
    }
    return { kind: 'development_url', url: url.href }
  }

  return { kind: 'file' }
}

function webLink(value: string) {
  if (value.length > 4096 || /[\p{Cc}\\]/u.test(value) || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return
  return url
}

export function confirmableLink(value: string) {
  return webLink(value)?.href
}

export function rendererPolicy(development: boolean) {
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    development ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
    development ? "connect-src 'self' ws://127.0.0.1:* ws://localhost:* ws://[::1]:*" : "connect-src 'none'",
  ].join('; ') + ';'
}
