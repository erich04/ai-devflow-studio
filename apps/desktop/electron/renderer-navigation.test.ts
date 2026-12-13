import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { expect, it, vi } from 'vitest'
import { protectRenderer } from './renderer-navigation'

it('keeps the privileged window on its own document and confirms each external web link', async () => {
  const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() })
  const confirm = vi.fn(async () => false)
  const open = vi.fn(async () => {})
  const window = { webContents: contents, isDestroyed: () => false }
  protectRenderer(window as unknown as BrowserWindow, confirm, open)
  const stop = vi.fn()
  for (const event of ['will-redirect', 'will-frame-navigate', 'will-navigate', 'will-attach-webview']) {
    contents.emit(event, { preventDefault: stop })
  }
  expect(stop).toHaveBeenCalledTimes(4)
  const handle = contents.setWindowOpenHandler.mock.calls[0]![0]
  expect(handle({ url: 'file:///index.html' })).toEqual({ action: 'deny' })
  expect(confirm).not.toHaveBeenCalled()
  const link = { url: 'https://example.org/docs' }
  expect(handle(link)).toEqual({ action: 'deny' })
  handle(link)
  expect(confirm).toHaveBeenCalledTimes(1)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(open).not.toHaveBeenCalled()
  confirm.mockResolvedValue(true)
  handle(link)
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith(link.url))
  handle(link)
  window.isDestroyed = () => true
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(open).toHaveBeenCalledTimes(1)
})
