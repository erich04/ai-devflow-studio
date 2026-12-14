/** Two synthetic signed sessions. A fresh non-superuser database, local API and disposable Next server. */
import { chromium, expect } from '@playwright/test'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import { createSessionCookie } from '../apps/api/src/auth/session-cookie.ts'
import { createTeamApiServer } from '../apps/api/src/server.ts'
import { seedDemoTeamData } from '../apps/api/src/db/seed-demo.ts'
import { tenantDatabase } from '../apps/api/src/db/tenant-context.ts'
import { createPostgresTeamRepository } from '../apps/api/src/repositories/postgres-team-repository.ts'
import { withDatabase, secret, stopChild } from './disposable-team.mts'
import { createIsolatedNextBuild } from './e2e-next-build.mjs'

const webDir = path.resolve(import.meta.dirname, '../apps/web')
const cli = createRequire(path.join(webDir, 'package.json')).resolve('next/dist/bin/next')
async function availablePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('No port')
  await new Promise<void>((r) => server.close(() => r()))
  return addr.port
}

await withDatabase(async ({ db }) => {
  const protectedTables = await db.query<{ relname: string }>(
    `SELECT relname FROM pg_class
     WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r'
     AND relrowsecurity AND relforcerowsecurity`,
  )
  expect(protectedTables.map((entry) => entry.relname)).toContain('run_collaboration_entries')
  console.log('Tables with forced row security:', protectedTables.length)
  const fixture = tenantDatabase(db, 'org-demo')
  await seedDemoTeamData(fixture)
  const revoke = "DELETE FROM project_members WHERE user_id='u-wang' AND project_id='p-payments'"
  await fixture.query(revoke)
  const build = await createIsolatedNextBuild(webDir)
  const port = await availablePort(),
    web = 'http://127.0.0.1:' + port,
    sessionSecret = secret()
  const api = createTeamApiServer({
    repository: createPostgresTeamRepository(db),
    sessionSecret,
    webAppUrl: web,
    eventStreamKeepaliveMs: 800,
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const apiUrl = 'http://127.0.0.1:' + (api.address() as { port: number }).port
  const next = spawn(process.execPath, [cli, 'dev', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: build.directory,
    env: {
      ...build.env,
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      NEXT_TELEMETRY_DISABLED: '1',
      DEVFLOW_INTERNAL_API_BASE_URL: apiUrl,
      DEVFLOW_API_BASE_URL: apiUrl,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    await expect
      .poll(
        async () =>
          fetch(web + '/health')
            .then((response) => response.ok)
            .catch(() => false),
        { timeout: 60000 },
      )
      .toBe(true)
    browser = await chromium.launch()
    const errors: string[] = []
    const actor = async (id: string, width: number) => {
      const context = await browser!.newContext({
        viewport: { width, height: 920 },
        timezoneId: 'America/Chicago',
      })
      const header = createSessionCookie(
        { authAccountId: 'acct-demo-' + id, organizationId: 'org-demo' },
        sessionSecret,
      ).split(';')[0]!
      await context.addCookies([
        {
          name: 'devflow_session',
          url: web,
          value: header.slice(header.indexOf('=') + 1),
          httpOnly: true,
          sameSite: 'Lax',
        },
      ])
      const page = await context.newPage()
      page.on('pageerror', (error) => errors.push(error.name))
      await page.goto(web + '/?projectId=p-payments&runId=run-health-001', {
        waitUntil: 'domcontentloaded',
        timeout: 90000,
      })
      const room = page.getByRole('region', { name: '团队跟进' })
      await expect(room.getByText(/实时连接/)).toBeVisible({ timeout: 30000 })
      await expect(room.getByRole('button', { name: '我来跟进' })).toBeVisible()
      return { page, room }
    }
    const first = await actor('u-yu', 1280)
    const second = await actor('u-ling', 390)
    const draft = second.room.getByLabel('协作记录')
    await draft.fill('我来核对失败的用例。')
    await first.room.getByRole('button', { name: '我来跟进' }).click()
    await expect(second.room.getByText('Yu 正在跟进')).toBeVisible({ timeout: 6000 })
    await expect(draft).toHaveValue('我来核对失败的用例。')
    // Refresh just this room. A new recipient must be selectable even
    // when the original page has never seen that membership or name.
    const picker = first.room.getByLabel('交接给')
    const candidate = picker.locator('option[value="u-wang"]')
    await expect(candidate).toHaveCount(0)
    await fixture.query("UPDATE users SET name='新加入的成员' WHERE id='u-wang'")
    await fixture.query(
      "INSERT INTO project_members (project_id, user_id, role) VALUES ('p-payments', 'u-wang', 'member')",
    )
    await first.room.getByRole('button', { name: '刷新记录' }).click()
    await expect(candidate).toHaveText('新加入的成员')
    await picker.selectOption('u-wang')
    await fixture.query(revoke)
    await first.room.getByRole('button', { name: '刷新记录' }).click()
    await expect(candidate).toHaveCount(0)
    await expect(picker).toHaveValue('')
    await picker.selectOption('u-ling')
    await first.room.getByLabel('协作记录').fill('已复现超时。请用两个并发请求确认旧响应无法覆盖新结果。')
    await first.room.getByRole('button', { name: '交接', exact: true }).click()
    await expect(second.room.getByText('Ling 正在跟进')).toBeVisible({ timeout: 6000 })
    await second.room.getByRole('button', { name: '添加记录' }).click()
    await expect(first.room.getByText('我来核对失败的用例。')).toBeVisible({ timeout: 6000 })
    for (const [label, client] of [
      ['wide', first],
      ['mobile', second],
    ] as const) {
      expect(
        await client.room.evaluate((element) => element.scrollWidth - element.clientWidth),
      ).toBeLessThanOrEqual(1)
      if (process.env.DEVFLOW_COLLABORATION_OUTPUT) {
        await mkdir(process.env.DEVFLOW_COLLABORATION_OUTPUT, { recursive: true })
        await client.room.screenshot({
          style: 'nextjs-portal { display:none !important }',
          path: path.join(process.env.DEVFLOW_COLLABORATION_OUTPUT, label + '.png'),
        })
      }
    }
    await first.page.reload({ waitUntil: 'domcontentloaded' })
    await expect(first.room.getByText('Ling 正在跟进')).toBeVisible({ timeout: 15000 })
    await fixture.query("DELETE FROM project_members WHERE user_id='u-yu' AND project_id='p-payments'")
    await first.room.getByRole('button', { name: '刷新记录' }).click()
    await expect(first.room.getByText(/无法读取协作记录/)).toBeVisible()
    await expect(first.room.getByLabel('协作记录')).toHaveCount(0)
    await second.room.getByRole('button', { name: '结束跟进' }).click()
    await expect(second.room.getByText('等待成员跟进')).toBeVisible()
    const records = await fixture.query<{ operation: string }>(
      'SELECT operation FROM run_collaboration_entries ORDER BY version',
    )
    expect(records.map((item) => item.operation)).toEqual(['claim', 'handoff', 'note', 'release'])
    expect(errors).toEqual([])
    console.log(
      'Verified two concurrent browsers, live recipient refresh, handoff, draft retention, reload, revocation and release.',
    )
  } finally {
    await browser?.close()
    await stopChild(next)
    api.closeAllConnections()
    await new Promise<void>((resolve) => api.close(() => resolve()))
    await build.close()
  }
})
