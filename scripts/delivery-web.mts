/** Production Web, same-origin proxy and real queue. Authentication is a
 * signed, disposable operator session for the synthetic Labels organization. */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { chromium, expect } from '@playwright/test'
import { DEVFLOW_TRACE_HEADER, isValidTraceId } from '../packages/shared/src/distributed-trace.ts'

export async function openDeliveryWeb(input: { webUrl: string; cookie: string; projectId: string }) {
  assert.match(input.webUrl, /^http:\/\/127\.0\.0\.1:\d+$/u)
  assert(input.cookie.startsWith('devflow_session='))
  const browser = await chromium.launch()
  const errors: string[] = []
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1060 } })
    await context.addCookies([{ url: input.webUrl, httpOnly: true, name: 'devflow_session', value: input.cookie.slice('devflow_session='.length) }])
    const page = await context.newPage()
    page.setDefaultTimeout(12_000)
    page.on('pageerror', error => errors.push(error.name))
    const posts: number[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && request.url() === input.webUrl + '/api/worker/jobs') posts.push(1)
    })
    await page.goto(input.webUrl + '/?projectId=' + encodeURIComponent(input.projectId) + '&view=settings&section=queue')
    await expect(page.getByRole('heading', { name: '云端执行队列 · Labels' })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('实时连接', { exact: true })).toBeVisible({ timeout: 15_000 })
    const submit = page.getByRole('button', { name: '派发任务', exact: true })
    const row = (id: string) => page.getByRole('row').filter({ has: page.getByRole('button', { name: id, exact: true }) })
    async function send(status: number) {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === input.webUrl + '/api/worker/jobs' && r.request().method() === 'POST', { timeout: 12000 }),
        submit.click(),
      ])
      assert.equal(response.status(), status, 'Queue submission via Web')
      assert(isValidTraceId(await response.headerValue(DEVFLOW_TRACE_HEADER)))
      const body = await response.json()
      assert.equal(body.created, status === 201)
      assert.equal(body.job.projectId, input.projectId)
      assert.equal(typeof body.job.id, 'string')
      await expect(page.getByText(status === 201 ? /已创建任务/ : /已复用现有任务/)).toBeVisible()
      return body.job.id as string
    }
    return {
      async dispatch(prompt: string, digest: string) {
        await page.getByRole('combobox', { name: /执行器/ }).selectOption('native')
        await page.getByRole('spinbutton', { name: /最大尝试次数/ }).fill('1')
        await page.getByRole('textbox', { name: /任务说明/ }).fill(prompt)
        const plan = page.getByRole('textbox', { name: /验收计划摘要/ })
        await plan.fill('invalid')
        await submit.click()
        await expect(page.getByText(/独立验收需要 Docker/)).toBeVisible()
        assert.equal(posts.length, 0)
        await plan.fill(digest)
        const job = await send(201)
        assert.equal(await send(200), job)
        assert.equal(posts.length, 2)
        await expect(row(job)).toHaveCount(1)
        await expect(row(job)).toContainText('queued')
        return job
      },
      async verify(job: string, artifact: string) {
        // SSE must move the row to completed before any manual refresh.
        await expect(row(job)).toContainText('completed', { timeout: 20_000 })
        await page.getByRole('button', { name: job, exact: true }).click()
        const heading = page.getByRole('heading', { name: '独立验收通过 · 3 项' })
        await expect(heading).toBeVisible()
        await expect(page.getByText('已复现并修复', { exact: true })).toHaveCount(2)
        await expect(page.getByText('AC3.1', { exact: true })).toBeVisible()
        await expect(page.getByText('回归通过', { exact: true })).toBeVisible()
        await expect(page.getByText(artifact, { exact: true })).toBeVisible()
        await expect(page.locator('body')).not.toContainText('private-label')
        await expect(page.locator('body')).not.toContainText('import sys')
        await expect(page.locator('body')).not.toContainText('Empty label')
        const parent = path.resolve('out/delivery-web')
        await mkdir(parent, { recursive: true })
        const folder = await mkdtemp(path.join(parent, 'run-'))
        const panel = page.locator('section.studio-management-panel').filter({ has: heading })
        await panel.screenshot({ path: path.join(folder, 'desktop.png') })
        await page.setViewportSize({ width: 390, height: 844 })
        await page.reload()
        await expect(row(job)).toContainText('completed')
        await page.getByRole('button', { name: job, exact: true }).click()
        await expect(heading).toBeVisible()
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Queue overflows the mobile viewport')
        const region = page.getByRole('region', { name: '云端任务记录' })
        const assertFits = async () => {
          const queue = await region.boundingBox()
          const bounds = await page.getByRole('button', { name: job, exact: true }).boundingBox()
          assert(queue && bounds && bounds.height <= 68, 'The job ID should wrap to at most three lines')
          assert(await region.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'The queue should not require sideways scrolling')
          const receipt = await region.getByText(artifact, { exact: true }).boundingBox()
          assert(receipt && receipt.x >= queue.x && receipt.x + receipt.width <= queue.x + queue.width, 'Receipt should fit the queue')
        }
        await assertFits()
        await panel.screenshot({ path: path.join(folder, 'mobile.png') })
        await page.setViewportSize({ width: 820, height: 1024 })
        await assertFits()
        assert.deepEqual(errors, [])
        return { sse: true, duplicateSuppressed: true, mobileReload: true, screenshots: path.relative(process.cwd(), folder) }
      },
      close: () => browser.close(),
    }
  } catch (error) { await browser.close(); throw error }
}
