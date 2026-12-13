// Loaded only by the Electron smoke runner, before the first recovery job.
// Never substitute credentials in the desktop package or in an operator profile.
const path = require('node:path')
const os = require('node:os')

const profile = process.env.DEVFLOW_USER_DATA_DIR ?? ''
const root = path.dirname(profile)
const endpoint = process.env.DEVFLOW_NATIVE_SMOKE_MODEL_URL ?? ''
if (
  process.type !== 'browser' ||
  path.dirname(root) !== path.resolve(os.tmpdir()) ||
  !/^devflow-native-coding-electron-[a-zA-Z0-9]{6}$/.test(path.basename(root)) ||
  path.basename(profile) !== 'user-data' ||
  !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(endpoint)
) {
  console.error('Native smoke requires a temporary profile and a loopback model')
  process.exit(1)
}

const { safeStorage } = require('electron')
const prefix = 'isolated-native-smoke:'
safeStorage.isAsyncEncryptionAvailable = async () => true
safeStorage.encryptStringAsync = async (value) => Buffer.from(prefix + value)
safeStorage.decryptStringAsync = async (bytes) => {
  const stored = bytes.toString()
  if (!stored.startsWith(prefix)) throw new Error('Unexpected test credential')
  return { result: stored.slice(prefix.length), shouldReEncrypt: false }
}

const original = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.hostname === 'api.deepseek.com') return original(endpoint + url.pathname, init)
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Smoke test blocks external requests')
  return original(input, init)
}
