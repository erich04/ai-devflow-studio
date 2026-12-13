import { describe, expect, it, vi } from 'vitest'
import { isolatedE2eEnv, isolatedElectronEnv, resolveE2eRuntime } from './e2e-runtime.mjs'

describe('E2E runtime isolation', () => {
  it('starts the demo from explicit settings and keeps operator credentials out of child processes', () => {
    const inherited = {
      Path: 'bin', SystemRoot: 'windows', TMPDIR: 'test-tmp', CI: 'true', PLAYWRIGHT_BROWSERS_PATH: 'browsers',
      DEVFLOW_CAPTURE_DOC_SCREENSHOTS: '1', COREPACK_HOME: 'tools',
      DEVFLOW_DATABASE_URL: 'postgres://prod', DATABASE_URL: 'postgres://old', PgUser: 'other',
      DEVFLOW_E2E_SESSION_SECRET: 'old', DEVFLOW_SESSION_SECRET: 'production', DEVFLOW_WORKER_SIGNING_SECRET: 'key',
      DEVFLOW_DEPLOYMENT_PROFILE: 'pilot', DEVFLOW_LOCAL_AUTH_ENABLED: 'true',
      GITHUB_OAUTH_CLIENT_SECRET: 'secret', HINDSIGHT_ENDPOINT: 'internal', DEEPSEEK_API_KEY: 'example',
      NEXT_PUBLIC_DEVFLOW_API_URL: 'external', NODE_OPTIONS: '--env-file=.env', SOME_NEW_SECRET: 'private',
    }
    expect(isolatedE2eEnv(inherited, { DEVFLOW_SESSION_SECRET: 'ephemeral', PORT: '5000' })).toEqual({
      Path: 'bin', SystemRoot: 'windows', TMPDIR: 'test-tmp', CI: 'true', PLAYWRIGHT_BROWSERS_PATH: 'browsers',
      DEVFLOW_CAPTURE_DOC_SCREENSHOTS: '1', COREPACK_HOME: 'tools', DEVFLOW_SESSION_SECRET: 'ephemeral', PORT: '5000',
    })
    expect(inherited.DEVFLOW_SESSION_SECRET).toBe('production')
  })

  it('preserves the virtual display session only for Electron, without inheriting app secrets', () => {
    const session = { DISPLAY: ':99', XAUTHORITY: 'temporary-xauth', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/test-bus' }
    const inherited = { ...session, DEEPSEEK_API_KEY: 'private', NODE_OPTIONS: '--env-file=.env', DEVFLOW_USER_DATA_DIR: 'old' }
    expect(isolatedElectronEnv(inherited, { DEVFLOW_USER_DATA_DIR: 'fixture' }))
      .toEqual({ ...session, DEVFLOW_USER_DATA_DIR: 'fixture' })
    expect(isolatedE2eEnv(inherited, {})).toEqual({ DISPLAY: ':99' })
  })

  it('uses one explicit private port block when requested', async () => {
    const choosePortBase = vi.fn(async () => 49000)

    await expect(
      resolveE2eRuntime({ DEVFLOW_E2E_PORT_BASE: '47000' }, choosePortBase),
    ).resolves.toEqual({
      apiPort: 47000,
      webPort: 47001,
      desktopPort: 47002,
      apiUrl: 'http://127.0.0.1:47000',
      webUrl: 'http://127.0.0.1:47001',
      desktopUrl: 'http://127.0.0.1:47002',
    })
    expect(choosePortBase).not.toHaveBeenCalled()
  })

  it('allocates an isolated port block by default', async () => {
    const choosePortBase = vi.fn(async () => 48000)

    const runtime = await resolveE2eRuntime({}, choosePortBase)

    expect(choosePortBase).toHaveBeenCalledOnce()
    expect(runtime).toMatchObject({
      apiPort: 48000,
      webPort: 48001,
      desktopPort: 48002,
    })
  })

  it('rejects invalid or privileged explicit port bases', async () => {
    await expect(
      resolveE2eRuntime({ DEVFLOW_E2E_PORT_BASE: 'not-a-port' }),
    ).rejects.toThrow(/DEVFLOW_E2E_PORT_BASE/)
    await expect(
      resolveE2eRuntime({ DEVFLOW_E2E_PORT_BASE: '80' }),
    ).rejects.toThrow(/DEVFLOW_E2E_PORT_BASE/)
  })
})
