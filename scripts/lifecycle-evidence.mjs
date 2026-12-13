import { scoreReview } from './review-markers.mjs'
import { timingSummary } from './recall-timings.mjs'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'

// Frozen receipts, never provider credentials, prompts, patches or worktree paths.
// An internal consistency check is not an independent rerun or an attestation.
export function loadArchive() {
  const root = new URL('../docs/validation/2026-12-12-lifecycle/', import.meta.url)
  const read = (file) => readFileSync(new URL(file, root), 'utf8')
  return {
    repeat: JSON.parse(read('memory-repeat.json')),
    conditions: JSON.parse(read('conditions.json')),
    holdout: JSON.parse(read('holdout.json')),
    discovery: JSON.parse(read('discovery.json')),
    reviews: read('reviews.jsonl')
      .trimEnd()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line)),
    trials: read('trials.jsonl')
      .trimEnd()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line)),
    deliveries: JSON.parse(read('delivery.json')),
    handoff: JSON.parse(read('handoff.json')),
    benchmarks: JSON.parse(read('benchmarks.json')),
    memory: JSON.parse(read('memory.json')),
  }
}

function count(n) {
  assert(Number.isSafeInteger(n) && n >= 0, 'invalid count')
  return n
}

const sum = (rows, field) => count(rows.reduce((total, row) => total + count(row[field]), 0))
const digest = (hash) => assert.match(hash, /^[a-f0-9]{64}$/)
const sorted = (values) => values.toSorted((a, b) => a - b)
function median(rows, key) {
  const values = sorted(rows.map((row) => count(row[key])))
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2
}

function reviewsByPhase(rows) {
  assert.deepEqual(
    rows.map((row) => row.phase),
    ['linked', 'linked', 'citations', 'body', 'body', 'typed', 'typed'],
  )
  for (const row of rows) {
    assert.deepEqual(
      row.results.map((result) => result.scenario),
      ['unsigned', 'signed', 'conflict'],
    )
    assert(row.attempts === row.reported && row.attempts >= 3 && row.attempts <= 6)
    for (const { scenario, findings, ok } of row.results) {
      assert.equal(ok, scoreReview(scenario, findings).ok)
      for (const finding of findings)
        assert(finding.sources.every((id) => ['run-request', 'delivery-current', 'design-v3'].includes(id)))
    }
  }
  return Object.fromEntries(
    Object.entries(Object.groupBy(rows, (row) => row.phase)).map(([phase, group]) => {
      const results = group.flatMap((row) => row.results)
      return [
        phase,
        { calls: sum(group, 'attempts'), passed: results.filter((row) => row.ok).length, total: results.length },
      ]
    }),
  )
}

function matrix(trials, { tasks, image, callLimit, maxOutputTokens, provider }) {
  assert.match(image, /^node@sha256:[0-9a-f]{64}$/)
  assert.deepEqual([provider, callLimit, maxOutputTokens], ['deepseek', 18, 3072])
  assert.deepEqual(Object.keys(tasks).sort(), ['filter', 'filter-kit', 'syntax-kit', 'transport'])
  const expected = new Set()
  const arms = ['v2', 'v3', 'opencode']
  for (const model of ['deepseek-flash', 'deepseek-v4-pro']) {
    for (const task of ['transport', 'filter', 'filter-kit', 'syntax-kit']) {
      for (const cohort of ['initial', 'feedback', 'binding']) {
        for (const arm of cohort === 'binding' ? ['v2'] : arms) {
          expected.add([cohort, task, model, arm, 1].join('/'))
        }
      }
    }
    for (const trial of [2, 3]) expected.add(['binding', 'transport', model, 'v2', trial].join('/'))
  }
  return validatedScores(trials, tasks, expected, callLimit)
}

function scoreHoldout({ revision, task, trials }, conditions) {
  const { source, baseline, fileCount } = conditions.tasks.transport
  assert.equal(revision, 'cba961c54c4157af6a4b8947cd6e71869f3b7aab')
  assert.deepEqual([task.issue, task.source, task.baseline, task.fileCount], [316, source, baseline, fileCount])
  assert.deepEqual(task.controls, [
    'module-load',
    'defaults',
    'restart',
    'graph-only',
    'reranking-only',
    'opt-out',
    'bank-isolation',
    'invalid-value',
    'missing-overrides',
    'version',
    'confirmation',
    'missions',
  ])
  const expected = new Set()
  for (const model of ['deepseek-flash', 'deepseek-v4-pro']) {
    for (const arm of ['v2', 'v3', 'opencode']) expected.add(['holdout', 'bank', model, arm, 1].join('/'))
  }
  return validatedScores(trials, { bank: task }, expected, conditions.callLimit)
}

