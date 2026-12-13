import type { BrowserWindow } from 'electron'
import { confirmableLink } from './renderer-entry.js'

export function protectRenderer(
  window: BrowserWindow,
  confirmOpen: (url: string) => Promise<boolean>,
  openExternal: (url: string) => Promise<void>,
) {
  const contents = window.webContents
  const deny = (event: { preventDefault(): void }) => event.preventDefault()
  contents.on('will-navigate', deny)
  contents.on('will-frame-navigate', deny)
  contents.on('will-redirect', deny)
  contents.on('will-attach-webview', deny)
  let pending = false
  contents.setWindowOpenHandler(({ url }) => {
    const link = confirmableLink(url)
    if (link && !pending && !window.isDestroyed()) {
      pending = true
      void confirmOpen(link)
        .then(allowed => allowed && !window.isDestroyed() ? openExternal(link) : undefined)
        .catch(() => undefined)
        .finally(() => { pending = false })
    }
    return { action: 'deny' }
  })
}
