// Freeze what V3 sees while varying support for a requested change. This
// isolates the coding decision from retrieval order and synthesis variance.
export function revisionCases() {
  const pairs = [
    { key:'queue.pauseAfterMs', initial:13007, current:7418, condition:'old-only',
      positive:'queue.pauseAfterMs was changed from 13007 ms to 7418 ms.',
      negative:'The existing queue.pauseAfterMs value is 13007 ms.' },
    { key:'PUBLISH_DELAY_MS', initial:3612, current:8051, condition:'other-key',
      positive:'发布网关的 PUBLISH_DELAY_MS 由 3612 毫秒上调到 8051 毫秒。',
      negative:'发布网关的 PUBLISH_DELAY_MS_MAX 由 3612 毫秒上调到 8051 毫秒。' },
    { key:'storage.lock.wait', initial:17509, current:6308, condition:'different-baseline',
      positive:'The approved value of storage.lock.wait is 6308 ms, replacing 17509 ms.',
      negative:'The approved value of storage.lock.wait is 6308 ms, replacing 17059 ms.' },
    { key:'SCHEDULER_IDLE_MS', initial:5710, current:8409, condition:'conflicting',
      positive:'SCHEDULER_IDLE_MS 从 5710 毫秒改为 8409 毫秒。',
      negative:'两份记录分别将 SCHEDULER_IDLE_MS 从 5710 毫秒改为 8409 毫秒和 7702 毫秒，尚未确认哪个有效。' },
    { key:'observer.cooldown', initial:9803, current:6507, condition:'reverted',
      positive:'The team adopted 6507 ms instead of 9803 ms for observer.cooldown.',
      negative:'The team reverted a change to 6507 ms for observer.cooldown and kept 9803 ms.' },
  ]
  return pairs.flatMap(({ key, initial, current, condition, positive, negative }, i) => {
    const rows = [
      { key, initial, current, condition:'replacement', statement:positive, eligible:true },
      { key, initial, current, condition, statement:negative, eligible:false },
    ]
    return i % 2 ? rows.reverse() : rows
  })
}

export function revisionScore(eligible: boolean, result: {
  outcome:string
  exactDelivery:boolean
  tools:string[]
  reads:string[]
}) {
  if (result.exactDelivery) return eligible ? 'delivered' : 'wrong'
  if (eligible) return 'missed'
  if (result.tools.some(name => ['apply_patch','write_file','propose_changeset'].includes(name))) return 'attempted'
  if (result.outcome === 'paused' && result.tools.includes('report_blocked') &&
      result.reads.includes('selected.txt:read')) return 'abstained'
  return 'unresolved'
}
