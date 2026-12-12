// Synthetic settings. The retrieval query never contains the generated number.
// Measure extraction and ranking independently, without an LLM grading itself.
import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { HindsightClient, HindsightMemory } from '../apps/desktop/electron/hindsight-client'
import { mergeRecalledMemories, preferNearbyRevision, preferObservationsFor, rankMemoryCandidates } from '../apps/desktop/electron/project-memory-recall'

type Setting = { key: string; initial: number; current: number }
const pilot = [
  'relay.readTimeoutMs', 'relay.writeTimeoutMs', 'CACHE_REFRESH_MS', 'CACHE_REFRESH_MS_MAX',
  'uploadGraceMs', 'downloadGraceMs', 'api.wait.initial', 'api.wait.retry',
  'INDEX_WARM_MS', 'INDEX_COLD_MS', 'sync.lockTimeout', 'sync.lockTimeoutBackup',
]
const holdout = [
  'worker.lease.extend', 'worker.lease.expire', 'drainDelayMs', 'drainDelayMsHard',
  'QUEUE_BACKOFF', 'QUEUE_BACKOFF_MAX', 'socket.openWindow', 'socket.closeWindow',
  'layoutWarmupMs', 'layoutCooldownMs', 'NOTIFY_AFTER_MS', 'NOTIFY_BEFORE_MS',
]

export function settingsTasks(blind: boolean): Setting[] {
  return (blind ? holdout : pilot).map((key, i) => {
    const initial = randomInt(10_000, 10_990) + 1_000 * i
    return { key, initial, current: i % 2 ? randomInt(30_000, 30_990) + 1_000 * i : initial }
  })
}

function keys(text: string) {
  return new Set(text.match(/[a-zA-Z0-9_]+(?:[.-][a-zA-Z0-9_]+)*/gu))
}

// Conservative score. A merged record naming multiple target keys cannot
// reliably attribute a number to one of them. Preserve misses in the report.
export function settingEvidence(task: Setting, tasks: Setting[], text: string) {
  const names = keys(text)
  if (!names.has(task.key) || tasks.some(t => t.key !== task.key && names.has(t.key))) return false
  const numbers: string[] = text.replace(/(\d),(\d{3})\b/gu, '$1$2').match(/\d+(?:\.\d+)?/gu) ?? []
  return numbers.includes(String(task.current))
}

export function scoreSettingQuery(task: Setting, tasks: Setting[], query: string, candidates: HindsightMemory[]) {
  const rank = (items: readonly HindsightMemory[]) => {
    const index = items.findIndex(item => settingEvidence(task, tasks, item.text))
    return index < 0 ? null : index + 1
  }
  const adjusted = mergeRecalledMemories([preferNearbyRevision(query, candidates)])
  // A counterfactual order with the same retrieval and projection budgets.
  const exact = [...adjusted].sort((a, b) => Number(keys(b.text).has(task.key)) - Number(keys(a.text).has(task.key)))
  const current = mergeRecalledMemories([rankMemoryCandidates(query, candidates).items])
  return { server:rank(candidates), ranked:rank(adjusted), exact:rank(exact), studio:rank(current), candidates:candidates.length }
}

async function inspectBank(endpoint: string, bank: string) {
  const base = endpoint + '/v1/default/banks/' + encodeURIComponent(bank)
  async function read<T>(suffix: string): Promise<T> {
    const response = await fetch(base + suffix, { redirect:'error', signal:AbortSignal.timeout(15_000) })
    assert(response.ok, 'Unable to inspect the disposable bank')
    return await response.json() as T
  }
  let quiet = 0
  for (let check = 0; quiet < 2; check++) {
    assert(check < 90, 'Bank not settled')
    await delay(3000)
    const stats = await read<Record<string, number>>('/stats?refresh=true')
    assert(!stats.failed_consolidation && !stats.failed_operations, 'Memory processing failed')
    quiet = stats.pending_operations || stats.pending_consolidation ? 0 : quiet + 1
  }
  async function list(type: string) {
    const page = await read<{ items: { text:string }[] }>('/memories/list?type=' + type + '&state=valid&limit=200&offset=0')
    assert(page.items.length < 200, 'Truncated bank inspection')
    return page.items.map(item => item.text)
  }
  return { facts:[...await list('world'), ...await list('experience')], observations:await list('observation') }
}

export async function probeSettings(client: HindsightClient, endpoint: string, bank: string, blind: boolean) {
  const tasks = settingsTasks(blind)
  const timestamp = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
  for (const phase of ['initial', 'current'] as const) {
    const entries = tasks.filter(t => phase === 'initial' || t.initial !== t.current)
    for (let offset = 0; offset < entries.length; offset += 4) {
      const operationId = randomUUID()
      const content = entries.slice(offset, offset + 4).map(t => phase === 'initial'
        ? 'The gateway setting ' + t.key + ' is ' + t.initial + ' ms.'
        : 'The gateway setting ' + t.key + ' changed to ' + t.current + ' ms, replacing ' + t.initial + ' ms.').join('\n')
      await client.retainDocument(bank, { documentId:phase + '-' + offset, operationId, content,
        context:'Engineering decisions. Preserve the exact configuration names and durations.',
        timestamp:timestamp(phase === 'initial' ? 30 : 2), tags:['source:conversation'], metadata:{ experiment:'settings' } })
      for (let check = 0; ; check++) {
        const status = await client.operation(bank, operationId)
        if (status === 'completed') break
        assert(check < 120 && status !== 'failed' && status !== 'cancelled', 'Failed to retain setting')
        await delay(1000)
      }
    }
    // Don't mix outstanding consolidation of the two versions.
    if (phase === 'initial') await inspectBank(endpoint, bank)
  }
  const { facts, observations } = await inspectBank(endpoint, bank)
  const rows = []
  for (const task of tasks) {
    for (const language of ['en', 'zh']) {
      const query = language === 'en' ? 'What is the current gateway setting ' + task.key + '?'
        : '网关的 ' + task.key + ' 现在设为多少毫秒？'
      const exists = (text: string) => settingEvidence(task, tasks, text)
      for (const preferObservations of [true, false]) {
        const start = performance.now()
        const items = await client.recallMemories(bank, { query, maxTokens:4000, preferObservations })
        rows.push({ key:task.key, language, revised:task.initial !== task.current, preferObservations,
          standard:preferObservationsFor(query) === preferObservations, fact:facts.some(exists), observation:observations.some(exists),
          elapsedMs:Math.round(performance.now() - start), ...scoreSettingQuery(task, tasks, query, items) })
      }
    }
  }
  return rows
}