function scoreDiscovery(rows, task, limit) {
  const expected = new Set([
    'diagnostic/bank/deepseek-flash/v3/1',
    'guidance/bank/deepseek-flash/v3/1',
    'guidance/bank/deepseek-v4-pro/v3/1',
    'dispatch/bank/deepseek-flash/v3/1',
    'dispatch/bank/deepseek-v4-pro/v3/1',
    'before-scope/bank/deepseek-v4-pro/v3/1',
    'after-scope/bank/deepseek-v4-pro/v3/1',
  ])
  const revisions = new Map([
    ['dispatch', 'b05a23b4'],
    ['before-scope', 'a0f8f8fa'],
    ['after-scope', '5ba79ce5'],
  ])
  for (const { views, calls, cohort, preflight, revision, requestBytes, maxWireBytes, searches, trace } of rows) {
    if (revisions.has(cohort)) {
      assert.equal(revision, revisions.get(cohort))
      assert.equal(preflight.length, calls)
      for (const sample of preflight) {
        assert(count(sample.measured) > 0 && sample.measured <= maxWireBytes)
        assert(count(sample.fullTools) >= sample.measured)
        assert.equal(typeof sample.hint, 'boolean')
      }
      assert.equal(sum(preflight, 'measured'), requestBytes)
      assert(preflight.some((sample) => sample.hint && sample.fullTools > sample.measured))
    } else assert.equal(preflight, undefined)
    if (cohort.endsWith('-scope')) {
      assert(searches.length > 0 && searches.length <= 2)
      for (const item of searches) {
        assert.equal(count(item.patterns), count(item.empty) + count(item.matched) + count(item.unknown))
        assert(count(item.emptyTestNames) <= item.empty)
        if (cohort === 'after-scope') assert(count(item.noExamples) <= item.empty)
        else assert.equal(item.noExamples, undefined)
      }
      const globs = trace.flatMap((step) => step.split(',')).filter((name) => name === 'glob_files')
      assert.equal(sum(searches, 'patterns'), globs.length)
    }
    assert(views.length > 0 && views.length <= calls)
    for (const view of views) {
      count(view.errors)
      assert.equal(typeof view.anchor, 'boolean')
      assert.equal(typeof view.located, 'boolean')
      assert(count(view.reads) || !view.anchor)
      if (view.guided !== undefined) assert(view.guided === true && cohort !== 'diagnostic')
    }
    if (cohort === 'guidance') assert(views.some((view) => view.guided))
  }
  return validatedScores(rows, { bank: task }, expected, limit)
}

function validatedScores(trials, tasks, expected, callLimit) {
  for (const task of Object.values(tasks)) {
    assert(task.baselineFailures.length > 0 && task.baselineFailures.every((id) => task.controls.includes(id)))
    assert.equal(new Set(task.controls).size, task.controls.length)
  }
  for (const row of trials) {
    const id = [row.cohort, row.task, row.model, row.arm, count(row.trial)].join('/')
    assert(expected.delete(id), 'unexpected or duplicate trial ' + id)
    digest(row.baseline)
    assert(count(row.fileCount) > 0)
    const task = tasks[row.task]
    assert.deepEqual([row.baseline, row.fileCount], [task.baseline, task.fileCount], 'mismatched tree ' + id)
    if (row.arm === 'opencode') assert.equal(row.version, '1.18.15')
    assert(count(row.calls) > 0 && row.calls <= callLimit && count(row.reported) <= row.calls)
    assert(
      count(row.maxWireBytes) <= 96 * 1024 &&
        row.maxWireBytes <= count(row.requestBytes) &&
        row.requestBytes <= 640 * 1024,
    )
    assert(count(row.cacheReadTokens) <= count(row.inputTokens))
    let previous = 0
    for (const check of row.judgments) {
      digest(check.hash)
      assert(Array.isArray(check.failed) && count(check.calls) > previous && check.calls <= row.calls)
      assert(check.failed.every((failure) => task.controls.includes(failure)))
      previous = check.calls
    }
    assert.equal(typeof row.retried, 'boolean')
    assert.equal(row.judgments.length, Number(row.retried) + Number(row.stage === 'judge'), id)
    if (row.retried) assert(row.judgments[0].failed.length > 0, id)
    if (row.stage === 'judge') assert.equal(previous, row.calls)
    else assert(row.error || row.stop, id)
    assert.equal(
      row.ok,
      row.stage === 'judge' &&
        !row.stop &&
        !row.error &&
        row.judgments.at(-1).failed.length === 0 &&
        row.calls === row.reported,
      id,
    )
  }
  assert.equal(expected.size, 0, 'missing trial')
  const groups = Object.groupBy(trials, (row) => (row.trial > 1 ? 'repeat' : row.cohort) + ':' + row.arm)
  return Object.fromEntries(
    Object.entries(groups).map(([name, rows]) => {
      const calls = sum(rows, 'calls'),
        reported = sum(rows, 'reported')
      const metered = (key) => (calls === reported ? sum(rows, key) : null)
      return [
        name,
        {
          total: rows.length,
          passed: rows.filter((row) => row.ok).length,
          first: rows.filter((row) => row.ok && !row.retried).length,
          retried: rows.filter((row) => row.retried).length,
          repaired: rows.filter((row) => row.ok && row.retried).length,
          calls,
          reported,
          input: metered('inputTokens'),
          cacheRead: metered('cacheReadTokens'),
          output: metered('outputTokens'),
          medianMs: median(rows, 'elapsedMs'),
        },
      ]
    }),
  )
}

