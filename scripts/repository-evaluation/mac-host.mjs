// macOS test harness. Trusted models and accounting run here. Spawned work runs in a disposable tree.
// The outer invocation must pass an empty profile, no user config, and a private directory.
import { fixturePolicy, fixtureScript } from './fixture-ports.mjs'
import { ChildProcess } from 'node:child_process'
import { existsSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'

const systemRoots = [
  '/usr',
  '/bin',
  '/sbin',
  '/System/Library',
  '/System/Cryptexes',
  '/System/Volumes/Preboot/Cryptexes',
  '/Library/Apple',
  '/Library/Frameworks',
  '/Library/Developer',
  '/opt/homebrew',
  '/etc/ssl',
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/passwd',
  '/etc/group',
  '/etc/localtime',
  '/etc/os-release',
  '/etc/shells',
  '/private/var/db/timezone',
]
const real = (file) => (existsSync(file) ? realpathSync(file) : file)
const fixedPaths = '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'
const tmpPattern = /^\/private\/tmp\/dfcmd-[a-f0-9]{12}-[a-zA-Z0-9]{6}$/u

export function privateEnvironment(directory, seed, lockDigest = '', fixtures = []) {
  if (lockDigest && !/^[a-f0-9]{64}$/u.test(lockDigest)) throw Error('Invalid frozen lock')
  const home = path.join(directory, 'home'),
    tmp = path.join(directory, 'tmp'),
    bin = path.join(directory, 'bin')
  for (const file of [home, tmp, bin]) mkdirSync(file, { mode: 0o700 })
  if (
    ![seed, directory].every((value) => value === real(value) && /^\/private\/tmp\/[A-Za-z0-9_./-]+$/u.test(value))
  )
    throw Error('Need canonical private paths')
  // One complete read-only seed. Each actual install uses its own copy with integrity checks.
  const assign = path.join(bin, 'ephemeral.cjs')
  if (fixtures.length) writeFileSync(assign, fixtureScript(fixtures), { flag: 'wx', mode: 0o600 })
  const prepare = [
    '#!/bin/sh',
    'set -eu',
    'umask 077',
    'export ELECTRON_SKIP_BINARY_DOWNLOAD=1 COREPACK_ENABLE_NETWORK=0 COREPACK_DEFAULT_TO_LATEST=0 npm_config_offline=true npm_config_verify_store_integrity=true',
    'if [ -n "${COREPACK_HOME:-}" ]; then',
    '  if [ ! -f "$COREPACK_HOME/v1/pnpm/9.15.0/bin/pnpm.cjs" ]; then',
    '    /bin/mkdir -p "$COREPACK_HOME"',
    '    /bin/cp -cR ' + seed + '/corepack/. "$COREPACK_HOME/"',
    '  fi',
    'else export COREPACK_HOME=' + seed + '/corepack; fi',
    'store="$HOME/.df-offline-store"',
    'case " $* " in *" --store-dir .cache/devflow-pnpm-store "*) store="$PWD/.cache/devflow-pnpm-store" ;; esac',
    'copy_offline_store() {',
    ' if [ ! -d "$store" ]; then /bin/mkdir -p "$(/usr/bin/dirname "$store")" && /bin/cp -cR ' +
      seed +
      '/store "$store"; fi',
    '}',
    'case " $* " in *" install "*) copy_offline_store ;; esac',
    'export npm_config_store_dir="$store"',
    ...(fixtures.length
      ? ['case " $* " in *" exec vitest run "*) export NODE_OPTIONS=--require=' + assign + ' ;; esac']
      : []),
    // V2 and the HTTP adapter may invoke the saved plan on a clean checkout without a bootstrap service.
    // Supply only the locked test tools. Never repair manifests, application sources or tests.
    ...(lockDigest
      ? [
          'case " $* " in *" exec vitest "*|*" test "*)',
          ' if [ ! -x node_modules/.bin/vitest ] && [ -f pnpm-lock.yaml ]; then',
          '   digest="$(node -e \'process.stdout.write(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync("pnpm-lock.yaml")).digest("hex"))\')"',
          '   if [ "$digest" = "' + lockDigest + '" ]; then',
          '     copy_offline_store',
          '     /opt/homebrew/bin/corepack pnpm install --frozen-lockfile --offline --ignore-scripts',
          '   fi',
          ' fi ;;',
          'esac',
        ]
      : []),
  ]
  for (const command of ['corepack', 'pnpm'])
    writeFileSync(
      path.join(bin, command),
      [...prepare, 'exec /opt/homebrew/bin/corepack ' + (command === 'pnpm' ? 'pnpm ' : '') + '"$@"', ''].join(
        '\n',
      ),
      { flag: 'wx', mode: 0o700 },
    )
  return {
    PATH: bin + ':' + seed + '/bin:' + fixedPaths,
    HOME: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    LANG: 'en_US.UTF-8',
    CI: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    XDG_DATA_HOME: path.join(home, 'data'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_STATE_HOME: path.join(home, 'state'),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
  }
}

function validPort(value) {
  if (typeof value !== 'string' || !/^\d{4,5}$/u.test(value) || Number(value) < 1024 || Number(value) > 65535)
    throw Error('Invalid local port')
  return Number(value)
}

export function relayPorts(args, pairs) {
  if (!args.includes('serve')) return
  const flag = args.indexOf('--port')
  const prefix = 'OPENCODE_CONFIG_CONTENT='
  const config = JSON.parse(pairs?.find((s) => s.startsWith(prefix))?.slice(prefix.length) ?? '{}')
  const providers = Object.values(config.provider ?? {})
  const match = providers.length === 1 && /^http:\/\/127\.0\.0\.1:(\d+)\/v1$/u.exec(providers[0]?.options?.baseURL)
  if (
    !match ||
    flag < 1 ||
    flag !== args.lastIndexOf('--port') ||
    args[args.indexOf('--hostname') + 1] !== '127.0.0.1'
  )
    throw Error('Expected a managed OpenCode server')
  return { listener: validPort(args[flag + 1]), relay: validPort(match[1]) }
}

export async function macPolicy(seed, source = process.cwd(), fixtures = []) {
  if (process.platform !== 'darwin') throw Error('macOS containment required')
  const { codingSeatbeltPolicy } = await import(
    pathToFileURL(path.join(source, 'apps/desktop/electron/coding-os-sandbox.ts'))
  )
  const readable = [...new Set([...systemRoots.flatMap((root) => [root, real(root)]), real(seed)])]
  return (root, temporary, local = false) => {
    const writable = [root]
    if (temporary) {
      const canonical = real(temporary)
      if (tmpPattern.test(canonical)) writable.push(canonical)
      else if (!canonical.startsWith(root + '/')) throw Error('Unexpected command temporary path')
    }
    const rules = [codingSeatbeltPolicy(readable, writable, 'none'), fixturePolicy(fixtures)]
      .filter(Boolean)
      .join('\n')
    // OpenCode's local transport and its metered, bearer-protected local provider.
    if (!local) return rules
    const port = validPort(String(local.listener)),
      relay = validPort(String(local.relay))
    return [
      rules,
      `(allow network-bind (local tcp "localhost:${port}"))`,
      `(allow network-inbound (local tcp "localhost:${port}"))`,
      `(allow network-outbound (remote tcp "localhost:${relay}"))`,
    ].join('\n')
  }
}

export async function confineSpawnedCommands(root, seed, fixtures = []) {
  const policy = await macPolicy(seed, process.cwd(), fixtures)
  const spawn = ChildProcess.prototype.spawn
  const marker = randomUUID()
  ChildProcess.prototype.spawn = function (options) {
    const temporary = options.envPairs?.find((value) => value.startsWith('TMPDIR='))?.slice(7)
    const executor = path.basename(options.file)
    const sandbox = '/usr/bin/sandbox-exec'
    const local = executor === 'opencode' && relayPorts(options.args, options.envPairs)
    const args = [sandbox, '-p', policy(root, temporary, local), options.file, ...options.args.slice(1)]
    // No candidate receives the model secret, round directory, real HOME, hidden tests or frozen product checkout.
    return spawn.call(this, {
      ...options,
      file: sandbox,
      args,
      envPairs: options.envPairs
        ?.filter((pair) => !pair.startsWith('DEVFLOW_NATIVE_EVALUATION_ROUND='))
        .concat('DF_CONTAINED=' + marker),
    })
  }
}
