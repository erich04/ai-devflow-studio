import { describe, expect, it } from 'vitest'
import { isTrivialReply, RECALL_INTENTS_MAX, splitRecallIntents } from './recall-intents'

describe('recall intents', () => {
  it('splits a request that asks for several things into its clauses', () => {
    expect(splitRecallIntents('撤销窗口现在是多少秒？代码注释用什么语言写？')).toEqual(['撤销窗口现在是多少秒', '代码注释用什么语言写'])
    expect(splitRecallIntents('删除任务时需要注意什么，每页加载多少条任务')).toEqual(['删除任务时需要注意什么', '每页加载多少条任务'])
    expect(splitRecallIntents('把归档的撤销时长设成和删除一样；另外注释按项目约定的语言写。只改这个文件。'))
      .toEqual(['把归档的撤销时长设成和删除一样', '注释按项目约定的语言写'])
    expect(splitRecallIntents('Set the archive undo window to the delete one, and write comments in the agreed language.'))
      .toEqual(['Set the archive undo window to the delete one', 'and write comments in the agreed language'])
  })

  it('looks up the referenced property when a request copies an existing value', () => {
    expect(splitRecallIntents('把归档的撤销时长设成和删除任务的撤销窗口相同的时长（以我们最后商定的为准），注释按项目约定的语言写。'))
      .toEqual(['删除任务的撤销窗口时长', '注释按项目约定的语言写'])
    expect(splitRecallIntents('批量导出使用与单条导出相同的格式')).toEqual(['单条导出格式'])
  })

  it('leaves a single ask whole and drops fragments too short to search', () => {
    expect(splitRecallIntents('撤销窗口现在是多少秒？')).toEqual([])
    expect(splitRecallIntents('How long is the undo window after deleting a task?')).toEqual([])
    expect(splitRecallIntents('好的，谢谢')).toEqual([])
    expect(splitRecallIntents('')).toEqual([])
  })

  it('does not spend a query on edit scope, but keeps substantive questions about files', () => {
    expect(splitRecallIntents('实现同步重试，次数和上限按我们定好的来，只改这个文件。')).toEqual([])
    expect(splitRecallIntents('实现同步重试，次数和上限按之前定好的来，注释用英文，只改 src/sync.ts。')).toEqual(['实现同步重试，次数和上限按之前定好的来', '注释用英文'])
    expect(splitRecallIntents('Implement sync retries; only edit this file.')).toEqual([])
    expect(splitRecallIntents('只改这个文件会影响回滚吗？配置文件在哪？')).toEqual(['只改这个文件会影响回滚吗', '配置文件在哪'])
  })

  it('recalls at most a few clauses', () => {
    const many = Array.from({ length: 6 }, (_, index) => `第 ${index} 件事要处理`).join('；')
    expect(splitRecallIntents(many)).toHaveLength(RECALL_INTENTS_MAX)
    expect(splitRecallIntents(many)[0]).toBe('第 0 件事要处理')
  })

  it('recognises a short acknowledgement and nothing longer', () => {
    for (const text of ['好的', '好', '嗯嗯', '谢谢！', '收到。', 'OK', 'thanks', 'Thank you!', '没问题']) expect(isTrivialReply(text)).toBe(true)
    for (const text of ['好的，那撤销窗口改成 10 秒', '谢谢，另外每页加载多少条？', 'ok, what is the retry policy?', '不']) expect(isTrivialReply(text)).toBe(false)
  })
})


it('keeps code identifiers and function parameters inside one retrieval clause',()=>{
 expect(splitRecallIntents('修复搜索联想。保持 create(load, show) 返回函数。清空列表不发请求。')).toEqual([
  '修复搜索联想','保持 create(load, show) 返回函数','清空列表不发请求'
 ])
 expect(splitRecallIntents('Also fix `run(a, b, c); flush()`, keep old clients compatible.')).toEqual(['Also fix `run(a, b, c); flush()`','keep old clients compatible'])
 expect(splitRecallIntents('Check fetch(key, init)')).toEqual([])
 expect(splitRecallIntents('Check fetch(key, init.\nValidate results.')).toContain('Validate results')
})


it('leaves room for the third request after a nested call and keeps requests on each side separate', () => {
  const middle = '保留 draw(transform(load(items, cache), key), options) 的签名'
  expect(splitRecallIntents('更新样式。' + middle + '。颜色值用哪个格式？')).toEqual([
    '更新样式',
    middle,
    '颜色值用哪个格式',
  ])
  expect(splitRecallIntents(middle)).toEqual([])
  expect(splitRecallIntents('Read queue(pop(topic, id), limit), then call notify(team, target)')).toEqual([
    'Read queue(pop(topic, id), limit)',
    'then call notify(team, target)',
  ])
})

it.each([
  'read(cache("a),b", flags), fallback)',
  "save(match('what\\'s next?), still here', mode), result)",
  'send(`a\\`); b`, options)',
  'show(format("input\\\\", x), "同时；并且，另外")',
  'emit("(", "；", inner(team, user))',
])('keeps the entire quoted example %s in the same query', (call) => {
  const change = '保留 ' + call + ' 的行为'
  expect(splitRecallIntents(change + '，检查兼容条件')).toEqual([change, '检查兼容条件'])
})

