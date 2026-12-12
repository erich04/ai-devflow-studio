// Disposable Linux containers on the local Docker engine. The operator's
// normal .env, cloud image tag, network, credentials and database stay unused.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { fileURLToPath } from 'node:url'

async function port() {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  await new Promise<void>(resolve => probe.close(() => resolve()))
  assert(address && typeof address !== 'string')
  return String(address.port)
}

export async function startDeliveryCompose(input: {
  browser?: boolean
  root: string; workspace: string; catalog: string; image: string; sessionSecret: string; workerSigningSecret: string; credential: string
}) {
  assert(input.credential.startsWith('fixture-'))
  const project = 'devflow-verification-' + randomBytes(10).toString('hex')
  const secret = () => randomBytes(32).toString('hex')
  const tag = project + ':smoke'
  const webTag = project + ':web'
  const webPort = input.browser ? await port() : undefined
  const apiPort = input.browser ? await port() : '0'
  assert(webPort !== apiPort, 'Test ports must be distinct')
  const override = join(input.root, 'compose.json')
  const model = fileURLToPath(new URL('./delivery-test-model.mts', import.meta.url))
  const ca = join(input.root, 'api.crt')
  const password = secret()
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:PATH|HOME|DOCKER_(?:CONFIG|CONTEXT|HOST)|XDG_RUNTIME_DIR|TMPDIR)$/u.test(key))),
    COMPOSE_DISABLE_ENV_FILE: '1', POSTGRES_PASSWORD: secret(), DEVFLOW_DB_PASSWORD: password,
    DEVFLOW_WORKSPACE_ROOT: input.workspace, DEVFLOW_DELIVERY_ROOT: input.catalog, DEVFLOW_SANDBOX_IMAGE: input.image,
    DEVFLOW_WEB_APP_URL: webPort ? 'http://127.0.0.1:' + webPort : 'https://localhost:4311',
    DEVFLOW_API_PORT: apiPort, DEVFLOW_WEB_PORT: webPort ?? '0',
    DEVFLOW_PUBLIC_API_BASE_URL: 'https://127.0.0.1:' + apiPort,
    DEVFLOW_SESSION_SECRET: input.sessionSecret, DEVFLOW_WORKER_SIGNING_SECRET: input.workerSigningSecret,
    DEVFLOW_AGENT_CREDENTIAL_KEY: secret(), DEVFLOW_GITHUB_WEBHOOK_SECRET: secret(), DEVFLOW_EGRESS_SIGNING_SECRET: secret(),
    DEVFLOW_WORKER_ID: 'delivery-smoke', DEVFLOW_MODEL_PROVIDER: 'deepseek', DEVFLOW_MODEL: 'deepseek-v4-flash',
    DEEPSEEK_API_KEY: input.credential,
  }
  function docker(args: string[], timeout = 60_000) {
    return execFileSync('docker', args, { encoding: 'utf8', timeout, env, maxBuffer: 4_000_000, stdio: ['ignore','pipe','inherit'] }).trim()
  }
  const endpoint = env.DOCKER_HOST || docker(['context','inspect','--format','{{.Endpoints.docker.Host}}'])
  assert(endpoint.startsWith('unix://'), 'Use a local Docker engine with Unix socket and shared workspace paths')
  await writeFile(override, JSON.stringify({
    services: {
      // The production database network is internal. Add a separate test
      // bridge to expose the disposable DB on an ephemeral loopback port.
      postgres: { networks: ['probe'], ports: ['127.0.0.1:0:5432'] },
      migrate: { image: tag }, api: { image: tag }, web: { image: webTag },
      worker: { image: tag, volumes: [{ type: 'bind', source: model, target: '/app/scripts/delivery-test-model.mts', read_only: true }] },
    },
    networks: { probe: {}, 'devflow-sandbox-internal': { name: project + '-internal' } },
  }), { flag: 'wx', mode: 0o600 })
  function compose(args: string[], timeout?: number) {
    return docker(['compose','--env-file','/dev/null','-p',project,'-f','docker-compose.cloud.yml','-f','docker-compose.delivery.yml','-f',override,...args], timeout)
  }
  function address(service: string, port: number) {
    const value = compose(['port',service,String(port)])
    assert.match(value, /^127\.0\.0\.1:[1-9]\d{0,4}$/u)
    return value
  }
  const previous = getCACertificates('default')
  const built: string[] = []
  function stop() {
    setDefaultCACertificates(previous)
    try { compose(['down','--volumes','--remove-orphans'], 90_000) }
    finally { if (built.length) docker(['image','rm',...built]) }
  }
  try {
    compose(['config','-q'])
    compose(['build','api'], 720_000)
    built.push(tag)
    if (webPort) {
      compose(['build','web'], 720_000)
      built.push(webTag)
    }
    compose(['up','--no-build','-d','--wait','--wait-timeout','150',webPort ? 'web' : 'api'], 195_000)
    compose(['cp','api:/tls/public/api.crt',ca])
    setDefaultCACertificates([...previous, await readFile(ca, 'utf8')])
    return {
      webUrl: webPort ? 'http://' + address('web', 4311) : undefined,
      apiUrl: 'https://' + address('api', 4310),
      dbUrl: 'postgresql://devflow_cloud:' + password + '@' + address('postgres', 5432) + '/devflow',
      inspectArtifact(digest: string) {
        // Run as the owner. Linux keeps Worker-created catalog files private to
        // the container UID even when the checkouts are bind-mounted.
        assert.match(digest, /^[a-f0-9]{64}$/u)
        return JSON.parse(compose(['run','--no-deps','--rm','-T','worker','tsx','scripts/delivery-catalog.mts','inspect','/delivery',digest]))
      },
      runWorker(workerToken: string) {
        env.DEVFLOW_WORKER_TOKEN = workerToken
        compose(['run','--no-deps','--rm','-T','worker','tsx','scripts/delivery-test-model.mts'], 230_000)
      },
      stop,
    }
  } catch (error) { stop(); throw error }
}
