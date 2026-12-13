/** Opt-in batch for one frozen contiguous range. Send only JSON reports to stdout.
 * Do not auto-repeat failures, conceal missing usage, or print child diagnostics. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { schedule, reserveCny } from './protocol.ts'

const [mode, first, until, floor, ...rest] = process.argv.slice(2)
const paid = mode === '--deepseek'
const key = paid ? process.env.DEEPSEEK_API_KEY : undefined
delete process.env.DEEPSEEK_API_KEY
const tasks = schedule()
const start = Number(first),
  end = Number(until),
  minimum = Number(floor)
assert(
  (paid || mode === '--fixture') &&
    !rest.length &&
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    start < end &&
    end <= tasks.length &&
    (paid ? key && Number.isFinite(minimum) && minimum >= 0 : floor === undefined),
  'Use --fixture FIRST UNTIL or --deepseek FIRST UNTIL MIN_REMAINING_CNY; indices are zero-based, UNTIL exclusive',
)

async function admitted() {
  if (!paid) return true
  try {
    const r = await fetch('https://api.deepseek.com/user/balance', {
      redirect: 'error',
      headers: { authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(15000),
    })
    const j = (await r.json()) as {
      is_available: boolean
      balance_infos?: Array<{ currency: string; total_balance: string }>
    }
    const available = Number(j.balance_infos?.find((b) => b.currency === 'CNY')?.total_balance)
    return r.ok && j.is_available && Number.isFinite(available) && available > minimum + reserveCny
  } catch {
    return false
  }
}
for (const task of tasks.slice(start, end)) {
  if (!(await admitted())) {
    console.error(JSON.stringify({ pause: 'balance-unconfirmed-or-reserved', next: task.index }))
    process.exitCode = 2
    break
  }
  const p = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/harness-delivery-live.mts', mode!, '--bench=' + task.id, task.arm],
    {
      encoding: 'utf8',
      timeout: 600_000,
      maxBuffer: 512 * 1024,
      env: { ...process.env, ...(paid && { DEEPSEEK_API_KEY: key }) },
    },
  )
  // Never emit error bodies from the model, runtime or child process.
  let row
  try {
    row = JSON.parse(p.stdout)
  } catch {
    /* fail closed below */
  }
  if (
    !row ||
    row.arm !== task.arm ||
    row.scenario !== task.id ||
    row.provider !== (paid ? 'deepseek' : 'fixture') ||
    (p.status !== 0 && p.status !== 1) ||
    row.ok !== (p.status === 0)
  ) {
    console.error(
      JSON.stringify({
        pause: 'missing-or-invalid-receipt',
        index: task.index,
        id: task.id,
        arm: task.arm,
        status: p.status,
      }),
    )
    process.exitCode = 3
    break
  }
  console.log(
    JSON.stringify({
      index: task.index,
      fingerprint: task.fingerprint,
      split: task.split,
      category: task.category,
      ...row,
    }),
  )
}
