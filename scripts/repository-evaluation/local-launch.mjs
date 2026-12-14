import { fixturePorts } from './fixture-ports.mjs'
import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { privateEnvironment } from './mac-host.mjs'

// The credential is streamed only to the trusted, frozen Node parent. Never put secrets on disk, in env or in argv.
export async function launch({ directory, input, source, seed, lockDigest, key, client, files }) {
  const fixtures = await fixturePorts(input.testCommand)
  const env = privateEnvironment(directory, seed, lockDigest, fixtures)
  const file = fileURLToPath(new URL('./local-child.mjs', import.meta.url))
  const output = createWriteStream(join(directory, 'operator.log'), { flags: 'wx', mode: 0o600 })
  const child = spawn(process.execPath, ['--import', 'tsx', file], {
    cwd: source,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) =>
      output.end(content.replaceAll(key, '[redacted]'), () => resolve({ code, signal })),
    )
  })
  // Redact after joining chunks to avoid leaking a split secret.
  let content = ''
  const collect = (bytes) => {
    if (content.length < 1024 * 1024) content += bytes.toString()
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  child.stdin.on('error', () => {})
  child.stdin.end(JSON.stringify({ directory, input, key, seed, client, files, fixtures }))
  const outcome = await exit
  return { ...outcome, log: content.replaceAll(key, '[redacted]') }
}