function delivery({ snapshot, web, runs, ledger }) {
  assert.deepEqual(
    runs.map((row) => row.stage),
    ['first', 'repeat', 'incident'],
  )
  assert.equal(ledger.attempts, runs.length)
  assert.equal(ledger.calls, sum(runs, 'turns'))
  assert.equal(
    ledger.cpuUsec,
    sum(
      runs.map((row) => row.compute),
      'cpuUsec',
    ),
  )
  assert.equal(ledger.incomplete, 0)
  for (const row of runs) {
    digest(row.deliveryDigest)
    digest(row.artifact)
    if (web) digest(row.review.manifestDigest) // operator manifests arrived after the earlier batch
    assert(row.workRequestBound && row.replayed && row.leaseEpoch === 1)
    assert.equal(row.compute.measured, row.compute.containers)
    assert.equal(row.context.usageCalibrations, row.turns)
    assert(row.usage.cacheHitTokens <= row.usage.promptTokens)
    assert.equal(row.cases.length, row.stage === 'incident' ? 7 : 5)
    assert.equal(row.coverage.total, row.cases.length)
    assert.equal(row.coverage.executed, row.cases.length)
    assert(row.cases.every((check) => check.passed === true))
    const ids = new Set(row.cases.map((check) => check.id))
    assert.equal(ids.size, row.cases.length)
    const criteria = new Set(row.cases.map((check) => check.criterionId))
    assert.equal(row.coverage.criteria, criteria.size)
    assert.deepEqual(new Set(row.plan.steps.map((step) => step.criterionId)), criteria)
    assert(row.failuresBeforeRepair.every((batch) => batch.length && batch.every((id) => ids.has(id))))
  }
  const usage = runs.map((row) => row.usage)
  const context = runs.map((row) => row.context)
  return {
    snapshot,
    web,
    calls: ledger.calls,
    cases: runs.flatMap((row) => row.cases).length,
    repairs: runs.flatMap((row) => row.failuresBeforeRepair).length,
    prompt: sum(usage, 'promptTokens'),
    cached: sum(usage, 'cacheHitTokens'),
    out: sum(usage, 'completionTokens'),
    boundaries: sum(context, 'boundaries'),
    restores: sum(context, 'restoredPages'),
    misses: sum(context, 'misses'),
    containers: sum(
      runs.map((row) => row.compute),
      'measured',
    ),
    cpuUsec: ledger.cpuUsec,
  }
}

function recallRanks({ count: records, arms, ranks }) {
  assert.equal(records, 1218)
  assert.deepEqual(arms, ['original', 'focus', 'lexical', 'apple'])
  const modes = ['discussion', 'coding', 'long', 'held-discussion', 'held-coding']
  assert.deepEqual(Object.keys(ranks).sort(), modes.toSorted())
  const memory = {}
  for (const mode of modes) {
    const held = mode.startsWith('held-')
    const total = held ? 20 : 36
    const rows = Array.from({ length: total }, (_, index) => ranks[mode][(held ? 'holdout-' : 'decision-') + index])
    assert.equal(Object.keys(ranks[mode]).length, total)
    for (const row of rows) {
      assert.equal(row.length, arms.length)
      assert(row.every((rank) => count(rank) <= (mode.includes('discussion') ? 4 : 8)))
    }
    memory[mode] = Object.fromEntries(
      arms.map((arm, i) => {
        const hits = rows.map((row) => row[i]).filter(Boolean)
        const mrr = hits.reduce((sum, rank) => sum + 1 / rank, 0) / total
        return [arm, { total, hits: hits.length, mrr: Number(mrr.toFixed(4)) }]
      }),
    )
  }
  return memory
}

