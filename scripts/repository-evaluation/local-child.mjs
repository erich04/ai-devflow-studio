import { confineSpawnedCommands } from './mac-host.mjs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { fileSha } from './study.mjs'
let data = ''
for await (const part of process.stdin) data += part
const { input, key, directory, seed, client, files, fixtures } = JSON.parse(data)
data = ''
if (
  !/^[a-f0-9]{64}$/u.test(key) ||
  process.env.DEVFLOW_NATIVE_EVALUATION_ROUND ||
  input.roundRoot ||
  input.scopeId ||
  input.output !== join(directory, 'run') ||
  fileSha(client) !== files.client ||
  fileSha(join(client, '..', 'operator.mts')) !== files.operator ||
  fileSha(join(client, '..', 'support.mts')) !== files.support
)
  throw Error('Invalid local-only launch')
const send = globalThis.fetch
globalThis.fetch = (url, init) => {
  const u = new URL(url instanceof Request ? url.url : url)
  if (
    u.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname) ||
    u.username ||
    u.password
  )
    throw Error('Loopback required')
  return send(url, { ...init, redirect: 'error' })
}
await confineSpawnedCommands(directory, seed, fixtures)
const run = promisify(execFile)
const guard = await run(
  process.execPath,
  [
    '-e',
    `
const fs=require('node:fs')
if(!process.env.DF_CONTAINED)throw Error('Missing sandbox')
for(const f of process.argv.slice(1)){
 try{fs.readFileSync(f);process.exit(12)}
 catch(e){if(!['EPERM','EACCES'].includes(e.code))process.exit(13)}
}
fs.writeFileSync(process.env.TMPDIR+'/write-ok','ok')
console.log('restricted')`,
    join(process.cwd(), 'package.json'),
    client,
  ],
  { cwd: input.repository },
)
if (guard.stdout.trim() !== 'restricted') throw Error('Host readable')
try {
  const { runLiveTrial } = await import(pathToFileURL(client).href)
  await runLiveTrial(input, key)
} catch (error) {
  console.error(
    String(error?.stack ?? error)
      .replaceAll(key, '[redacted]')
      .slice(0, 1200),
  )
  process.exitCode = 1
}
