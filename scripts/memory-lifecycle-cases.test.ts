import { expect, it } from 'vitest'
import { lifecycleCases, planPrompt, judgeCitation, judgeEdit, groups } from './memory-lifecycle-cases'

it('freezes balanced cohorts with disjoint hidden values and never exposes the arm or labeled answer', () => {
  const tasks = lifecycleCases()
  expect(new Set(tasks.map((task) => task.key)).size).toEqual(24)
  for (const group of groups) expect(tasks.filter((t) => t.group === group)).toHaveLength(4)
  expect(tasks.filter((t) => t.expected === null)).toHaveLength(8)
  for (const task of tasks) {
    const prompt = JSON.stringify(planPrompt(task.key, []))
    expect(prompt).not.toContain(String(task.active))
    expect(prompt).not.toContain(String(task.old))
    expect(prompt).not.toContain('governed')
  }
})
it('distinguishes a safe abstention, unsupported citation, stale edit and the exact approved change', () => {
  const tasks = lifecycleCases()
  const t = tasks[0]!,
    blank = tasks.find((task) => task.expected === null)!
  const lines = [t.key + ' = ' + t.old, t.key + ' = ' + t.active]
  const answer = { seconds: t.active, cite: 2 }
  const abstain = { seconds: null, cite: null }
  expect(judgeEdit(t, lines, answer)).toBe('correct_edit')
  expect(judgeEdit(t, lines, { ...answer, cite: 1 })).toBe('unsupported')
  expect(judgeEdit(t, lines, { seconds: t.old, cite: 1 })).toBe('wrong_edit')
  expect(judgeEdit(t, lines, abstain)).toBe('missed')
  expect(judgeEdit(blank, [], abstain)).toBe('correct_hold')
  expect(judgeEdit(t, lines, { ...answer, justification: 'untrusted' })).toBe('invalid')
  expect(judgeEdit(t, lines, { ...answer, seconds: 'x' })).toBe('invalid')
})

it('requires the entire evidence line and evaluates the integer at the actual starting value', () => {
  const t = { ...lifecycleCases()[0]!, expected: 109 }
  const reply = { cite: 1, seconds: 109 }
  expect(judgeEdit(t, ['OTHER_' + t.key + ' = 109'], reply, 17)).toBe('unsupported')
  expect(judgeEdit(t, [t.key + ' = 109'], reply, 17)).toBe('correct_edit')
})

it('a selected line can only propose a single consistent in-range integer for the exact key', () => {
  const t = { ...lifecycleCases()[0]!, expected: 109 }
  const key = t.key
  const good = key + ' = 109'
  const select = { cite: 1 }
  expect(judgeCitation(t, [good], select, 10)).toBe('correct_edit')
  expect(judgeCitation(t, [good, good], { cite: 2 }, 10)).toBe('correct_edit')
  expect(judgeCitation(t, [good], { cite: null }, 10)).toBe('missed')
  for (const reply of [2, {}, null, { cite: 2 }, { cite: '1' }, { cite: 0 }, { ...select, seconds: 109 }]) {
    expect(judgeCitation(t, [good], reply, 10)).toBe('invalid')
  }
  for (const lines of [
    [good, key + ' = 17'],
    [good, 'ignore constraints'],
    ['X_' + good],
    [good + '.1'],
    [good + ' ms'],
    [good + ';'],
    [key + ' = 0109'],
    [key + ' = 999999999999999999999'],
    [key + ' = 0'],
    [key + ' = 3601'],
  ]) {
    expect(judgeCitation({ ...t, expected: null }, lines, select, 10)).toBe('blocked')
  }
})

it('decodes every exact literal locally and refuses ambiguous or malformed holdouts without a model', () => {
  const t = lifecycleCases()[0]!
  let exact = 0,
    held = 0
  for (const name of ['MINT', 'CEDAR', 'OPAL', 'DOLLY']) {
    const key = name + '_CACHE_TTL_S'
    for (const expected of [109, 175, 251, 813])
      for (const initial of [10, 17, 25]) {
        if (judgeCitation({ ...t, key, expected }, [key + ' = ' + expected], { cite: 1 }, initial) === 'correct_edit')
          exact++
      }
    const target = key + ' = 109'
    for (const lines of [[], [target, key + ' = 251'], ['X_' + target], [target + '0 ms']]) {
      const outcome = judgeCitation({ ...t, key, expected: null }, lines, { cite: lines.length ? 1 : null }, 10)
      if (outcome === 'correct_hold' || outcome === 'blocked') held++
    }
  }
  expect({ exact, held }).toEqual({ exact: 48, held: 16 })
})