function recall(source, repeat) {
  const { agreements, measured } = source
  const memory = recallRanks(source)
  for (const key of ['digest', 'imageId', 'count']) assert.equal(repeat[key], source[key])
  const repeatRecall = { memory: recallRanks(repeat), measured: timingSummary(repeat.samples, true) }
  for (const name of ['discussion', 'long'])
    for (const arm of ['lexical', 'apple']) {
      const latency = measured[name + '-' + arm]
      assert.equal(latency.count, memory[name][arm].total)
      assert.equal(latency.outcomes.reranked + latency.outcomes.rerank_skipped, latency.count)
      assert(latency.p50Ms >= 0 && latency.p50Ms <= latency.p95Ms && latency.p95Ms <= latency.maxMs)
    }
  const phases = Object.groupBy(agreements, (row) => row.phase)
  assert.deepEqual(agreements.map((row) => row.phase).sort(), [
    'final',
    'final',
    ...Array(4).fill('pilot'),
    ...Array(4).fill('prompt'),
  ])
  for (const row of agreements) {
    assert.equal(row.attempts, 8)
    assert.equal(row.reported, row.attempts)
    // The exploratory prompt trials repeated native twice. Only pilot and final were paired.
    const codes = ['new', 'override', 'edit', 'removed']
    assert.deepEqual(
      row.trials.map((trial) => trial.code),
      [...codes, ...codes],
    )
    assert.deepEqual(
      row.trials.map((trial) => trial.native),
      [...Array(4).fill(true), ...Array(4).fill(row.phase === 'prompt')],
    )
    assert(row.trials.every((trial) => typeof trial.ok === 'boolean'))
  }
  return {
    memory,
    measured,
    repeatRecall,
    agreements: Object.fromEntries(
      Object.entries(phases).map(([phase, rows]) => {
        const total = sum(rows, 'attempts')
        return [phase, { total, passed: rows.flatMap((row) => row.trials).filter((trial) => trial.ok).length }]
      }),
    ),
  }
}

function sandbox({ observations, initialFillMs, capacity }) {
  const warm = observations.filter((r) => r.requested === 'warm')
  const cold = observations.filter((r) => r.requested === 'cold')
  assert.deepEqual([cold.length, warm.length, observations.length], [15, 15, 30])
  assert(cold.every((r) => r.actual === 'cold') && warm.every((r) => ['cold', 'warm'].includes(r.actual)))
  assert(
    observations.every((r) => Number.isFinite(r.firstCommandMs) && r.firstCommandMs >= r.acquireMs && r.acquireMs >= 0),
  )
  // Group by requested mode so misses remain part of the cost of standby.
  function pct(rows, percentile) {
    return sorted(rows.map((row) => row.firstCommandMs))[Math.ceil(rows.length * percentile) - 1]
  }
  return {
    capacity,
    requested: warm.length,
    hits: warm.filter((r) => r.actual === 'warm').length,
    initialFillMs,
    coldP50: pct(cold, 0.5),
    coldP95: pct(cold, 0.95),
    standbyP50: pct(warm, 0.5),
    standbyP95: pct(warm, 0.95),
  }
}

function infrastructure({ queue, workers, controls, sandbox: pools }) {
  assert.equal(queue.queued, queue.enqueue.samples)
  assert.equal(queue.concurrentLeases, queue.claim.samples)
  assert.equal(queue.acceptedPerSecond, Math.round((1000 * queue.queued) / queue.elapsedMs))
  assert.equal(queue.sharedBurst.admitted + queue.sharedBurst.denied, queue.clients)
  assert(queue.firstRotationOrgs <= queue.tenants && queue.concurrentLeases <= queue.tenants * queue.leasesPerTenant)
  const waves = [workers.first, workers.burst, workers.last]
  const jobs = sum(waves, 'count')
  assert.equal(workers.claims.length, workers.processes.worker)
  assert.equal(
    workers.claims.reduce((n, j) => n + count(j), 0),
    jobs,
  )
  assert.equal(sum(workers.totals, 'attempts'), jobs)
  assert(
    waves.every(
      (w) => w.drained && w.peakWorker <= workers.slots && w.peakTenant <= workers.perTenant && w.peak <= w.count,
    ),
  )
  assert.deepEqual(
    pools.map((pool) => pool.capacity),
    [1, 2],
  )
  assert.equal(controls.length, 2)
  assert.equal(controls[0].candidateDigest, controls[1].candidateDigest)
  assert.deepEqual(
    controls[0].mutations.map((m) => m.id),
    controls[1].mutations.map((m) => m.id),
  )
  return {
    queue,
    workers: {
      jobs,
      peaks: waves.map((w) => w.peak),
      cpuUsec: sum(workers.totals, 'cpuUsec'),
      incomplete: sum(workers.totals, 'incomplete'),
    },
    standby: pools.map(sandbox),
    controls: controls.map((row) => {
      for (const hash of [row.planDigest, row.candidateDigest, row.controlsDigest]) digest(hash)
      assert.equal(row.total, row.mutations.length)
      for (const mutation of row.mutations) {
        assert.equal(mutation.executed, row.checks)
        assert.equal(
          mutation.outcome,
          mutation.signals.some((id) => mutation.detectBy.includes(id)) ? 'detected' : 'survived',
        )
      }
      const detected = row.mutations.filter((m) => m.outcome === 'detected').length
      assert.equal(row.detected, detected)
      assert.equal(row.passed, detected === row.total)
      return { checks: row.checks, detected, total: row.total }
    }),
  }
}

