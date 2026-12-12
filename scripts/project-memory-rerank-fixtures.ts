/** Synthetic, single-gold records. No interview data, user projects or scraped conversations. */
import { RECALL_HOLDOUT_QUERIES, timeline } from './project-memory-full-fixtures.mts'
const topics = [
  ['快速打开命令面板的快捷键是什么？', '命令面板默认用组合键 Cmd+Shift+P 打开。', '切换侧栏的快捷键是 Cmd+B。'],
  [
    '导出报表用什么编码才能在表格软件里打开？',
    '导出的 CSV 报表使用带 BOM 的 UTF-8，避免 Excel 打开乱码。',
    '结算报表的时区按财务配置生成。',
  ],
  [
    '离线状态下未同步的草稿保存在何处？',
    '离线编辑产生的草稿写入用户隔离的 IndexedDB，联网后再上传。',
    '草稿上传成功后服务端发出同步事件。',
  ],
  ['分享链接默认多久失效？', '未自定义时，外部分享链接有效期是七天。', '查看分享统计需要所有者权限。'],
  ['任务删除之后的撤销窗口有几秒？', '删除单个任务后显示撤销按钮，15 秒后关闭。', '编辑任务标题时可以用系统撤销。'],
  [
    '成员移出组织后缓存如何处理？',
    '移除成员需要轮换组织缓存命名空间，丢弃旧权限。',
    '组织页的排序按成员最近在线时间。',
  ],
  ['导入重复订单如何去重？', '订单导入采用商户编号加外部流水号作为幂等键。', '发票导入记录保存下单人，不会修改订单。'],
  [
    '消息已读回执离线后怎么补发？',
    '消息回执按递增序号写入待发送队列，重连时合并到最大的已读序号。',
    '新消息的离线通知通过邮件每天汇总。',
  ],
  [
    '分页时如何避免相同时间戳造成丢行？',
    '分页游标由 created_at 和唯一 id 共同组成，按这两列排序。',
    '统计图时间戳使用秒，客户端需要换算。',
  ],
  [
    '网页端的无障碍焦点怎么恢复？',
    '关闭对话框时键盘焦点回到触发它的按钮，元素消失则聚焦主标题。',
    '网页端按钮颜色需要满足最小对比度。',
  ],
  [
    '库存在多个仓库之间如何预留？',
    '多仓预占库存按仓库编号升序加锁，任一缺货则整体回滚。',
    '盘点库存时需要标明仓库负责人。',
  ],
  ['构建产物要保留多久才清理？', '持续集成的构建产物保留三十天，发布版本例外。', '构建缓存命中率按分支统计。'],
  [
    'Which cookie carries the workspace selection?',
    'The selected workspace is kept in the signed df_space cookie.',
    'Workspace members can switch accounts in the top bar.',
  ],
  [
    'Where does the desktop keep its recovery journal?',
    'The crash recovery journal is an append-only file in the desktop profile directory.',
    'Recovery from server outage is tested during maintenance.',
  ],
  [
    'How are duplicate webhook deliveries handled?',
    'The webhook consumer deduplicates on event ID with a unique index before enqueueing.',
    'The event producer signs all webhook requests.',
  ],
  [
    'What quota is applied to compressed uploads?',
    'Uploads are capped at 40 MiB after decompression, independent of archive size.',
    'Preview thumbnails for uploads are limited to 512 pixels.',
  ],
  [
    'Which status means the invoice is ready for collection?',
    'The billing service marks an invoice collectible only in state awaiting_payment.',
    'The invoice number is printed on the receipt.',
  ],
  [
    'How does a cancelled job release its lease?',
    'Cancellation increments the lease epoch and expires the job within a single database transaction.',
    'Job retries use exponential backoff with jitter.',
  ],
  [
    'When should the search index switch to the rebuilt generation?',
    'Cut over the index alias after document counts and a sampled query set both match.',
    'Index backups run before the overnight import.',
  ],
  [
    'What prevents duplicate toast announcements for keyboard users?',
    'Use a single polite live region and deduplicate toast messages by stable ID.',
    'Keyboard shortcuts are disabled inside the search field.',
  ],
  [
    'What is the eviction policy for attachment previews?',
    'Attachment previews share a 64 MiB least recently used cache per project.',
    'The file picker filters attachments by suffix.',
  ],
  [
    'How should an expired invitation appear in the audit view?',
    'The audit view retains expired invites with the timestamp and a read-only badge.',
    'Resending an invitation creates a new expiry.',
  ],
  [
    'What happens to existing requests during a graceful restart?',
    'The gateway drains in-flight requests for up to 20 seconds before closing listeners.',
    'API clients use one retry for a broken connection.',
  ],
  [
    'How are floating point errors avoided in the ledger?',
    'Ledger entries use integer minor units and a separate currency code.',
    'The ledger CSV download includes a currency column.',
  ],
  [
    '构建服务的 CACHE_NAMESPACE 从哪里读取？',
    '构建参数 CACHE_NAMESPACE 取组织的不可变编号，不读取工作目录名。',
    '本地缓存以路径和应用版本作为分区。',
  ],
  [
    'Which path owns the quota reset in resetUsageWindow?',
    'packages/billing/window.ts defines resetUsageWindow and clears daily counters.',
    'The service flushes daily usage before calculating quota.',
  ],
  [
    'UI 里的连接状态为什么会一直显示 syncing？',
    '状态停在 syncing 是因为事件流断开后没有处理 close 通知。',
    '事件流有一个心跳计时器。',
  ],
  [
    'Which column should a resumed consumer read first?',
    '订阅者恢复后先读取检查点表的 last_confirmed_offset 字段。',
    '消费日志按月份归档。',
  ],
  [
    '离开编辑器时尚未提交的更改怎么提醒？',
    'The editor shows a confirmation dialog when navigating away with unsaved edits.',
    'The editor remembers the last selected syntax theme.',
  ],
  [
    'How do I see the last successful backup?',
    '最近一次备份成功时间展示在设置页的存储概览中。',
    '数据库备份不包括本地编译缓存。',
  ],
  [
    '会话令牌在多个标签页如何同步刷新？',
    'Tabs coordinate session renewal through a BroadcastChannel and a leader lock.',
    'Session expiry is displayed by a compact countdown.',
  ],
  [
    'Wie wird die Sprache der Benutzeroberfläche ausgewählt?',
    'Die Oberfläche verwendet zuerst die Profileinstellung, danach die Browsersprache.',
    'Der Browser aktualisiert den Zeitstempel nach der Anmeldung.',
  ],
  [
    'タスク一覧の並び順はどう決まりますか？',
    'タスク一覧は優先度の高い順、同じ優先度なら作成日時の古い順で表示します。',
    'タスクの詳細には作成者の名前も表示します。',
  ],
  [
    'Quel est le délai de conservation des journaux de connexion ?',
    'Les journaux de connexion sont conservés pendant quatre-vingt-dix jours.',
    'La page de connexion est traduite en trois langues.',
  ],
  [
    '¿Cómo se elige la zona horaria del calendario?',
    'El calendario usa la zona horaria del equipo, indicada en la ficha de la organización.',
    'Los eventos del calendario incluyen un enlace de acceso.',
  ],
  [
    'What value is required in the idempotency header for a retry?',
    'Retries reuse the original Idempotency-Key across all attempts of one submission.',
    'The retry button is shown for incomplete submissions.',
  ],
] as const
const notes = [
  '评审记录只确认了显示位置，参数取值留待另一次讨论。',
  '复现时请记下应用版本和网络情况，尚未确定根因。',
  '旧原型已归档，未被接受为线上行为。',
  '已安排体验走查，此处没有最后的产品决定。',
  'The team reviewed wording only and left the configuration unchanged.',
  'A test scenario was drafted but not accepted for release.',
  'This example belongs to the retired mock and is not a decision.',
  'Only analytics names were discussed. No rule has been agreed.',
]
const components = [
  'project overview',
  'task list',
  'calendar',
  'billing settings',
  'export wizard',
  'access log',
  'workspace menu',
  'order queue',
  '编辑弹窗',
  '报表预览',
  '权限面板',
  '消息中心',
]
const extra =
  'The implementation should stay within the current module. Check the public interface before making changes. Preserve approved behavior in adjacent views. Avoid a new dependency. Cover the acceptance criteria in a focused regression test and verify failure modes. Do not rewrite unrelated code. Include evidence and explain any open risks. '
