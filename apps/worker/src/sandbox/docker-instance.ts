import { fork } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export async function watchDockerInstance(base: string, instanceId: string) {
  const file = fileURLToPath(import.meta.url)
  // Node 24 runs the type-stripped source. Vite emits the same child next
  // to the worker entry for builds where no checkout is present.
  const script = join(dirname(file), file.endsWith('.ts') ? 'docker-instance-guard.mts' : 'docker-instance-guard.js')
  const child = fork(script, [base, instanceId], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    detached: true,
    env: { HOME: process.env.HOME, PATH: process.env.PATH },
  })
  let lost: (() => void) | undefined,
    stopping = false
  const exited = new Promise<boolean>((resolve) => {
    function finished(ok: boolean) {
      if (!stopping) lost?.()
      resolve(ok)
    }
    child.once('error', () => finished(false))
    child.once('exit', (code) => finished(code === 0))
  })
  let timer: NodeJS.Timeout | undefined
  try {
    const ok = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 10000)
        child.once('message', (value) => resolve(value === 'ready'))
      }),
    ])
    if (!ok || !child.connected) throw Error('Docker instance guard unavailable')
  } catch (error) {
    if (child.connected) child.disconnect()
    throw error
  } finally {
    clearTimeout(timer)
  }
  return {
    onLoss(handler: () => void) {
      if (!child.connected) throw Error('Docker instance guard stopped')
      lost = handler
    },
    async close(released: boolean) {
      stopping = true
      if (released && child.connected) await new Promise<void>((resolve) => child.send('released', () => resolve()))
      if (child.connected) child.disconnect()
      if (!(await exited)) throw Error('Docker instance cleanup failed')
    },
  }
}
