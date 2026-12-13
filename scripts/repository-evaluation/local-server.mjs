import { randomBytes, createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { writeFile, unlink } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { model, localEndpoint } from './local-driver.mjs'

export const weights = {
  version: 'e87f176479d0855a907a41277aca2f8ee7a09523',
  name: 'Qwen3.5-4B-Q4_K_M.gguf',
  sha: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4',
  bytes: 2740937888,
}
export const settings = [
  '--offline',
  '--no-webui',
  '--no-slots',
  '--no-mmproj',
  '--no-context-shift',
  '--host',
  '127.0.0.1',
  '--parallel',
  '1',
  '--ctx-size',
  '131072',
  '--threads',
  '4',
  '--cache-ram',
  '512',
  '--cache-type-k',
  'q8_0',
  '--cache-type-v',
  'q8_0',
  '--alias',
  model,
  '--jinja',
  '--reasoning',
  'off',
  '--chat-template-kwargs',
  '{"enable_thinking":false}',
]
async function weightsHash(filename) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filename)) hash.update(chunk)
  return hash.digest('hex')
}
export async function withLoopback({ executable, modelFile, log }, work) {
  if ((await weightsHash(modelFile)) !== weights.sha) throw Error('Unexpected weights')
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const key = randomBytes(32).toString('hex'),
    endpoint = localEndpoint(port)
  const file = createWriteStream(log, { flags: 'wx', mode: 0o600 })
  const credential = log + '.local'
  await writeFile(credential, key + '\n', { flag: 'wx', mode: 0o600 })
  const child = spawn(
    executable,
    ['-m', modelFile, ...settings, '--port', String(port), '--api-key-file', credential],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', LANG: 'en_US.UTF-8' } },
  )
  child.stdout.pipe(file, { end: false })
  child.stderr.pipe(file, { end: false })
  const closed = once(child, 'close').finally(() => file.end())
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
  }
  process.on('exit', stop)
  try {
    const request = (url, auth) =>
      fetch(endpoint + url, {
        headers: auth ? { Authorization: 'Bearer ' + key } : {},
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      })
    for (let n = 0; n < 120; n++) {
      if (child.exitCode !== null || child.signalCode) throw Error('Server exited')
      const health = await request('/models', true).catch(() => null)
      if (health?.ok && (await health.json()).data?.some((d) => d.id === model)) {
        const denied = await request('/chat/completions', false)
        if (![401, 404, 405].includes(denied.status)) throw Error('Local authorization probe failed')
        const proof = await fetch(endpoint + '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          redirect: 'error',
        })
        if (proof.status !== 401) throw Error('Local endpoint must reject missing credentials')
        await unlink(credential)
        return await work({ port, key })
      }
      await delay(1000)
    }
    throw Error('Local endpoint failed to warm')
  } finally {
    stop()
    process.off('exit', stop)
    await unlink(credential).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    await closed
  }
}
