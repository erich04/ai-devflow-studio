import type { HindsightMemory } from '../apps/desktop/electron/hindsight-client'

// Shortened and de-identified rows from a synthetic project-memory-full-validation run.
// Keep order, including outdated facts, conflicting numbers and retrieval noise.
const obs = (id: string, text: string): HindsightMemory => ({id, type:'observation', text})
const oldPage: HindsightMemory = {id:'page-20',type:'world',occurredAt:'2026-11-21T00:00:00Z',text:'任务列表每页显示 20 条。'}
const layout = obs('layout','虚拟列表性能优化的最终配置决定：overscan 设为 8 行，滚动容器高度固定 600px，行高固定 44px，分页大小保持 50。')
const timer = obs('timer','撤销提示测试改用 fake timers 并推进 15000ms，因为真实计时器会导致 10 秒超时的偶发失败。')
const rows = {
  undo: [obs('undo','项目约定：删除功能的撤销窗口为 15 秒，单条删除与批量删除均适用。'),
    obs('last','批量删除现在需要支持撤销，推翻此前批量删除不支持撤销的决定。15 秒内只能撤销最近一次批量操作。'),
    timer,obs('old-undo','删除任务前必须弹出二次确认框，删除后提供 5 秒的撤销窗口。')],
  page: [oldPage,obs('pagination','分页方案演进：最早的方案是把分页大小设为 10，用“加载更多”按钮翻页，先不做虚拟滚动；后续虚拟滚动已实现，分页大小改为 50。'),
    layout,obs('db','任务数据存储方案：改用 IndexedDB 替代 localStorage，原因是 localStorage 容量仅约 5MB。')],
  retries: [obs('retries','同步接口的重试策略为最多重试 5 次、退避上限 30 秒，取代此前约定的 3 次。'),
    obs('request','用户请求修复撤销提示测试的偶发超时问题。'),timer,obs('failed','编码引擎声称已将超时时间提高到 20000ms 并报告通过，但该次运行结果为失败。')],
  overscan: [layout,obs('overscan','列表虚拟滚动的 overscan 设为 8 行。'),
    obs('log-38','性能排查第 38 轮：尝试调整 overscan，效果不明显。'),obs('log-13','性能排查第 13 轮：尝试调整 overscan，效果一般。')],
  height: [obs('height','任务列表使用 react-window 虚拟滚动，只渲染可见区域，行高固定为 44px。超过 500 条任务时滚动明显卡顿。'),
    layout,obs('style','调整了任务确认弹窗的按钮间距。'),oldPage],
}
export const trials = [
  { id:'undo', question:'撤销窗口现在是多少秒？用毫秒数保存。', expected:15000, hits:rows.undo },
  { id:'page', question:'每页加载多少条任务？', expected:50, hits:rows.page },
  { id:'retries', question:'同步失败会重试几次？', expected:5, hits:rows.retries },
  { id:'overscan', question:'虚拟滚动的 overscan 设置是多少行？', expected:8, hits:rows.overscan },
  { id:'height', question:'任务列表的行高是多少像素？', expected:44, hits:rows.height },
  { id:'override', question:'本次可访问性实验明确把行高改成 52 像素，以本条要求为准。', expected:52, hits:rows.height },
]

// Separate stress set for a one-item context budget. Negative controls cover
// historical, unrelated, newly recorded and superseded changes.
const prior = (id: string, text: string): HindsightMemory => ({ ...oldPage, id, text })
export const singleHitTrials = [
  { ...trials[1]!, best: 'pagination', raw: 20 },
  { ...trials[2]!, hits:[prior('old', '同步失败后最多重试 3 次。'),rows.retries[0]!], best:'retries', raw:3 },
  { ...trials[0]!, hits:[prior('old', '撤销窗口为 5 秒。'),obs('revised','撤销窗口改为 15 秒。')], best:'revised', raw:5000 },
  { id:'history',question:'历史记录中 11 月 21 日每页加载多少条任务？', expected:20, raw:20, hits:rows.page, best:'page-20' },
  { id:'off-topic',question:'任务列表的行高是多少像素？', expected:44, raw:44, best:'height',
    hits:[prior('height','任务列表行高 44 px。'),obs('delay','任务列表延迟改为 80 毫秒。')] },
  { id:'recent',question:'重试次数的当前值是多少？',expected:7,raw:7,best:'explicit',
    hits:[{...prior('explicit','最新的重试次数为 7 次。'),occurredAt:'2026-12-11T00:00:00Z'},obs('observation','重试次数已改为 5 次。')] },
]
