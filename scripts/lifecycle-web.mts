/** One disposable operator via the actual Next app and its session proxy.
 * Only the test owner, not the browser, receives fixture or model credentials. */
import assert from 'node:assert/strict'
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, expect, type Browser } from '@playwright/test'
import { createIsolatedNextBuild } from './e2e-next-build.mjs'
import { stopChild } from './disposable-team.mts'
import { executionRecord, parseExecutionJobRecord } from '../packages/shared/src/execution-job.ts'

export async function browserOrigin() {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  assert(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}

export async function openLifecycleWeb(input: {
  webAppUrl: string
  apiBaseUrl: string
  cookie: string
  projectId: string
}) {
  const { webAppUrl, apiBaseUrl, cookie, projectId } = input
  for (const url of [webAppUrl, apiBaseUrl]) assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/u)
  assert(cookie.startsWith('devflow_session='))
  const web = path.resolve('apps/web')
  const cli = createRequire(path.join(web, 'package.json')).resolve('next/dist/bin/next')
  const project = await createIsolatedNextBuild(web)
  let server: ChildProcess | undefined, browser: Browser | undefined
  async function close() {
    try {
      await browser?.close()
    } finally {
      try {
        if (server) await stopChild(server)
      } finally {
        await project.close()
      }
    }
  }
  try {
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      ...project.env,
      NEXT_TELEMETRY_DISABLED: '1',
      DEVFLOW_INTERNAL_API_BASE_URL: apiBaseUrl,
      DEVFLOW_WEB_APP_URL: webAppUrl,
      DEVFLOW_PUBLIC_API_BASE_URL: apiBaseUrl,
    }
    execFileSync(process.execPath, [cli, 'build'], {
      cwd: project.directory,
      env,
      timeout: 150000,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const output = path.join(project.directory, '.next')
    const app = path.join(output, 'standalone', '.tmp', path.basename(project.directory))
    await cp(path.join(output, 'static'), path.join(app, '.next/static'), { recursive: true })
    server = spawn(process.execPath, ['server.js'], {
      cwd: app,
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...env, PORT: new URL(webAppUrl).port, HOSTNAME: '127.0.0.1' },
    })
    for (let n = 0; n < 100; n++) {
      assert(server.exitCode === null && server.signalCode === null, 'Isolated Web stopped')
      if (
        await fetch(webAppUrl + '/health', { signal: AbortSignal.timeout(1200), redirect: 'error' })
          .then((r) => r.ok)
          .catch(() => false)
      )
        break
      await delay(160)
    }
    assert(server.exitCode === null && server.signalCode === null)
    browser = await chromium.launch()
    const context = await browser.newContext({ viewport: { width: 1440, height: 1060 } })
    await context.addCookies([
      { url: webAppUrl, httpOnly: true, name: 'devflow_session', value: cookie.slice('devflow_session='.length) },
    ])
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.name))
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const post = (route: string) =>
      page.waitForResponse((r) => r.url() === webAppUrl + route && r.request().method() === 'POST')
    const base = path.resolve('out/delivery-web')
    await mkdir(base, { recursive: true })
    const folder = await mkdtemp(path.join(base, 'service-'))
    const queue = page.getByRole('region', { name: '云端任务记录' })
    const panel = page.locator('section.studio-management-panel').filter({ has: queue })
    const verifyFit = async () => {
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Horizontal page overflow')
      assert(await queue.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'Horizontal queue overflow')
    }
    return {
      close,
      folder: path.relative(process.cwd(), folder),
      async dispatch(title: string, prompt: string, digest: string) {
        await page.goto(webAppUrl + '/?projectId=' + encodeURIComponent(projectId) + '&view=tasks')
        const region = page.getByRole('region', { name: '团队请求' })
        await region.getByLabel('团队请求标题').fill(title)
        await region.getByLabel('团队请求需求说明').fill(prompt)
        const [request] = await Promise.all([post('/api/work-requests'), button('创建团队请求').click()])
        assert.equal(request.status(), 201, 'Browser request creation')
        const workRequestId = executionRecord((await request.json()).workRequest).id
        assert(typeof workRequestId === 'string')
        await region.getByRole('link', { name: '云端执行队列' }).click()
        await expect(page.getByText('实时连接', { exact: true })).toBeVisible()
        await page.getByRole('combobox', { name: /执行器/ }).selectOption('native')
        await button('关联团队请求').click()
        await page.getByRole('combobox', { name: '团队请求' }).selectOption(workRequestId)
        const text = page.getByRole('textbox', { name: /任务说明/ })
        await expect(text).toHaveValue('')
        await button('填入请求正文').click()
        await expect(text).toHaveValue(prompt)
        await page.getByRole('spinbutton', { name: /最大尝试次数/ }).fill('1')
        await page.getByRole('textbox', { name: /验收计划摘要/ }).fill(digest)
        async function submit(status: number) {
          const [r] = await Promise.all([post('/api/worker/jobs'), button('派发任务').click()])
          assert.equal(r.status(), status, 'Queue submission')
          const value = await r.json()
          assert.equal(value.created, status === 201)
          const job = await parseExecutionJobRecord(value.job)
          assert.equal(job.projectId, projectId)
          assert.equal(job.workRequestId, workRequestId)
          return job
        }
        const job = await submit(201)
        assert.equal((await submit(200)).id, job.id)
        await expect(page.getByText(/已复用现有任务/)).toBeVisible()
        return job
      },
      async check(
        stage: 'first' | 'repeat' | 'incident',
        jobId: string,
        requestId: string,
        artifact: string,
        repairs: number,
      ) {
        await expect(page.getByRole('row').filter({ has: button(jobId) })).toContainText('completed')
        await button(jobId).click()
        const trace = queue.getByText(/执行追踪 · 第/)
        await trace.click()
        await expect(queue.getByRole('heading', { name: '模型路由记录' })).toBeVisible()
        for (const operation of ['获取容器', '检索记忆', '模型请求', '容器验证', '业务验收', '释放容器'])
          await expect(queue.getByText(operation, { exact: true }).first()).toBeVisible()
        await trace.click()
        const n = stage === 'incident' ? 7 : 5
        await expect(queue.getByRole('heading', { name: '独立验收通过 · ' + n + ' 项' })).toBeVisible()
        for (const text of [requestId, artifact, '单元', '接口', '浏览器'])
          await expect(queue.getByText(text, { exact: true }).first()).toBeVisible()
        await expect(queue.getByText(/第 \d+ 轮修复/)).toHaveCount(repairs)
        await expect(queue.getByText(/代码行覆盖/)).toBeVisible()
        if (stage === 'incident') await expect(queue.getByText(/已排除 · 停用 1/)).toBeVisible()
        if (stage !== 'first') {
          await queue.getByText('查看经验来源', { exact: true }).click()
          await expect(queue.getByText(/交付经验 [1-9]/)).toBeVisible()
        }
        await expect(button('停用这条经验')).toBeVisible()
        await expect(queue).not.toContainText('import sys')
        await expect(queue).not.toContainText('postal   desk')
        await verifyFit()
        await panel.screenshot({ path: path.join(folder, stage + '.png') })
        if (stage === 'incident') {
          await button('查看资源用量').click()
          await expect(page.getByRole('heading', { name: '项目资源用量' })).toBeVisible()
          await expect(page.getByRole('table', { name: '执行资源用量' }).getByRole('cell').nth(1)).toHaveAccessibleName(
            '3',
          )
          await page.setViewportSize({ width: 390, height: 844 })
          await verifyFit()
          const usage = page.getByRole('table', { name: '执行资源用量' })
          assert(
            await usage.evaluate((el) => el.parentElement!.scrollWidth <= el.parentElement!.clientWidth + 1),
            'Usage needs horizontal scrolling',
          )
          const member = await usage.getByRole('cell').first().boundingBox()
          assert(member && member.height < 96, 'Member ID should wrap within three lines')
          await panel.screenshot({ path: path.join(folder, 'mobile.png') })
          await page.setViewportSize({ width: 1440, height: 1060 })
        }
        assert.deepEqual(errors, [])
      },
      async review(job: string, action: 'quarantine' | 'restore', revision: number) {
        const name = action === 'quarantine' ? '停用这条经验' : '恢复这条经验'
        const [r] = await Promise.all([post('/api/worker/jobs/' + job + '/lesson'), button(name).click()])
        assert.equal(r.status(), 200)
        const state = await r.json()
        assert.equal(state.quarantined, action === 'quarantine')
        assert.equal(state.revision, revision)
        await expect(button(action === 'quarantine' ? '恢复这条经验' : '停用这条经验')).toBeVisible()
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
