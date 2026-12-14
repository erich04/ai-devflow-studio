import { installPaidTransport } from './outbound.mjs'
import { confineSpawnedCommands } from './mac-host.mjs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
const host = (relative) => import(pathToFileURL(join(process.cwd(), relative)))
let accumulated = ''
for await (const bytes of process.stdin) accumulated += bytes
const { input, key, directory, seed, dry } = JSON.parse(accumulated)
accumulated = ''
if (
  process.env.DEVFLOW_NATIVE_EVALUATION_ROUND !== input.roundRoot ||
  !input.scopeId ||
  !key ||
  !input.output.startsWith(directory + '/')
)
  throw Error('Missing metered trial')
const run = promisify(execFile)
let stage
if (input.execution?.verifyRegression !== undefined) {
  const { prepareNativeOffline } = await import('./native-offline.mjs')
  stage = await prepareNativeOffline({ input, directory, seed, host })
} else {
  await confineSpawnedCommands(directory, seed)
  const verify = await run(
    process.execPath,
    [
      '-e',
      `
  const fs = require('node:fs')
  if(!process.env.DF_CONTAINED) throw Error('No command boundary')
  for(const path of process.argv.slice(1)) {
    try { fs.readFileSync(path); process.exit(12) } catch(e) {
      if(!['EPERM','EACCES'].includes(e.code)) process.exit(13)
    }
  }
  fs.writeFileSync(process.env.TMPDIR+'/write-ok','ok')
  console.log('restricted')
`,
      join(process.cwd(), 'package.json'),
      join(input.roundRoot, 'round.json'),
    ],
    { cwd: input.repository },
  )
  if (verify.stdout.trim() !== 'restricted') throw Error('Host files unexpectedly readable')
}
let intercepted = 0
if (!dry) installPaidTransport({ key, directory, input })
if (dry) {
  const original = globalThis.fetch
  globalThis.fetch = async (url, config) => {
    const u = new URL(url instanceof Request ? url.url : url)
    if (['127.0.0.1', 'localhost'].includes(u.hostname)) return original(url, config)
    if (u.hostname !== 'api.deepseek.com') throw Error('Unexpected dry-run destination')
    ++intercepted
    return Response.json(
      { error: { message: 'Offline end of rehearsal', type: 'authentication_error' } },
      { status: 401 },
    )
  }
  if (!stage) await run('corepack', ['pnpm', '--version'], { cwd: input.repository })
  if (input.engine === 'opencode') await run(input.opencodeBinary, ['--version'], { cwd: input.repository })
}
const { runLiveTrial } = await host('scripts/native-coding-trial-live.mts')
try {
  await runLiveTrial(input, key, stage)
} catch (err) {
  console.error(
    String(err?.stack || err)
      .replaceAll(key, '[redacted]')
      .slice(0, 1300),
  )
  process.exitCode = 1
}
if (dry) console.log('Intercepted dry requests', intercepted)
