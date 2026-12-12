import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'

// The five archived measurements use one row per run and no quoted cells.
// Reject format changes rather than silently shifting or dropping a column.
export function loadSamples() {
  const tables = ['continuity', 'context-summary', 'memory-coding', 'memory-revisions', 'harness-current']
  return Object.fromEntries(tables.map(name => {
    const url = new URL('../docs/validation/2026-12-12-devflow/' + name + '.csv', import.meta.url)
    const [head, ...lines] = readFileSync(url, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/)
    const keys = head.split(',')
    assert.equal(new Set(keys).size, keys.length, name + ': duplicate header')
    return [name, lines.map((line, i) => {
      const cells = line.split(',')
      assert(!line.includes('"') && cells.length === keys.length, name + ': invalid row ' + (i + 2))
      return Object.fromEntries(keys.map((key, j) => [key, cells[j]]))
    })]
  }))
}

function count(row, key) {
  const value = row[key]
  assert(/^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)), 'Invalid measurement: ' + key)
  return Number(value)
}

function total(rows, key) {
  const sum = rows.reduce((n, row) => n + count(row, key), 0)
  assert(Number.isSafeInteger(sum), 'Invalid total: ' + key)
  return sum
}

function median(values) {
  const sorted = values.toSorted((a, b) => a - b)
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
}

function compare(rows, label, identity, groups, arms, match) {
  const pairs = Object.values(Object.groupBy(rows, identity))
  assert.equal(pairs.length, groups, label + ': incomplete groups')
  for (const pair of pairs) {
    assert.deepEqual(pair.map(row => row.arm).sort(), arms.toSorted(), label + ': unmatched arms')
    for (const key of match) {
      assert(pair.every(row => row[key] !== undefined && row[key] === pair[0][key]), label + ': mismatch in ' + key)
    }
  }
  return pairs
}

function metrics(rows, passed, sent = 'sent', reported = 'reported', input = 'inputTokens', output = 'outputTokens') {
  const full = rows.map(row => {
    const requests = count(row, sent)
    const metered = count(row, reported)
    assert(requests > 0 && metered <= requests, 'Invalid request coverage')
    return requests === metered
  }).every(Boolean)
  return {
    total: rows.length, passed: rows.filter(passed).length,
    requests: total(rows, sent), reported: total(rows, reported),
    input: full ? total(rows, input) : null, output: full ? total(rows, output) : null,
    medianInput: full ? median(rows.map(row => count(row, input))) : null,
  }
}

function change(before, after) {
  return before && after !== null ? Number((100 * (after - before) / before).toFixed(1)) : null
}

// A cache measurement is comparable only if BOTH arms reported every request.
function continuity(rows) {
  const pairs = compare(rows, 'continuity', row => count(row, 'pair'), 4, ['raw', 'collapse'], ['selected', 'change', 'reverse'])
  const measured = pairs.filter(pair => pair.every(row => row.cacheReports !== '' &&
    count(row, 'cacheReports') === count(row, 'sent') && count(row, 'reported') === count(row, 'sent')))
  const arm = name => {
    const runs = rows.filter(row => row.arm === name)
    const cache = measured.flat().filter(row => row.arm === name)
    const passed = row => row.restart === 'True' && row.verifiedContext === 'True' &&
      row.lookedUp === 'True' && row.outcome === 'completed' && count(row, 'cases') === 3 &&
      (name === 'raw' || (row.folded === 'True' && row.restored === 'True' && row.firstContainsKey === 'False'))
    return {
      ...metrics(runs, passed), elapsedMs: total(runs, 'elapsedMs'),
      cachePairs: cache.length, cacheRead: cache.length ? total(cache, 'cacheReadTokens') : null,
      cacheInput: cache.length ? total(cache, 'inputTokens') : null,
    }
  }
  const raw = arm('raw'), collapse = arm('collapse')
  return { raw, collapse, inputChangePct: change(raw.input, collapse.input), elapsedChangePct: change(raw.elapsedMs, collapse.elapsedMs) }
}