it('counts the outer arguments in Unicode code points and includes exactly 512', () => {
  const args = 'f(x), ' + '🧭'.repeat(506)
  expect([...args]).toHaveLength(512)
  const within = 'Update draw(' + args + ')'
  expect(splitRecallIntents(within + ', keep labels')).toEqual([within, 'keep labels'])
  expect(splitRecallIntents('Update draw(' + args + 'x), keep labels')).toEqual([
    'Update draw(f(x)',
    '🧭'.repeat(506) + 'x)',
    'keep labels',
  ])
})

it('keeps malformed calls and ordinary parentheses on the normal splitting path', () => {
  expect(splitRecallIntents('Review note("unfinished, keep the timeline)')).toContain('keep the timeline)')
  expect(splitRecallIntents('Review load(keys,\r\nkeep order)')).toContain('keep order)')
  expect(splitRecallIntents('Check rows(load(a, b), fallback; preserve empty entries')).toContain(
    'preserve empty entries',
  )
  expect(splitRecallIntents('Allow both (verify totals, save the receipt)')).toEqual([
    'Allow both (verify totals',
    'save the receipt)',
  ])
  const span = 'Keep `show(a,b), refresh()` and write(join(x,y), label)'
  expect(splitRecallIntents(span + '；keep logs')).toEqual([span, 'keep logs'])
})

it.each([
  '渲染(加载(配置, 参数), 默认主题)',
  'προσθήκη(τιμή, επιλογές)',
  'text.replace(/\'/g, "")',
  'save(text.replace(/[)\'"/]/g, ""), next)',
  'save(match(/x\\/\\)\\(/i, subject), next)',
])('keeps the arguments inside %s when looking up the next instruction', (call) => {
  const change = '保留 ' + call + ' 的接口'
  expect(splitRecallIntents('修复搜索联想。' + change + '。注释用英文。')).toEqual(['修复搜索联想', change, '注释用英文'])
  expect(splitRecallIntents(change)).toEqual([])
})

it('keeps separate questions inside prose, even after an acronym or a Chinese word', () => {
  for (const prefix of ['核对 API', '上线要求']) {
    expect(splitRecallIntents(prefix + '(兼容 iOS(v2)？上线窗口是什么？)。日志保留多久？')).toEqual([
      prefix + '(兼容 iOS(v2)',
      '上线窗口是什么',
      '日志保留多久',
    ])
  }
  expect(splitRecallIntents('操作清单(检查配置，部署前留份备份)，测试用英文')).toEqual([
    '操作清单(检查配置',
    '部署前留份备份)',
    '测试用英文',
  ])
  expect(splitRecallIntents('修复搜索联想同时保留渲染(主题, 规格)，注释用英文。')).toEqual([
    '修复搜索联想',
    '保留渲染(主题, 规格)',
    '注释用英文',
  ])
})

it('distinguishes a regex argument from division and counts its characters in the same limit', () => {
  const division = '检查 read(total / divisor, fallback)'
  expect(splitRecallIntents(division + '，保留默认值')).toEqual([division, '保留默认值'])
  const regex = '/[)]/, ' + 'a'.repeat(505)
  const literal = 'Keep test(' + regex + ')'
  expect(splitRecallIntents(literal + ', preserve logs')).toEqual([literal, 'preserve logs'])
  expect(splitRecallIntents('Keep test(' + regex + 'a), preserve logs')).toHaveLength(3)
})


it('keeps identifiers distinct from Chinese conjunctions in the surrounding prose', () => {
  const call = '读取以及处理(参数, 配置)'
  const next = '注释用英文'
  const detail = '保留 ' + call + ' 的接口'
  expect(splitRecallIntents('修复搜索联想。' + detail + '。' + next + '。')).toEqual(['修复搜索联想', detail, next])
  expect(splitRecallIntents(call + '。' + next)).toEqual([call, next])
  expect(splitRecallIntents('修复搜索联想。同时load(item, mode)。' + next)).toEqual([
    '修复搜索联想', 'load(item, mode)', next,
  ])
  expect(splitRecallIntents('使用 store.读取以及处理(项目, 版本)，' + next)).toEqual([
    '使用 store.读取以及处理(项目, 版本)', next,
  ])
})

it('keeps mixed-language questions separate without breaking optional access or conditional arguments', () => {
  expect(splitRecallIntents('上线要求(兼容旧版吗?何时可以部署?)。日志保留多久？')).toEqual([
    '上线要求(兼容旧版吗', '何时可以部署', '日志保留多久',
  ])
  const change = 'Keep save(read(x?.key ?? alt, flags), ready ? a : b)'
  expect(splitRecallIntents(change + ', keep logs')).toEqual([change, 'keep logs'])
})

it('respects Unicode line and paragraph breaks inside examples', () => {
  for (const separator of ['\u2028', '\u2029', '\r']) {
    expect(splitRecallIntents('Keep list(alpha' + separator + 'documentation, next)')).toEqual([
      'Keep list(alpha', 'documentation', 'next)',
    ])
    expect(splitRecallIntents('Keep `alpha' + separator + 'documentation, next`')).toEqual([
      'Keep `alpha', 'documentation', 'next`',
    ])
  }
})