function longQuestion(q: string, index: number) {
  const n = 1400 - Buffer.byteLength(q) - 2
  const background = extra.repeat(6).slice(0, n)
  return index % 2 === 0 ? q + '\n\n' + background : background + '\n\n' + q
}
export function recallCorpus() {
  const questions = topics.map(([question], i) => ({ id: 'decision-' + i, question, long: longQuestion(question, i) }))
  const records: { document_id: string; content: string }[] = topics.map(([, content], i) => ({
    document_id: questions[i]!.id,
    content,
  }))
  for (let i = 0; i < topics.length; i++) {
    const [question, , neighbor] = topics[i]!
    for (let j = 0; j < 31; j++) {
      const component = components[(i + j) % components.length]!
      const note = notes[(j + Math.floor(j / components.length)) % notes.length]!
      const clause =
        j === 0 && i % 3 === 1 ? question : j % 5 === 0 ? topics[(i + j + 7) % topics.length]![2] : neighbor
      records.push({
        document_id: `note-${i}-${j}`,
        content: `Review ${i * 31 + j + 1} · ${component}. ${clause} ${note}`,
      })
    }
  }
  // Stable shuffle so a table scan cannot use the first 36 positions as a hint.
  let seed = 83
  for (let i = records.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const j = seed % (i + 1)
    ;[records[i], records[j]] = [records[j]!, records[i]!]
  }
  return { questions, records }
}

