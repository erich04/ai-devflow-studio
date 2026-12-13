import { createServer } from 'node:net'

// Only toolchain, platform and explicit test controls are inherited. Starting
// from the operator environment could silently turn the seed API into a live
// Postgres server, or expose provider keys to the renderer and test runner.
const inheritedKeys = new Set([
  'PATH', 'HOME', 'USER', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'SYSTEMDRIVE',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'SHELL', 'TMP', 'TEMP', 'TMPDIR', 'TMPPREFIX',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'CI', 'NO_COLOR', 'FORCE_COLOR', 'DISPLAY', 'WAYLAND_DISPLAY',
  'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'XDG_DATA_HOME', 'COREPACK_HOME', 'PNPM_HOME', 'NEXT_TELEMETRY_DISABLED',
  'PLAYWRIGHT_BROWSERS_PATH', 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD', 'PWDEBUG', 'DEVFLOW_CAPTURE_DOC_SCREENSHOTS',
])

export function isolatedE2eEnv(inherited, explicit) {
  return {
    ...Object.fromEntries(Object.entries(inherited).filter(([name]) => inheritedKeys.has(name.toUpperCase()))),
    ...explicit,
  }
}

// xvfb-run and dbus-run-session supply these for the Electron process only.
export function isolatedElectronEnv(inherited, explicit) {
  const session = {}
  for (const key of ['XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (inherited[key]) session[key] = inherited[key]
  }
  return isolatedE2eEnv(inherited, { ...session, ...explicit })
}

const MIN_PRIVATE_PORT = 1024
const MAX_PORT_BASE = 65533

function listen(server, port) {
  return new Promise((resolve) => {
    server.once('error', () => resolve(false))
    server.once('listening', () => resolve(true))
    server.listen(port, '127.0.0.1')
  })
}

function close(server) {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve()
      return
    }
    server.close(() => resolve())
  })
}

async function canReservePortBlock(basePort) {
  const servers = [createServer(), createServer(), createServer()]
  try {
    for (const [offset, server] of servers.entries()) {
      if (!(await listen(server, basePort + offset))) {
        return false
      }
    }
    return true
  } finally {
    await Promise.all(servers.map(close))
  }
}

export async function chooseAvailableE2ePortBase() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = 42000 + Math.floor(Math.random() * 12000)
    if (await canReservePortBlock(candidate)) {
      return candidate
    }
  }
  throw new Error('Unable to allocate an isolated E2E port block')
}

function parsePortBase(value) {
  const portBase = Number(value)
  if (
    !Number.isInteger(portBase) ||
    portBase < MIN_PRIVATE_PORT ||
    portBase > MAX_PORT_BASE
  ) {
    throw new Error(
      `DEVFLOW_E2E_PORT_BASE must be an integer between ${MIN_PRIVATE_PORT} and ${MAX_PORT_BASE}`,
    )
  }
  return portBase
}

export async function resolveE2eRuntime(
  env = process.env,
  choosePortBase = chooseAvailableE2ePortBase,
) {
  const requestedPortBase = env.DEVFLOW_E2E_PORT_BASE?.trim()
  const portBase = requestedPortBase
    ? parsePortBase(requestedPortBase)
    : await choosePortBase()
  const apiPort = portBase
  const webPort = portBase + 1
  const desktopPort = portBase + 2

  return {
    apiPort,
    webPort,
    desktopPort,
    apiUrl: `http://127.0.0.1:${apiPort}`,
    webUrl: `http://127.0.0.1:${webPort}`,
    desktopUrl: `http://127.0.0.1:${desktopPort}`,
  }
}
