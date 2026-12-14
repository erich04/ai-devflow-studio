// Docker-only, no endpoint/key input. Talk to the disposable instance through
// stdin, not a published port or the developer's compose project.
import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
const image = 'devflow-hindsight:1.0.0-multilingual-e5-small'
const embedding = 'intfloat/multilingual-e5-small@614241f622f53c4eeff9890bdc4f31cfecc418b3'
const config = {
  HINDSIGHT_API_LLM_PROVIDER: 'openai',
  HINDSIGHT_API_LLM_MODEL: 'unused',
  HINDSIGHT_API_LLM_BASE_URL: 'http://127.0.0.1:1/v1',
  HINDSIGHT_API_LLM_API_KEY: 'unused',
  HINDSIGHT_API_SKIP_LLM_VERIFICATION: 'true',
  HINDSIGHT_API_ENABLE_BANK_CONFIG_API: 'true',
  HINDSIGHT_API_ENABLE_OBSERVATIONS: 'false',
  HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION: 'false',
  HINDSIGHT_API_ENABLE_BANK_LLM_HEALTH: 'false',
  HINDSIGHT_API_MCP_ENABLED: 'false',
  HINDSIGHT_API_WORKER_ID: 'isolated-retain',
  HINDSIGHT_API_WORKER_MAX_SLOTS: '1',
  HINDSIGHT_API_WORKER_CONSOLIDATION_RESERVED_SLOTS: '0',
  HINDSIGHT_API_WORKER_MAX_RETRIES: '0',
  HINDSIGHT_API_LLM_MAX_RETRIES: '0',
  HINDSIGHT_API_LLM_TIMEOUT: '5',
  HINDSIGHT_API_EMBEDDINGS_PROVIDER: 'local',
  HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL: '/home/hindsight/models/multilingual-e5-small',
  HINDSIGHT_API_EMBEDDINGS_QUERY_PREFIX: 'query: ',
  HINDSIGHT_API_EMBEDDINGS_PASSAGE_PREFIX: 'passage: ',
  HINDSIGHT_API_RERANKER_PROVIDER: 'local',
  HINDSIGHT_API_RERANKER_LOCAL_MODEL: 'cross-encoder/ms-marco-MiniLM-L-6-v2',
  HF_HUB_OFFLINE: '1',
  TRANSFORMERS_OFFLINE: '1',
  OMP_NUM_THREADS: '1',
}
function docker(args, body = '', signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      args,
      { timeout: 45000, encoding: 'utf8', signal, maxBuffer: 1024 * 1024 },
      (err, out) => (err ? reject(err) : resolve(out.trim())),
    )
    child.stdin.on('error', () => {})
    child.stdin.end(body)
  })
}
const request = String.raw`import http.client,json,sys
query=json.load(sys.stdin)
client=http.client.HTTPConnection('127.0.0.1',8888,timeout=20)
client.request(query['method'],query['path'],body=(query.get('body') or '').encode(),headers={'Content-Type':'application/json'})
resp=client.getresponse()
print(json.dumps([resp.status,resp.read(1048576).decode('utf8')]))`
function transport(id) {
  return async (url, { method, body, signal }) => {
    const t = new URL(url)
    assert.equal(t.origin, 'http://127.0.0.1:8888')
    const [status, data] = JSON.parse(
      await docker(
        ['exec', '-i', id, 'python', '-c', request],
        JSON.stringify({ path: t.pathname + t.search, method, body }),
        signal,
      ),
    )
    return new Response(data, { status })
  }
}

export async function isolatedIndex() {
  const label = 'dev.devflow.isolated-smoke=' + randomUUID()
  const inspect = JSON.parse(await docker(['image', 'inspect', image]))[0]
  assert.equal(inspect.Config.Labels['dev.devflow.hindsight.embedding-model'], embedding)
  const id = await docker([
    'run',
    '-d',
    '--rm',
    '--pull=never',
    '--network',
    'none',
    '--label',
    label,
    '--init',
    '--cpus',
    '2',
    '--memory',
    '3g',
    '--shm-size',
    '1g',
    ...Object.entries(config).flatMap(([k, v]) => ['-e', k + '=' + v]),
    inspect.Id,
  ])
  assert.match(id, /^[0-9a-f]{64}$/)

  const close = async () => {
    const ours = await docker(['ps', '-aq', '--no-trunc', '--filter', 'label=' + label, '--filter', 'id=' + id])
    if (ours === id) await docker(['stop', '--time', '10', id])
  }
  try {
    const fetcher = transport(id)
    const endpoint = 'http://127.0.0.1:8888'
    for (let i = 0; i < 100; i++) {
      const res = await fetcher(endpoint + '/version', { method: 'GET' }).catch(() => null)
      if (res?.ok) break
      if (i === 99) throw Error('startup timeout')
      await delay(1000)
    }

    return { image, imageId: inspect.Id, platform: inspect.Architecture, embedding, fetcher, endpoint, close }
  } catch (e) {
    await close()
    throw e
  }
}
