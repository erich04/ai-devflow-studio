import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createHindsightClient } from '../apps/desktop/electron/hindsight-client.ts'
import { PROJECT_MEMORY_MISSIONS } from '../packages/shared/src/project-memory.ts'
import assert from 'node:assert/strict'

const run = promisify(execFile)
const image = 'devflow-hindsight:1.0.0-multilingual-e5-small'
const options = {
  HINDSIGHT_API_LLM_PROVIDER: 'none',
  HINDSIGHT_API_SKIP_LLM_VERIFICATION: 'true',
  HINDSIGHT_API_ENABLE_BANK_CONFIG_API: 'true',
  HINDSIGHT_API_ENABLE_OBSERVATIONS: 'false',
  HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION: 'false',
  HINDSIGHT_API_ENABLE_BANK_LLM_HEALTH: 'false',
  HINDSIGHT_API_MCP_ENABLED: 'false',
  HINDSIGHT_API_WORKER_MAX_SLOTS: '1',
  HINDSIGHT_API_WORKER_CONSOLIDATION_RESERVED_SLOTS: '0',
  HINDSIGHT_API_EMBEDDINGS_PROVIDER: 'local',
  HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL: '/home/hindsight/models/multilingual-e5-small',
  HINDSIGHT_API_EMBEDDINGS_QUERY_PREFIX: 'query: ',
  HINDSIGHT_API_EMBEDDINGS_PASSAGE_PREFIX: 'passage: ',
  HINDSIGHT_API_RERANKER_PROVIDER: 'local',
  HINDSIGHT_API_RERANKER_LOCAL_MODEL: 'cross-encoder/ms-marco-MiniLM-L-6-v2',
  HF_HUB_OFFLINE: '1',
  TRANSFORMERS_OFFLINE: '1',
}

/** No project mounts, saved endpoints, LLM, relay, persisted database or access to an existing bank. */
export async function withIsolatedHindsight<T>(
  test: (server: { endpoint: string; imageId: string }) => Promise<T>,
): Promise<T> {
  const name = 'devflow-recall-' + randomUUID()
  const args = Object.entries(options).flatMap(([k, v]) => ['-e', k + '=' + v])
  const docker = async (...args: string[]) => (await run('docker', args, { timeout: 30_000 })).stdout.trim()
  const container = await docker(
    'run',
    '-d',
    '--rm',
    '--init',
    '--pull',
    'never',
    '--name',
    name,
    '--cpus',
    '2',
    '--memory',
    '3g',
    '--shm-size',
    '1g',
    '-p',
    '127.0.0.1::8888',
    ...args,
    image,
  )
  if (!/^[a-f0-9]{64}$/.test(container)) throw new Error('Docker did not return a container ID')
  try {
    const imageId = await docker('inspect', '-f', '{{.Image}}', container)
    const address = await docker('port', container, '8888/tcp')
    if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error('Expected one loopback listener')
    const endpoint = 'http://' + address
    const started = Date.now()
    while (true) {
      const healthy = await fetch(endpoint + '/health', { signal: AbortSignal.timeout(3000) })
        .then(async (r) => r.ok && ((await r.json()) as { database?: string }).database === 'connected')
        .catch(() => false)
      if (healthy) break
      if (
        Date.now() - started > 120_000 ||
        (await docker('inspect', '-f', '{{.State.Running}}', container)) !== 'true'
      ) {
        throw new Error('Isolated Hindsight did not become healthy')
      }
      await delay(750)
    }
    return await test({ endpoint, imageId })
  } finally {
    await docker('rm', '--force', container)
  }
}

export async function withRecallBank<T>(
  items: { document_id: string; content: string }[],
  test: (bank: { endpoint: string; id: string; count: number; imageId: string }) => Promise<T>,
): Promise<T> {
  return withIsolatedHindsight(async ({ endpoint, imageId }) => {
    const id = 'synthetic'
    const client = createHindsightClient({ endpoint, timeoutMs: 10_000 })
    const request = async (path: string, method = 'GET', body?: unknown) => {
      const response = await fetch(endpoint + '/v1/default/banks/' + id + path, {
        method,
        signal: AbortSignal.timeout(90_000),
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      })
      if (!response.ok) throw new Error(`${path} failed with HTTP ${response.status}`)
      return (await response.json()) as { success?: boolean; total?: number; config?: Record<string, unknown> }
    }
    // Exercise the actual startup path twice and check user overrides before loading any records.
    await client.configureMemoryBank(id, PROJECT_MEMORY_MISSIONS)
    const switches = { enable_reranking: true, enable_graph_retrieval: true }
    await request('/config', 'PATCH', { updates: switches })
    await client.configureMemoryBank(id, PROJECT_MEMORY_MISSIONS)
    const current = (await request('/config')).config
    assert.equal(current?.enable_reranking, true)
    assert.equal(current?.enable_graph_retrieval, true)
    const fixed = {
      enable_reranking: false,
      enable_graph_retrieval: false,
      enable_observations: false,
      enable_auto_consolidation: false,
      retain_extraction_mode: 'chunks',
    }
    const config = (await request('/config', 'PATCH', { updates: fixed })).config
    for (const [key, value] of Object.entries(fixed)) assert.equal(config?.[key], value)
    console.error('Isolated bank ready. Explicit retrieval overrides survived restart configuration.')
    for (let start = 0; start < items.length; start += 40) {
      const batch = items.slice(start, start + 40).map((item) => ({ ...item, timestamp: '2026-01-01T00:00:00Z' }))
      const retained = await request('/memories', 'POST', { async: false, items: batch })
      assert.equal(retained.success, true)
      if (start % 200 === 0) console.error('Indexed', start + batch.length, 'of', items.length)
    }
    const count = (await request('/memories/list?limit=1')).total
    assert.equal(count, items.length)
    return await test({ endpoint, id, count, imageId })
  })
}
