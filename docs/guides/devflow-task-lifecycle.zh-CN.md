# 从发货标签需求到事故回归

这个例子用一个小服务解释 DevFlow 如何判断代码是否可以交付。用户希望把发货标签去掉首尾空白、合并中间空白并转为大写。空标签应返回 422。第一次交付后，再模拟一条反馈，要求把长度上限设为 24，旧功能仍然要通过。

| 要验证的事 | 入口 | 需要的环境 |
| --- | --- | --- |
| 阅读成功、失败、开销和限制 | [完整实验记录](../validation/2026-12-12-lifecycle/README.md) | 无 |
| 查看 Studio 处理自身 12 个问题的记录 | [按模块复核候选和测试质量](../validation/2026-12-12-studio-cases/README.md) | 无 |
| 复算已归档的数字 | `corepack pnpm report:lifecycle` | Node 24，仓库依赖 |
| 亲自走一遍交付与回归 | 下方的 `test:task-lifecycle --browser` | Mac、Docker、Chromium，默认使用固定模型回放 |
| 在桌面已有仓库做同类验收 | [桌面计划、权限、复查](devflow-tested-delivery.md#让桌面编码项目命令和验收使用同一份计划) | Electron、Git、适用的隔离环境 |

## 第一次运行

在仓库根目录使用 Node 24、Corepack 和 pnpm 9.15.0。首次安装和拉镜像需要网络。测试使用脚本创建的组织、工作请求和随机本机端口，Postgres 在临时容器内使用无超级用户权限的应用角色。无需填写团队数据库地址、模型密钥或个人账号。

```sh
node --version
corepack pnpm install --frozen-lockfile
corepack pnpm exec playwright install chromium
export DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE=python@sha256:758d04216452bb905dc25d2c34792b88c111eb4306b754a4cabb655293fca8a5
export DEVFLOW_ACCEPTANCE_IMAGE=node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
docker pull "$DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE"
docker pull "$DEVFLOW_ACCEPTANCE_IMAGE"
corepack pnpm test:task-lifecycle --browser
```

最后一条命令会构建隔离的 Web 应用并用 Chromium 操作控制台。`--browser` 控制的是这层界面操作。去掉它可以经 HTTP 直接提交，仍会用 Chromium 检查标签预览。加 `--single` 只跑首次交付。若 Docker 尚未启动或缺少 Chromium，先修复本机依赖，不能把跳过的检查记成通过。

依次检查输出中的 `first`、`repeat`、`incident` 和 `ledger`。浏览器截图位置由最后一条记录的 `screenshots` 给出，位于 `out/delivery-web/`。脚本结束会关闭临时服务，截图可以继续查看。

1. **首次交付**。从工作请求进入云端队列，选择已审核计划。重复提交同一幂等键，核对任务 ID 一致。模型要先给出执行计划，再按步骤读取和修改受管文件。固定回放第一次故意漏掉空标签处理，验收失败后改正。最终应有 5 个通过项。
2. **从同一版本重做**。重新从原始代码开始。看 `recall` 中的来源、经验数与隔离数，再对照验收结果。演练会检查过期的纠正请求无法覆盖新决定。
3. **事故回归**。从通过的候选和已核验的计划生成新基线。先前 5 项期望转成必须保持的回归行为，增加规范化后 24 字符仍有效、25 字符应报错两项，总计 7 项。只改校验逻辑却破坏预览时，整次验收仍会失败。
4. **核对成本**。比较 `usage`、`compute`、`context` 和最后的账本。调用数、输入输出 token、缓存命中、容器 CPU、峰值内存和任务历时分别计量。任一轮缺报某项用量时，对应总数显示 `null`。`reported` 保留已报小计，完全缺报时也为 `null`。`missingCalls` 统计输入输出均缺失的轮数，`partialCalls` 统计只报其中一项的轮数，`missingCacheCalls` 单独统计缺少缓存读数的轮数。实际测得的零仍显示为 0。

[演练脚本](../../scripts/labels-lifecycle.mts)使用真实 HTTP、Postgres、Native Worker、容器和浏览器。固定回放替换的是模型回复。签署和操作员步骤用演练身份驱动，脚本不会向业务仓库提交代码，也不会把服务推到生产。

## 各层怎样配合

| 环节 | 要看的实现 | 关键判断 |
| --- | --- | --- |
| 请求与准入 | [HTTP 网关](../../apps/api/src/http-gateway.ts) · [组织级队列](../../apps/api/src/repositories/execution-queue-policy.ts) | 先验证登录态和项目权限。单进程为控制流保留容量。跨 API 副本的入队额度由 Postgres 统一扣减，同键重放不重复扣费。模型预算另按调用预留和结算。 |
| 领取与回收 | [任务仓库](../../apps/api/src/repositories/postgres-execution-job-repository.ts) · [Worker](../../apps/worker/src/daemon.ts) | 按执行类型和可用槽位领取。组织间优先最近较少获得机会的一方，组织内优先最早可领取的任务。每次重新领取都会提高 `lease_epoch`，旧进程不能结算新租约。 |
| 计划与工具 | [执行循环](../../apps/worker/src/runner/cloud-native-executor.ts) · [测试与修复](../../apps/worker/src/runner/delivery-progress.ts) | 模型根据批准的标准列计划。工具有界执行，写请求结果不明时先核对。验收失败最多进入两轮修复，任务剩余轮次也会限制重试。同一修订重复提交会停止。 |
| 记忆和代码 | [交付经验](../../apps/worker/src/runner/delivery-memory.ts) · [上下文](../../apps/worker/src/runner/cloud-context.ts) | 可见参考资料与验收期望分开。模型从之前的任务得到修改过的文件和曾失败的检查编号，不能继承旧结论。 |
| 验收与取回 | [计划与产物](../../apps/worker/src/runner/verified-delivery.ts) · [操作员工具](../../scripts/delivery-catalog.mts) | 用独立容器先重现基线，候选全量通过后才生成产物摘要。取回前重验任务、租约、文件和隔离状态。导出到新目录，由人决定如何合入。 |

### 一次上下文折叠

演练让模型分别读取两批诊断输出，再用第一批的调用 ID 和 `batch-end` 回看原记录。跟踪 `context.boundaries`、`restoredPages`、`misses` 和 `evictions`。回读页数不能证明每页此前都被折叠，单独验证折叠和恢复可运行 `corepack pnpm test:context-collapse --record --ambiguous`。

桌面和 Worker 共用[折叠实现](../../packages/shared/src/node/context-collapse.ts)。Worker 根据使用回执校准字节与 token 比例，给输出保留空间。常规压力达到 80% 时考虑折叠，如果上次缓存读占输入至少 65%，可以推迟到 94%。固定约束和最新一组工具调用需要保留。工具原文只保存在这次租约的内存中，合计最多 8 MiB，`read_history` 按字面量或位置读取，每页最多 2,048 个 UTF-16 单元。被淘汰或租约结束后不能再从这个存档恢复。桌面端有持久化原记录和单独的[恢复方案](../adr/0031-reversible-context-and-tested-delivery.md)。

### Native 编码的三种预算

[30 题首轮对照与原始回执](../validation/2026-12-12-runtime-evidence/README.md)区分初稿、盲修、最后候选和真实交付。主 Agent 在读过源文件后，连续 4 轮搜索无结果，或连续至少 6 轮搜索中最后 3 轮没有发现新路径时，暂停一轮全文与通配搜索。仍可按路径读取、查看历史、修订计划或报告阻塞。该临时调整不会放宽写入权限。

桌面任务详情里的“主任务最近一次请求”展示这一轮发送前的估算、模型返回的输入量及两者的范围。任务累计费用仍来自账本。最近一轮不包含子任务，也不会拿估算填补缺失回执。查看[词表、校准与重建说明](../../apps/desktop/electron/tokenizers/README.md)和[校准记录](../validation/2026-12-12-runtime-evidence/token-calibration.json)。

| 限制 | 如何判断 | 如何应对 |
| --- | --- | --- |
| 模型窗口 | 可用输入等于窗口减去本轮解析后的输出额度和 8,000 个安全预留 token。80% 为软阈值，超过可用输入为硬限制。 | 先考虑可逆折叠和旧历史摘要。摘要后给检查、修改、提交最多三轮免于重复软触发的机会。摘要请求、独立验收生成和重建后的编码请求都重新检查硬限制。 |
| 请求体 | 按最终发送的 UTF-8 JSON 测量。默认客户端保护上限为 4 MiB，评测可配置更小的值。未配置时标为未知。 | 仅因请求体过大不会发起模型摘要。具备 `read_history` 时可以用指针替换旧结果，保留最新完整调用组及用户约束。必需内容仍然过大则停止并显示 `payload_bytes`。 |
| 整个任务 | 授权的步骤、活跃时间、token 与费用共同限制根任务、验收与子任务。有额外 HTTP 总量限制时，分别检查剩余请求次数和字节。 | 请求次数或字节不足时显示 `task_calls` 或 `task_bytes`。预算检查失败的请求不会占用模型步骤或预留费用。只有服务方回执及账本可用于结算。 |

已识别的 DeepSeek 模型使用 1,048,576 的窗口配置，实际可用输入随输出和部署限制变化。未知窗口按 128,000 回退，若输出额度为 8,192，可用输入是 111,808，软阈值为 89,447。已知 V4 和 V4.1 的普通合并规则相同，特殊标记、思考前缀和调用格式不同。计量覆盖正文、工具定义和对话协议，服务端拼接或版本变化仍可能产生误差。未知模型用通用估算。工作台问答、Coding Brief 装配、日志长度和存储容量保持各自的限制。

最近一次完整回执显示缓存命中至少 65% 时，相同目标、未过期前缀可延后到可用输入的 94% 再考虑折叠。自动折叠尽量保留当前修改、后续读取的同一路径和最近一次失败，按完整调用组保护，额外上限 24 KiB。手动压缩按用户操作生效。最近三轮的用时和已知用量仅用于提示交付风险。定价可核实时，执行器按峰值价格估算余额，并尝试为第二次提交留出请求额度，只能调低输出预留。共享的预算事务仍按最终请求决定是否放行。

[实际回执](../validation/2026-12-12-runtime-evidence/live-context.json)记录相同合成档案内随机配置值的两次正反序对照。原文平均输入 13,920 tokens，可逆折叠 3,469，先摘要再执行合计 14,902。三个方案在这两轮中都通过了内容核对。摘要方案单独使用 12,000 个可用输入 token 的模拟窗口，折叠方案主动触发，原文保持模型配置。这组实验衡量一次找值的成本，未覆盖整个项目的交付成功率。另一次有歧义的档案对照中，分页和按关键词定位均回读一次，计入回读后的整个请求时输入分别为 10,924 和 7,262 tokens。

### 两种记忆的边界

- **桌面项目记忆**读取已配对项目中的 Hindsight bank。用户在面板上写入的讨论约定有单独版本，可以修改或撤销。历史归纳、一次性纠正和当前显式约定要区分。详见[项目记忆](../engineering/project-memory.md)。
- **Worker 交付经验**来自审核计划中的 `knowledge.sources` 和可选的 `knowledge.lessons`。只从同组织、同项目的可复核产物中提取。超过 30 天、来源或验收条件变化、摘要不符、被隔离的记录会被过滤。记录用于查找线索，不能签署方案或跳过测试。演练没有连接个人 Hindsight，也没有把每个任务自动写进知识页。

## 让验收发现真实的错误

下面的命令使用上面的镜像变量。草案和故障对照放在独立目录，写入须使用新的 `.draft.json` 文件名。

```sh
work="$(mktemp -d)"
base=scripts/fixtures/service-draft/labels
corepack pnpm delivery:tests draft-service "$base.brief.json" "$work/labels.draft.json" --proposal "$base.proposal.json"
corepack pnpm delivery:tests check-service "$work/labels.draft.json" "$base.controls.json"
```

[需求](../../scripts/fixtures/service-draft/labels.brief.json)给出允许的文件、标准和测试层次。[示例提案](../../scripts/fixtures/service-draft/labels.proposal.json)给出具体输入和预期。宿主在原代码上执行每个输入，记录原行为，检查 ID、类型、路径与必须保留的约束。输出的 `needs_review` 表示还要人工确认，不能把生成草案当作验收结论。

[故障对照](../../scripts/fixtures/service-draft/labels.controls.json)从同一份正确实现出发，每次只注入指定错误。既要正确实现通过，又要指定检查捕获故障。只有取到可比较的页面文字才能判断预览是否错误。超时、无有效页面读数和进程异常不会计为成功检出。若 `only-ascii-spaces` 仍存活，检查 `TABS.1` 的输入是否含真正的制表符。在这份六项草案中应看到 `checks=6` 和 `detected=5`。这是单独的测试质量实验，使用临时目录，不会创建队列里的验收产物。

[服务验证器](../../apps/worker/src/runner/service-probe.ts)目前支持受限的 Python 函数、WSGI JSON 接口和服务端 HTML 表单。[浏览器](../../scripts/service-browser.mts)只访问演练允许的页面，关闭页面 JavaScript。需要前端脚本、数据库或真实外部服务的页面应写专门的端到端测试。

- **先少跑，最后跑全**。根据变更路径和上次失败的用例决定先跑哪些。重点用例失败会标出哪些暂未执行。全部通过后才跑完余下用例。查看 `coverage.focused`、`skipped`、`unmapped` 和 `lines.uncovered`，不要只看命令退出码。
- **失败时先判断责任**。基线无法复现要检查计划及环境。正确实现也失败要先修测试夹具。已知错误没有被检出要补输入或断言。只有能重现的候选行为差异才交给实现者修复。
- **保留人工批准边界**。桌面编码后若需要改动既有测试输入，仍须单独审批具体内容。重跑记录按修订和命令核对，再进入 PR 与业务验收。修复提议、审批和通过结果不可互相替代。

## 在自己的隔离项目使用

先配置[云端验收环境](devflow-tested-delivery.md#部署和检查云端验收)。将需求里的示例组织与项目替换为实际授权的 ID，复核源文件、测试输入、保留行为及资料范围。以独立的受控绝对目录存放正式计划和交付产物。不要把生产数据、密钥或任意宿主路径加入计划。

1. 审核通过后用 `corepack pnpm delivery:catalog publish "$catalog" "$reviewed_plan"` 发布。命令给出 `deliveryDigest`。把摘要、项目和对应工作请求填入 Web 设置中的云端执行队列，选 Native 和 Docker。
2. 需要 `browser` 层的计划使用 `corepack pnpm worker:browser`，由已安装 Chromium 的受信任主机加载浏览器适配器。该进程要配置 API、Worker 身份、受控目录、模型、预算和 Docker。普通 Worker 不会自动加载此适配器。应让可领取这类计划的 Worker 都具备对应能力。`test:delivery-docker --compose --browser` 验证的是 Web 控制台与 CLI 交付。
3. 在时间线检查任务与验收摘要。关联旧任务时，组织所有者可用 Web 会话按版本隔离或恢复经验，过期写入返回 409。该操作不会改写历史验收。受影响的经验不能继续作为新任务来源。
4. 已通过的任务可由操作员导出。`DEVFLOW_API_BASE_URL` 使用可信的 HTTPS 源或本机回环 HTTP，`DEVFLOW_WORKER_TOKEN` 需要相应读取权限。`review_parent` 是已存在的独立目录。`corepack pnpm delivery:catalog export "$catalog" "$job_id" "$review_parent"` 生成原版、候选与清单。回到代码托管流程独立审查差异。
5. 事故修复可参考[长度限制定义](../../scripts/labels-lifecycle-fixture.mts)编写 `incident.json`，再运行 `corepack pnpm delivery:catalog incident "$catalog" "$job_id" "$incident_json"`。检查返回的新摘要与用例后再发任务。隔离中的来源不能用于该操作。

## 逐项对照与排障

### 编码执行器

桌面端在评审前计算不可删减的已批准材料和固定说明所需的最低字节数，另为开发指令、测试命令各保留至少一个字节。实际启动还会装入所用执行器的说明、测试命令、记忆和其他约束。若简报仍超过 24,000 个 UTF-8 字节，主进程记录本次所需字节、任务版本和方案摘要，开发尚未开始。可以调整设置重试，也可以由具备审批权限的人点击「返回方案评审」并再次确认。原文和签核保留，修订后需要重新签核。已有编码或测试记录的任务不能用该入口回退。

使用公开源树与受控重建任务。要运行 `transport` 或 `bank`，本地 Git 需含 `b9411fdd68aa7e8ff7120ba4322d73bd2aa8d2ad`。只检出浅历史时可获取包含该提交的主干历史。运行 OpenCode 需要可执行的 `opencode` 或 `DEVFLOW_OPENCODE_BIN`，本次实测为 1.18.15。

```sh
DEVFLOW_ISSUE_JUDGE=1 corepack pnpm exec vitest run scripts/issue-judge.test.ts
corepack pnpm test:harness-trial --fixture --issue=filter --kit
corepack pnpm test:harness-trial --fixture --issue=bank v3
```

去掉最后的执行器名会依次运行 `v2`、`v3`、`opencode`。`--kit` 只用于 `filter` 和 `syntax`。输出含原始失败、参考实现通过项、每轮判断、调用数及停止原因。`wire-cap` 表示下一次请求将越过字节上限，不能当成模型提交了错误补丁。V3 的 `evidenceViews` 只报告各次实现请求中可见的定位、读取、原片段和提醒信号，计数不能跨请求相加。界面和判分使用不同的状态，验收器只读取暂存候选，不代表已批准合入。

V3 题目演练中，先核对 `preflight[].measured` 总和与 `requestBytes`，再看 `searches` 中实际文件查询数、空结果和 `noExamples`。后者只统计明确提示当前可读快照未识别常规测试或夹具的空结果。命名约定不保证覆盖率。`dispatchRemaining` 是支持累计请求限制的提供方给出的调度提示，按上一请求的大小估算，历史增长时往往偏乐观。真实发送前还会检查摘要和额度。`provider_not_sent` 表示本次未发出，先看 `blocked`，已发出的请求仍计入预算。

### 记忆与启动

```sh
docker build -t devflow-hindsight:1.0.0-multilingual-e5-small deploy/hindsight
corepack pnpm test:memory-settings-electron
corepack pnpm test:memory-ranking
```

上面用独立容器而非已保存的 bank。前者用临时身份和测试凭据存储，实际退出并重启 Electron，再比较有效开关和讨论约定。后者重建多语言语料并输出逐题排名和延迟。在 Mac 上若编译器与本地语言资源可用，可以比较 Apple 语义重排。遇到失败先检查镜像、本机资源和 `rerankStatus`，避免把降级为首轮检索的结果算成语义重排命中。

### 队列和容器

从团队数据库 v35 升级时先暂停旧版 API 的新写入和任务领取，等待在途写入完成，备份数据库，再运行一次团队迁移。0036 按已有任务的组织补齐队列额度，0037 扩充任务事件和经验审查索引。0038 至 0040 加入节点容量、跨租约追踪、模型调用关联和组织级路由。0041 加入[团队任务交接记录](devflow-headless-and-team.md#团队任务交接)。参阅[容量、网关和中断处理](devflow-worker-operations.zh-CN.md)。迁移完成后再启用新版 API 和 Worker。旧版写入端不执行新准入逻辑，混用可能绕过配额或留下没有调度记录的组织。[升级测试](../../apps/api/src/db/execution-queue-live.test.ts)覆盖已有排队和租用任务、幂等重放、续租、不可改写的历史事件和重复迁移。

每条命令独立运行。避免同时跑全量测试或其他负载，以免把机器争抢计入延迟基线。

```sh
corepack pnpm bench:queue 10000 24 --managed
corepack pnpm bench:workers
corepack pnpm bench:sandbox 15 1
corepack pnpm bench:sandbox 15 2
```

- `bench:queue` 检查两个 API 进程共享组织额度、入队、领取和过期接管。测量入队时单独提高配额。生产默认配置见[队列迁移](../../apps/api/src/db/migrations/0036_execution_queue_limits.sql)，每组织 120 次/分钟、突发 32、排队与已租合计 512、同时租用 8。
- `bench:workers` 用两个 Worker 执行短容器任务。`DEVFLOW_WORKER_MAX_COMMAND_SLOTS` 和 `DEVFLOW_WORKER_MAX_NATIVE_SLOTS` 各默认 1，最多各 32。按类型查看可领取数，再按空闲槽位领取。需求数字只是瞬时提示，实际授权以数据库事务为准。
- `bench:sandbox` 成对比较冷启动与预热时的首命令延迟。`DEVFLOW_WORKER_STANDBY_SANDBOXES` 默认 0，支持 1 到 8。只预热固定镜像、临时工作区、断网、无任务凭据的容器，空闲有效期 5 分钟。领走后永不归还，池空时冷启动。先确认内存余量和命中率。
- `GET /api/worker/jobs/usage?projectId=…` 通过浏览器身份按项目查看。组织所有者查看成员汇总，其他成员仅查看自己提交的任务。最多统计最近 1,000 条结束事件，含重排队的尝试。检查 `truncated` 与 `incomplete`，长期账单需另存完整记录。

如果负载增加十倍，先分开看等候时间、准入拒绝、数据库锁等待、模型调用耗时、容器首命令和 CPU。租约过期率升高时先核对续租通道。若组织配额已满，增加 Worker 也无法领取更多任务。若同一组织的准入行是瓶颈，再评估按组织分区或分配短期额度，同时复测跨副本重放和故障接管。多机共享计划和产物需要一致的受控存储，这次单机数据不能预测多机吞吐。

## 可选的付费复测

显式传入 `--deepseek` 才会让下面的脚本访问模型。用密钥管理工具为对应进程提供 `DEEPSEEK_API_KEY`。只使用已获授权的数据，先核对账户余额、出站范围和请求上限。服务草案交给模型的是受控的测试需求。历史源码题会发送所选公开代码的片段。不要把未获授权的私有代码换入演练。

| 目的 | 一次运行命令 |
| --- | --- |
| 仅做首次发货标签交付 | `corepack pnpm test:task-lifecycle --single --deepseek` |
| 在 Web 运行三个任务 | `corepack pnpm test:task-lifecycle --browser --deepseek` |
| 由模型起草测试，输出文件必须尚不存在 | `corepack pnpm delivery:tests draft-service "$base.brief.json" "$work/live.draft.json" --deepseek` |
| 仅跑一个执行器和一个模型 | `corepack pnpm test:harness-trial --deepseek --issue=bank --pro v3` |
| 检查讨论约定或 PR 评审 | `corepack pnpm test:standing-agreements --deepseek` 或 `corepack pnpm test:pr-review-decisions --deepseek` |

请求被中断或计量缺失时先向提供方核对。演练任务的成本字段来自项目计价，固定回放也会生成模拟费用，不能据此推算真实扣费。
