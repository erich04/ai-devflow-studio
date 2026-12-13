/** Explicitly paid. No user database, mounted source, production bank or real key in Docker. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID, randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { createHindsightClient } from '../apps/desktop/electron/hindsight-client.ts'
import { createMemoryModelRelay, type MemoryRelayCall } from '../apps/desktop/electron/memory-model-relay.ts'
import { exerciseProvenance } from './memory-provenance-live.mts'
import { resumeConsolidation } from '../apps/desktop/electron/memory-consolidation-recovery.ts'
import { PROJECT_MEMORY_MISSIONS, inspectHighConfidenceOutboundSecrets } from '../packages/shared/src/index.ts'

const key = process.env.DEEPSEEK_API_KEY
delete process.env.DEEPSEEK_API_KEY
const model = 'deepseek-flash'
const image = process.env.DEVFLOW_MEMORY_LAB_IMAGE ?? ''
assert(
  process.argv[2] === '--deepseek' && key && /^sha256:[a-f0-9]{64}$/.test(image),
  'Explicit opt-in, local image ID and provider key required.',
)
const stopRelay = process.argv[3] === '--offline-restart'
const provenance = process.argv[3] === '--provenance'
assert(process.argv.length === (stopRelay || provenance ? 4 : 3))
const name = 'df-bank-lab-' + randomUUID()
let bank = 'df-memory-' + randomUUID()
const token = randomBytes(32).toString('hex'),
  endpoint = 'https://api.deepseek.com'
const docker = (...args: string[]) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, HINDSIGHT_API_LLM_API_KEY: token },
  }).trim()
const output = (value: unknown) => console.log(JSON.stringify(value))
const started = Date.now()
let phase = 'retain-offline',
  requests = 0,
  sequence = 0,
  paidInputs = 0,
  paidOutputs = 0
const ids = new Set<string>()
const events: MemoryRelayCall[] = []
function open(port: number) {
  return createMemoryModelRelay({
    port,
    token,
    resolveBank: async (id) =>
      id !== bank
        ? null
        : {
            projectId: 'synthetic',
            binding: {
              baseUrl: endpoint,
              modelId: model,
              providerId: 'deepseek',
              apiKey: 'lab-placeholder',
              fingerprint: 'demo',
            },
          },
    governance: async () => ({
      reserve: async (quote) => {
        ids.add(quote.id)
        return {
          accepted: true,
          decision: {
            status: 'allowed',
            blocksRun: false,
            currentSpendUsd: 0,
            projectedCostUsd: 0,
            reason: 'Disposable capped fixture',
          },
        }
      },
      persist: async () => {},
      settle: async () => {},
      pending: async () => [],
    }),
    fetcher: async (url, init) => {
      sequence++
      const body = String(init?.body)
      const request = JSON.parse(body)
      if (phase === 'retain-offline' || phase === 'consolidation-offline')
        return new Response('synthetic failure', { status: 503 })
      if (
        String(url) !== endpoint + '/chat/completions' ||
        Buffer.byteLength(body) > 81920 ||
        request.model !== model ||
        !Number.isSafeInteger(request.max_tokens) ||
        request.max_tokens < 1 ||
        request.max_tokens > 8192 ||
        body.includes(key!) ||
        body.includes(token) ||
        inspectHighConfidenceOutboundSecrets(body).matchCount ||
        requests >= 6
      ) {
        output({ event: 'dispatch-guard', phase, bytes: Buffer.byteLength(body) })
        return new Response('blocked', { status: 403 })
      }
      requests++
      return fetch(url, {
        method: 'POST',
        body,
        redirect: 'error',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        signal: AbortSignal.any([AbortSignal.timeout(65000), ...(init?.signal ? [init.signal] : [])]),
      })
    },
    onCall: (call) => {
      events.push(call)
      const completedPhase = phase
      if (call.status === 'succeeded') {
        paidInputs += call.usage?.inputTokens ?? 0
        paidOutputs += call.usage?.outputTokens ?? 0
        if (phase === 'extract') phase = 'consolidation-offline'
      }
      output({
        event: 'relay',
        sequence,
        phase: completedPhase,
        status: call.status,
        category: call.marker?.split(':')[1] ?? null,
        paidRequests: requests,
        ms: Date.now() - started,
      })
    },
  })
}
async function until<T>(run: () => Promise<T>, complete: (value: T) => boolean, limit = 130000) {
  const deadline = Date.now() + limit
  while (Date.now() < deadline) {
    const result = await run()
    if (complete(result)) return result
    await wait(1450)
  }
  throw Error('stage timeout')
}
let relay = await open(0),
  containerId: string | undefined
const relayPort = relay.port
try {
  const env = [
    'HINDSIGHT_API_LLM_API_KEY',
    'HINDSIGHT_API_LLM_PROVIDER=deepseek',
    'HINDSIGHT_API_LLM_MODEL=' + model,
    'HINDSIGHT_API_LLM_BASE_URL=http://host.docker.internal:' + relayPort + '/v1',
    'HINDSIGHT_API_LLM_SEND_BANK_AS_USER=true',
    'HINDSIGHT_API_SKIP_LLM_VERIFICATION=true',
    'HINDSIGHT_API_ENABLE_BANK_CONFIG_API=true',
    'HINDSIGHT_API_ENABLE_OBSERVATIONS=true',
    'HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION=true',
    'HINDSIGHT_API_ENABLE_BANK_LLM_HEALTH=false',
    'HINDSIGHT_API_MCP_ENABLED=false',
    'HINDSIGHT_API_WORKER_ID=isolated-recovery',
    'HINDSIGHT_API_WORKER_MAX_SLOTS=1',
    'HINDSIGHT_API_WORKER_CONSOLIDATION_RESERVED_SLOTS=0',
    'HINDSIGHT_API_WORKER_MAX_RETRIES=0',
    'HINDSIGHT_API_LLM_MAX_CONCURRENT=1',
    'HINDSIGHT_API_LLM_MAX_RETRIES=0',
    'HINDSIGHT_API_LLM_TIMEOUT=90',
    'HINDSIGHT_API_EMBEDDINGS_PROVIDER=local',
    'HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL=/home/hindsight/models/multilingual-e5-small',
    'HINDSIGHT_API_EMBEDDINGS_QUERY_PREFIX=query: ',
    'HINDSIGHT_API_EMBEDDINGS_PASSAGE_PREFIX=passage: ',
    'HINDSIGHT_API_RERANKER_PROVIDER=local',
    'HINDSIGHT_API_RERANKER_LOCAL_MODEL=cross-encoder/ms-marco-MiniLM-L-6-v2',
    'HF_HUB_OFFLINE=1',
    'TRANSFORMERS_OFFLINE=1',
  ]
  containerId = docker(
    'run',
    '--rm',
    '--pull=never',
    '--init',
    '--detach',
    '--name',
    name,
    '--cpus=2',
    '--memory=3g',
    '--shm-size=512m',
    '-p',
    '127.0.0.1::8888',
    ...env.flatMap((s) => ['--env', s]),
    image,
  )
  assert(/^[a-f0-9]{64}$/.test(containerId))
  const address = docker('port', containerId, '8888/tcp')
  assert(/^127\.0\.0\.1:\d+$/.test(address))
  const root = 'http://' + address
  await until(
    async () =>
      fetch(root + '/health', { redirect: 'error', signal: AbortSignal.timeout(2500) })
        .then((r) => r.json())
        .then((h) => h.status === 'healthy' && h.database === 'connected')
        .catch(() => false),
    Boolean,
    150000,
  )
  output({ event: 'fresh-bank', image, ms: Date.now() - started })
  const client = createHindsightClient({ endpoint: root, timeoutMs: 30000 })
  if (provenance) {
    phase = 'provenance'
    await exerciseProvenance(
      root,
      client,
      (id) => {
        bank = id
      },
      output,
    )
    output({ event: 'verified-provenance', requests, paidInputs, paidOutputs, ms: Date.now() - started })
  } else {
    await client.configureMemoryBank(bank, PROJECT_MEMORY_MISSIONS)
    // In the restart arm make the handoff deterministic. Hindsight will not
    // start consolidating until the project relay is completely closed.
    async function auto(enabled: boolean) {
      const r = await fetch(root + '/v1/default/banks/' + bank + '/config', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ updates: { enable_auto_consolidation: enabled } }),
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      })
      assert(r.ok && (await r.json()).config.enable_auto_consolidation === enabled)
    }
    if (stopRelay) await auto(false)
    const retain = async () => {
      const operationId = randomUUID()
      await client.retainDocument(bank, {
        operationId,
        documentId: 'design-report',
        context: 'Approved technical decision for a synthetic project.',
        content:
          'The Atlas team chose port 4781 for the local preview server. This decision supersedes the temporary preview setup.',
        tags: ['demo'],
        metadata: { kind: 'design' },
        timestamp: new Date().toISOString(),
      })
      const markers: string[] = []
      const status = await until(
        () => client.operation(bank, operationId, (m) => markers.push(m)),
        (s) => ['completed', 'failed', 'cancelled'].includes(s),
      )
      const linked = markers.some(
        (m) => events.some((e) => e.marker === m) && ids.has('model-call-' + m.split(':')[2]!.slice(0, -1)),
      )
      output({ event: 'retain', status, linked, ms: Date.now() - started })
      return { status, linked }
    }
    const first = await retain()
    assert(first.status === 'failed' && events.length)
    phase = 'extract'
    const second = await retain()
    assert(second.status === 'completed')
    const counts = () => client.consolidationStats(bank)
    if (stopRelay) {
      await relay.close()
      output({ event: 'relay-closed', ...(await counts()), ms: Date.now() - started })
      await client.startConsolidation(bank)
    }
    const failed = await until(counts, (s) => s.failed > 0 && s.active === 0)
    output({ event: 'exhausted', ...failed, ms: Date.now() - started })
    // Replace the relay process interface. No prior in-memory operation latch is reused.
    if (!stopRelay) await relay.close()
    phase = 'resume'
    relay = await open(relayPort)
    const inspect = async () => ({ ...(await counts()), revision: 'same-disposable-bank' })
    if (stopRelay) await auto(true)
    const action = await resumeConsolidation(
      {
        inspect,
        assertCurrent: async (expected) => assert.equal(expected, 'same-disposable-bank'),
        recover: () => client.recoverConsolidation(bank),
        start: () => client.startConsolidation(bank),
      },
      await inspect(),
    )
    output({ event: 'submitted', ...action })
    assert(action.status === 'submitted' && action.reset === failed.failed)
    const after = await until(counts, (s) => !s.active && !s.pending && !s.failed)
    const observations = await client.listMemories(bank, { type: 'observation', offset: 0, limit: 20 })
    const numberRecovered = observations.items.some((item) => item.text.includes('4781'))
    output({
      event: 'confirmed',
      ...after,
      observations: observations.total,
      numberRecovered,
      requests,
      paidInputs,
      paidOutputs,
      ms: Date.now() - started,
    })
    assert(first.linked && numberRecovered)
  }
} catch (error) {
  output({
    event: 'not-confirmed',
    stage: phase,
    requests,
    sequence,
    kind: error instanceof Error ? error.name : 'unknown',
    ms: Date.now() - started,
  })
  process.exitCode = 1
} finally {
  try {
    if (containerId && /^[a-f0-9]{64}$/.test(containerId)) docker('stop', '--time=20', containerId)
  } finally {
    await relay.close()
  }
}