/** A second, pre-existing question set, scored separately. Require a relevant source as well as the answer.
 * A random "15" in a build log does not count as a 15-second undo window. */
export function todoHoldout() {
  const history = timeline(new Date('2026-12-01T12:00:00Z'), 'test', 'local', './fixture')
  const records = [
    ...history.conversations
      .filter((c) => c.id !== 'chat-bluefin')
      .map((c) => ({ document_id: c.id, content: c.messages.map((m) => m.text).join('\n') })),
    ...history.legacy.map(({ statement }, i) => ({ document_id: 'legacy-' + i, content: statement })),
    ...history.commits.map(({ subject, body }, i) => ({
      document_id: 'commit-' + i,
      content: [subject, body].filter(Boolean).join('\n'),
    })),
    ...history.artifacts
      .filter((a) => a.approved)
      .map(({ artifact }) => ({ document_id: artifact.id, content: artifact.content })),
    {
      document_id: 'list-final',
      content: history.longConversation.messages
        .slice(-2)
        .map((m) => m.text)
        .join('\n'),
    },
  ]
  const relevance = [
    /撤销窗口.*15 秒|单条删除后 15 秒/u,
    /撤销窗口.*15 秒|单条删除后 15 秒/u,
    /test:regression/u,
    /test:regression/u,
    /pnpm test.*e2e/u,
    /Safari.*隐私/u,
    /分页.*50|每页.*50/u,
    /同步.*重试.*5 次/u,
    /退避上限/u,
    /7 天.*YYYY/u,
    /按钮文案.*删除/u,
    /dist.*不提交|忽略 dist/u,
    /VITE_API_BASE/u,
    /UTC/u,
    /src\/components/u,
    /Node.js/u,
    /600px/u,
    /超过 500 条/u,
    /回答时先给结论/u,
    /toast 上/u,
  ]
  if (relevance.length !== RECALL_HOLDOUT_QUERIES.length) throw new Error('Review topic labels after adding questions')
  const questions = RECALL_HOLDOUT_QUERIES.map(({ query, expect }, i) => {
    const gold = records
      .filter(
        (r) =>
          relevance[i]!.test(r.content) &&
          expect.every((e) => (typeof e === 'string' ? r.content.includes(e) : e.test(r.content))),
      )
      .map((r) => r.document_id)
    if (!gold.length) throw new Error('Missing holdout labels ' + i)
    return { id: 'holdout-' + i, question: query, gold }
  })
  return { records, questions }
}