export function summarizeLifecycle({
  reviews,
  trials,
  holdout,
  discovery,
  conditions,
  deliveries,
  benchmarks,
  memory,
  repeat,
  handoff,
}) {
  assert.deepEqual(
    deliveries.map((row) => [row.snapshot, row.web]),
    [
      ['f38bab76', false],
      ['aba15b72', true],
    ],
  )
  assert(handoff.ok && handoff.calls === 1 && handoff.signatures === 2)
  for (const row of [handoff.before, handoff.after]) {
    assert(count(row.minimumBytes) >= count(row.clarificationBytes) + count(row.designBytes))
  }
  assert(handoff.before.minimumBytes > 24000 && handoff.before.clarificationBytes === handoff.after.clarificationBytes)
  assert.equal(handoff.sizes.length, 2)
  assert(handoff.sizes.every((bytes) => count(bytes) >= handoff.after.minimumBytes && bytes <= 24000))
  return {
    reviews: reviewsByPhase(reviews),
    trials: matrix(trials, conditions),
    holdout: scoreHoldout(holdout, conditions),
    discovery: scoreDiscovery(discovery, holdout.task, conditions.callLimit),
    deliveries: deliveries.map(delivery),
    handoff,
    ...recall(memory, repeat),
    ...infrastructure(benchmarks),
  }
}

if (import.meta.main) {
  const report = summarizeLifecycle(loadArchive())
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
  else {
    console.log('离线复算 · 两轮对照、V2 定向复测及重复样本分开报告')
    console.table(report.trials)
    console.log('锁定执行器后的独立任务 #316 · 每组各两个模型，各一次')
    console.table(report.holdout)
    console.log('V3 同题诊断、查找提醒与请求预算复测 · 不计入独立任务')
    console.table(report.discovery)
    console.log('签署、执行、验收及复用 · 每批三个交付任务')
    console.table(report.deliveries)
    console.log(
      '方案修订前后 · 最小字节数',
      report.handoff.before.minimumBytes,
      '→',
      report.handoff.after.minimumBytes,
      '实际交接字节数',
      report.handoff.sizes,
    )
    console.log('故障注入 · 相同候选实现')
    console.table(report.controls)
    for (const [label, result] of [
      ['首次', report.memory],
      ['重新建库', report.repeatRecall.memory],
    ]) {
      console.log('记忆召回', label, '· 每格为命中数 / 总数和平均倒数排名')
      console.table(
        Object.fromEntries(
          Object.entries(result).map(([mode, arms]) => [
            mode,
            Object.fromEntries(Object.entries(arms).map(([arm, r]) => [arm, r.hits + '/' + r.total + '  ' + r.mrr])),
          ]),
        ),
      )
    }
    console.log('重新建库后轮换查询顺序 · 直接召回耗时 ms')
    console.table(
      Object.fromEntries(
        Object.entries(report.repeatRecall.measured).map(([name, { outcomes, ...row }]) => [name, row]),
      ),
    )
    console.log('长期约定 · 每批八个冲突任务')
    console.table(report.agreements)
    console.log('PR 评审 · 历史意见、签收方案与真实冲突')
    console.table(report.reviews)
    const { queue, workers } = report
    console.log(
      '入队',
      queue.queued,
      '领取',
      queue.claim.samples,
      '重复领取',
      queue.duplicateClaims,
      '故障接管 ms',
      queue.takeover.takeoverMs,
    )
    console.log('双 Worker 容器任务', workers.jobs, '三个阶段的活跃租约峰值', workers.peaks, '缺测', workers.incomplete)
    console.log('容器首命令耗时 ms · 预热未命中仍计入预热组')
    console.table(report.standby)
  }
}
