import { chromium } from '@playwright/test'
import type { ServiceBrowser } from '../apps/worker/src/runner/service-probe.ts'

/**
 * Browser checks for server-rendered pages only. A new browser receives no
 * service credentials, cookies, filesystem paths, expected values or scripts.
 * The two possible navigations are fulfilled from separate offline containers.
 */
export const runBrowserCheck: ServiceBrowser = async (probe, request, signal) => {
  const origin = 'https://acceptance.invalid'
  signal.throwIfAborted()
  const browser = await chromium.launch({ chromiumSandbox:true, env:{ PATH:process.env.PATH ?? '' }, timeout:15000 })
  const close = () => { void browser.close().catch(() => {}) }
  signal.addEventListener('abort', close, {once:true})
  try {
    signal.throwIfAborted()
    const page = await browser.newPage({ javaScriptEnabled:false, acceptDownloads:false, serviceWorkers:'block',
      permissions:[], viewport:{width:1160,height:760} })
    page.setDefaultTimeout(5000)
    let visits = 0
    let failure: unknown
    let invalid = false
    const forbidden = () => { invalid = true }
    page.on('popup', forbidden)
    page.on('download', forbidden)
    await page.context().route('**/*', async route => {
      const incoming = route.request()
      const url = new URL(incoming.url())
      const path = url.pathname + url.search
      const permitted = visits === 0 ? path === probe.path : visits === 1 && probe.form && url.pathname === probe.form.action
      if (!permitted || !incoming.isNavigationRequest() || incoming.frame() !== page.mainFrame() ||
          incoming.method() !== 'GET' || url.origin !== origin || url.username || url.password || path.length > 4096) {
        if (incoming.isNavigationRequest()) invalid = true
        await route.abort()
        return
      }
      visits++
      try {
        const html = await request(path)
        if (html === null) { invalid = true; await route.abort(); return }
        await route.fulfill({ status:200, contentType:'text/html; charset=utf-8', body:html, headers:{
          'content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; sandbox allow-forms",
          'cache-control':'no-store', 'x-content-type-options':'nosniff',
        } })
      } catch (error) {
        failure = error
        await route.abort().catch(() => {})
      }
    })
    try {
      await page.goto(origin + probe.path, { waitUntil:'domcontentloaded' })
      if (probe.form) {
        const { field, value, submit, action } = probe.form
        await page.getByTestId(field).fill(value)
        await Promise.all([
          page.waitForURL(url => url.origin === origin && url.pathname === action, {waitUntil:'domcontentloaded'}),
          page.getByTestId(submit).click(),
        ])
      }
      const result = page.getByTestId(probe.result)
      await result.waitFor({state:'visible'})
      const text = await result.innerText()
      if (invalid || visits !== (probe.form ? 2 : 1) || Buffer.byteLength(text) > 4096) return null
      return text
    } catch {
      signal.throwIfAborted()
      if (failure) throw failure
      if (!browser.isConnected()) throw new Error('Browser disconnected')
      return null
    }
  } finally {
    signal.removeEventListener('abort', close)
    await browser.close()
  }
}