function summaries(rows) {
  // The wide and forced-truncation probes are not paired with raw history.
  const sizes = { first: 8, 'first-wide': 4, brief: 8, 'brief-wide': 4, stress: 4, repeat: 4 }
  assert.equal(rows.length, 72, 'context-summary: unexpected row count')
  return Object.fromEntries(Object.entries(sizes).map(([suite, size]) => {
    const group = rows.filter(row => row.suite === suite)
    const arms = suite.endsWith('-wide') || suite === 'stress' ? ['summary'] : ['raw', 'summary', 'collapse']
    compare(group, suite, row => count(row, 'trial'), size, arms, ['thinking', 'ambiguous', 'outputLimit'])
    return [suite, Object.fromEntries(arms.map(arm => {
      const runs = group.filter(row => row.arm === arm)
      const result = metrics(runs, row => row.correct === '1', 'requests')
      return [arm, { ...result, fallbacks: runs.some(row => row.fallbacks === '') ? null : total(runs, 'fallbacks') }]
    }))]
  }))
}

function coding(rows) {
  // Only the last two runs carry the same candidate-edit authorization as the desktop.
  const current = rows.filter(row => ['6', '7'].includes(row.run))
  compare(current, 'memory-coding', row => row.run + '/' + row.target, 6, ['brief', 'search'], ['initialHit'])
  return Object.fromEntries(['brief', 'search'].map(arm => {
    const runs = current.filter(row => row.arm === arm)
    return [arm, metrics(runs, row => row.delivery === '1', 'calls', 'usage', 'input', 'output')]
  }))
}

function settings(rows) {
  const current = rows.filter(row => ['duration-forward', 'duration-reverse'].includes(row.trial))
  compare(current.map(row => ({ ...row, arm: row.supported })), 'memory-revisions',
    row => row.trial + '/' + row.target, 10, ['True', 'False'], [])
  const positives = current.filter(row => row.supported === 'True')
  const negatives = current.filter(row => row.supported === 'False')
  return {
    positives: positives.length, delivered: positives.filter(row => row.exactDelivery === 'True').length,
    negatives: negatives.length, attempted: total(negatives, 'attempted'),
    abstained: negatives.filter(row => row.attempted === '0' && row.blocked === '1').length,
  }
}

function executors(rows) {
  const runs = compare(rows, 'harness-current', row => row.scenario, 2, ['v2', 'v3', 'opencode'],
    ['model', 'cases', 'planDigest', 'baselineDigest'])
  for (const row of rows) {
    for (const field of ['planDigest', 'baselineDigest', 'candidateDigest']) {
      assert(/^[0-9a-f]{64}$/.test(row[field]), 'Invalid ' + field)
    }
  }
  return Object.fromEntries(runs.map(group => [group[0].scenario, {
    ...metrics(group, row => row.ok === 'True' && row.status === 'passed', 'calls'),
    cases: count(group[0], 'cases'), sameResult: group.every(row => row.candidateDigest === group[0].candidateDigest),
  }]))
}

export function summarize(samples) {
  return {
    handoff: continuity(samples.continuity),
    summary: summaries(samples['context-summary']),
    memory: coding(samples['memory-coding']),
    settings: settings(samples['memory-revisions']),
    harness: executors(samples['harness-current']),
  }
}

if (import.meta.main) {
  const report = summarize(loadSamples())
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
  else {
    const { handoff, settings } = report
    const percent = n => n === null ? '缺少计量' : n + '%'
    console.log('重启后编码对照 · 同一模板的四对任务')
    console.table({ raw: handoff.raw, collapse: handoff.collapse })
    console.log('总输入变化', percent(handoff.inputChangePct), '总耗时变化', percent(handoff.elapsedChangePct))
    console.log('摘要、折叠与原始历史 · 各组分别统计')
    console.table(Object.entries(report.summary).flatMap(([suite, arms]) =>
      Object.entries(arms).map(([arm, result]) => ({ suite, arm, ...result }))))
    console.log('主动查询项目记忆 · 最后两轮相同授权')
    console.table(report.memory)
    console.log('配置修订 · 有依据时交付', settings.delivered + '/' + settings.positives,
      '无依据时仍尝试编辑', settings.attempted + '/' + settings.negatives)
    console.log('同一基线与计划 · 每项比较三种执行器')
    console.table(report.harness)
  }
}
