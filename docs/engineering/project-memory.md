# 项目记忆（Hindsight）

本页说明已配对桌面项目的记忆。设计沿革见 [ADR 0030](../adr/0030-hindsight-project-memory.md)，现行策略见 [ADR 0034](../adr/0034-project-memory-evidence.md)，最新对照见[污染、纠正与恢复](../validation/2026-12-13-memory-lifecycle/README.md)。旧版本地候选库已退出召回流程。

## 当前行为

开启后，桌面先记录本地来源，再把符合规则的内容交给 Hindsight 抽取事实、归纳观察。面板的「仅本地」计数对应没有外发的来源。

| 来源 | 文档 id | 何时写入 |
|---|---|---|
| 讨论中用户本人的消息 | `conversation:<id>`；长讨论的后续段为 `conversation:<id>:<n>` | 最后一段在对话空闲 3 分钟后发送，之后每轮替换；写满的段只发一次 |
| 编码任务的宿主测试成败计数 | `coding-run:<id>` | 结束且有明确测试结果时。不会把模型总结、日志、代码或助手自报通过当作学习材料 |
| 被批准的澄清、设计、验收包 | `artifact:<id>` | 审批通过时 |
| Git 提交信息（当前分支最近 30 天） | `commits:<日期>` | 每 10 分钟检查；当天的在最后一个提交 30 分钟后 |

旧版记忆副本和自动 Gate 评审只留在本地。历史上已送出的材料不会因此从远端物理删除。旧格式事实需要能在有效来源中找到引用，观察需要返回完整的来源事实供核对。编码计数只用于记录，不能作为项目规则直接召回。

讨论按段写入（ADR 0030「长讨论分段」）：每段不超过 46 KiB，从最早的消息开始装入，写满后不再变化。在任意一段上「忘记此来源」都会忘记整段讨论，之后新增的段也不写入。分段之前采集的长讨论只留下了最新部分，后台会把它们的分段重新排队，每个项目每次启动最多 5 段，记忆页显示还剩多少段。

编码简报、阶段 Agent、Gate 评审和讨论栏会从这个 bank 召回记忆，讨论栏和统一 Native 根任务还可以用 `memory_search` 主动检索，规则见 [ADR 0031](../adr/0031-reversible-context-and-tested-delivery.md)。知识页「每个任务都适用的约定」需本人确认具体版本后才可附加。

### 先区分三种来源

| 来源 | 谁决定内容 | 使用与纠正 |
| --- | --- | --- |
| Hindsight 记忆和知识页 | 归属用户启用后自动采集，服务按来源归纳 | 用于讨论、阶段、评审与编码背景。编辑原始事实或经历、忘记来源、重新整理知识页。 |
| 讨论常驻约定 | 在桌面「项目记忆」面板由本人确认 | 只进入该归属下的讨论，当前请求优先。修改或清空文本后重新确认。 |
| [Worker 交付经验](../guides/devflow-task-lifecycle.zh-CN.md#两种记忆的边界) | 受控计划开启复用，宿主从已验收产物提取 | 同组织同项目内复用，组织所有者可隔离或恢复。不会写入个人 bank。 |

### 检索设置

[启动配置](../../apps/desktop/electron/hindsight-client.ts)会先读取 `/config`。`config` 给出生效值，可能继承服务默认值。`overrides` 才表示该 bank 的显式设置。只为缺失的 `enable_graph_retrieval` 和 `enable_reranking` 写入 `false`。已有的真值和假值都保留，两个开关分别处理。归属不符、缺少覆盖记录或开关类型异常时停止更新。观察和自动归纳仍按项目记忆的配置启用。

在「项目记忆」里点**查看检索设置**，核对图检索、服务端重排和本机重排。面板按需读取，不会改动配置。若要试验服务端选项，先在有权限的测试 bank 中显式配置。重启后再读取确认。由始至终使用同一个项目、配对和 bank。

### 召回如何选取

[拆分请求](../../packages/shared/src/recall-intents.ts)时，Studio 保留整条请求，再从用户原话里选出最多 3 个问题单独检索。例如“修复搜索联想。保留 `render(load(key, opts), fallback)` 的接口。注释用英文。”即使没有反引号，中间的函数调用也只占一个位置，最后的注释约定仍能单独查找。

短代码片段和函数调用都以单行为限。英文、中文等标识符紧接左括号时，允许嵌套调用。最外层括号内最多 512 个 Unicode 码点。单引号、双引号、反引号里的括号以及参数开头常见的正则字面量不会改变嵌套层数。未闭合、跨行、超长或在引号外带中文分句标点的示例仍按普通文本处理。这个启发式规则不能解析所有语言，例如带注释或模板插值的复杂代码，建议用单行反引号显式标出范围。

[查询计划](../../apps/desktop/electron/project-memory-recall.ts)在 Hindsight 的多语言首轮结果上处理修订、精确匹配和多意图合并。长输入截取后至少 768 字节且有剩余子意图名额时，如果恰有一行独立问题，长度至少 6 个 UTF-16 单元且不超过 384 字节，会额外查这一行。原查询仍保留，额外查询共享子意图预算。

例如查 `relay.writeTimeoutMs` 时，直接输入这个名字会优先查归纳。问「relay.writeTimeoutMs 的出处」或只提交反引号包裹的名字，会让原始事实也参与。短查询只有一个可识别代码标识符且不追问历史、原因时，允许把前 16 条中首条完整匹配的记录提前。匹配区分大小写。对旧值与新值并存的记录，先核对仓库的配置名、当前值和变更依据，[实测记录](../validation/2026-12-12-devflow/README.md)区分了召回命中和实际交付。

[本机重排](../../apps/desktop/electron/project-memory-rerank.ts)在多个查询间合计最多处理 16 个候选，仅比较脱敏后的有限文本。每条候选取最多 512 字节，比较查询不超过 384 字节。重复内容会后移。受保护的修订、精确标识符和历史查询保留既有策略。重排最多使用 350 ms，且受 5 秒召回总预算限制。重排失败优先保留首轮结果，主查询失败会标注降级。

在启动 Electron 前选择 `DEVFLOW_MEMORY_RERANKER`。默认 `lexical` 使用本地词法分数与原排序。`off` 关闭本机重排。`apple` 需要 macOS 和随主进程构建的[语义相似度程序](../../scripts/build-memory-similarity.mjs)，不可用时跳过。环境变量不会修改服务端开关。词法评分只作用于已取回的候选，旧版独立 BM25 记忆库已经停用。早期镜像对照见[多语言检索验证](../validation/project-memory-multilingual-20261029.md)。

### 修改或移除常驻约定

在「讨论常驻约定」输入本人确认的表达方式、语言或工作习惯，最多 800 个 UTF-8 字节，点击「确认并保存约定」。清空后点击「确认移除约定」。[本机存储](../../apps/desktop/electron/project-memory-store.ts)核对旧版本，每次保存和删除都会产生新版本。并发修改时应重新打开面板查看当前值。清空项目记忆或变更归属、配对时不能沿用旧约定。

讨论的 Native、结构化和 OpenCode 入口会在发送时区分本轮要求、当前显式约定和低信任背景。模型不能通过 `memory_search` 写入约定。历史消息中的旧约定不应继续生效。该设置不能批准 Gate、授权工具或改变项目测试。真实模型遵从率的覆盖范围见[实验记录](../validation/2026-12-12-lifecycle/README.md#记忆交接和评审)。

### 维护事实和知识页

- 先找到事实或经历，核对来源。点击「确认有效 30 天」认可当前版本，阅读不续期。明确的同键不同值默认全部保留在管理页，召回时不擅自选择。确认其中一个版本会替代此前选择。过期后需重新核对。
- 「隔离」阻止该条进入工作上下文。用户可以在来源有效时重新确认。编辑、删除先在本机停用旧说法。远端未响应时核对当前内容后再操作。重读页面发现版本冲突时，编辑器保留草稿并阻止覆盖。
- 「忘记此来源」会立即撤销后续使用并安排远端删除。「清空记忆」还会移除常驻约定，改用新库。更换账号、组织或 Hindsight 服务后请重新核对设置。切回原配对时，原来的撤销与待清理工作仍有效。关闭记忆会停用召回，不能代替清空。

「项目记忆」面板提供开关、分页浏览、编辑、删除、忘记来源与清空，还能阅读五个知识页。详见[面板](../../apps/desktop/src/components/ProjectMemoryPanel.tsx)和[主进程接口](../../apps/desktop/electron/ipc-contract.ts)。

Hindsight 1.0.0 只接受对原始事实（world）和经历（experience）的编辑与删除；观察（observation）随来源重新归纳。记忆面板在事实和经历上提供修改操作。编辑或忘记后，早于本次变更且尚未重写的知识页会被隐藏，直至 Hindsight 返回更新的页面。

知识页是 Hindsight 的 mental model，id 为 `devflow-<页面>`，由后台 worker 在中继运行时为每个开启的 bank 创建（每次启动检查一次）。阅读知识页不调用模型；Hindsight 归纳后改写（每页最多每 6 小时一次）和「立即整理」会调用模型并计入团队预算；2026-10-29 用 DeepSeek Flash 实测每页一次约 0.8 美分。

「每个任务都适用的约定」（`devflow-essentials`，最多 700 tokens）是唯一可进入提示词的知识页。页面非空且最新时，点击「允许附加本版 30 天」才会启用。点击「停止附加本版」、更新版本、过期或复核单条记忆后需要重新确认。每次编码时只读已允许的版本，脱敏后按整行截到 2,500 字节放进简报，不占召回预算；页面为空、读取失败或简报放不下时不带。讨论、阶段 Agent 和 Gate 在原有记忆预算内尝试附上同一页的短版（含标题最多 600 字节，按整行截取），首条相关记忆优先。2026-10-31 在评估 bank 上写出 15 条规则、1,271 字节，编码实测见[记忆优化验证](../validation/project-memory-optimization-20261031.md)第 5 节。

### 实现入口

- [采集](../../apps/desktop/electron/project-memory-capture.ts)和[提交历史](../../apps/desktop/electron/project-memory-commits.ts)生成可替换的来源文档。
- [本机存储与发件队列](../../apps/desktop/electron/project-memory-store.ts)、[后台服务](../../apps/desktop/electron/project-memory-service.ts)及[调用中继](../../apps/desktop/electron/memory-model-relay.ts)负责持久化、重试与计量。
- [召回](../../apps/desktop/electron/project-memory-recall.ts)和[编码上下文](../../apps/desktop/electron/coding-context.ts)处理选取、简报和失效核对。

## 配置

前提：已用 `DEVFLOW_HINDSIGHT_PROTOCOL_VERIFIED` 启用 Hindsight 传输（见 [Hindsight 接入](hindsight-integration.md)），本地项目已配对团队项目，设置中已保存要用的 Provider（例如 DeepSeek）。

1. 启动桌面端一次，状态里的 `relay.tokenFile` 给出令牌文件位置（`<userData>/memory-relay-token`）。也可以在启动桌面端前自行设置 `DEVFLOW_MEMORY_RELAY_TOKEN`（32–200 位字母、数字、`-`、`_`）。
2. 把同一令牌写入 `deploy/hindsight/.env` 的 `DEVFLOW_MEMORY_RELAY_TOKEN`，然后 `corepack pnpm hindsight:up`。改过中继端口时，两边的 `DEVFLOW_MEMORY_RELAY_PORT` 要一致。
3. 调用 `configureProjectMemory({ projectId, enabled: true, endpoint: 'http://127.0.0.1:8890', providerId })`。

Compose 中 shell 里导出的同名变量优先于 `--env-file`；更换令牌后先确认 shell 中没有旧的 `DEVFLOW_MEMORY_RELAY_TOKEN`，再重新创建容器。

Linux Docker 的 `host.docker.internal` 指向网桥地址，访问不到只监听 `127.0.0.1` 的中继，需要设置 `DEVFLOW_MEMORY_RELAY_HOST` 为网桥地址（例如 `172.17.0.1`）。中继仍要求令牌。

中继日志只记录未完成调用的状态和原因（`memory_not_enabled`、`budget_not_ready`、`budget_unavailable` 等），不记录 bank、提示或回答。

## 统一 Native 运行时的主动查询

使用和编码简报相同的项目记忆配置。处于运行状态的根任务可以根据刚读出的文件标识符查询项目决定。每次默认 4 条，上限 8 条、4,000 字节。一个任务最多查询 4 次，包括失败、空结果和重启前的查询。子任务与独立验收作者不能使用这个工具。没有有效归属或配对时不可用。读取已有事实无需调用抽取模型。

本地会话在返回记忆前记录查询时间、授权范围摘要和命中项的 ID 及内容摘要，展示层只显示命中数量。继续执行、收下模型回复和批准交付前会重新检查作用域和变更记录。内容失效时应先核对项目记忆，再取消旧任务并新建任务。该检查依赖 DevFlow 管理的失效记录，不能监测绕过 DevFlow 对远端存储所作的全部修改。诊断与手工复跑见[验证指南](../guides/devflow-tested-delivery.md)。

`memory_search` 的单独配置名查询会去除仅前缀相同的候选。若已在初始简报中注入相似名称或明确的毫秒修订，`read_file` 还能返回行号提醒。审批前请核实后续修订是否解决了差异。该提示不会自动选值或代替项目测试。适用范围见 [ADR 0031](../adr/0031-reversible-context-and-tested-delivery.md)。

明确的整数字面量还会随结果返回 `citedInteger`，包含完整键、值和证据 ID，便于核对。它只描述本次查询的一致结果，不改变写权限。根任务可在 `propose_changeset.memoryRefs` 声明最多 8 条已查询的记忆。只有宿主把它们与同一目标下冻结的修订和独立检查结果关联后才计数。面板显示最近 128 条关联结果。失败后的隔离提醒人核对，不能直接证明记忆是失败原因。

## 验证

用 `corepack pnpm exec tsx scripts/project-memory-nested-recall.mts --cases-only` 查看 8 个嵌套调用及普通参数示例的拆分检查。确认本机已有隔离镜像后，把选项换成 `--local-index`，比较讨论和编码两种额度下约定是否入选。[复现方法与结果](../validation/2026-12-14-nested-recall/README.md)列出了数据来源与验证边界。

先按[隔离容器演练](../guides/devflow-task-lifecycle.zh-CN.md#记忆与启动)准备镜像，再运行 `corepack pnpm test:memory-settings-electron`、`corepack pnpm test:memory-ranking` 和 `corepack pnpm test:memory-lifecycle`。默认都不复用现有 bank，不调用上游模型。离线查看排名与延迟可用 `corepack pnpm report:lifecycle`。

```sh
corepack pnpm exec vitest run \
  apps/desktop/electron/project-memory-capture.test.ts \
  apps/desktop/electron/project-memory-local-store.test.ts \
  apps/desktop/electron/project-memory-governance.test.ts \
  apps/desktop/electron/project-memory-feedback.test.ts \
  apps/desktop/electron/project-memory-service.test.ts \
  apps/desktop/electron/memory-model-relay.test.ts \
  apps/desktop/electron/project-memory-recall.test.ts \
  apps/desktop/electron/native-coding-memory.test.ts \
  apps/desktop/electron/native-coding-memory-check.test.ts \
  apps/desktop/src/components/ProjectMemoryPanel.test.tsx \
  apps/desktop/electron/coding-context.test.ts \
  apps/desktop/electron/hindsight-client.test.ts
corepack pnpm verify
```

这些测试使用假 Hindsight、假上游和假预算，不调用模型。

真实模型验证（合成数据、累计预算账本）：

```sh
DEVFLOW_MEMORY_LIVE_AUTHORIZED=1 DEVFLOW_MEMORY_LIVE_MAX_USD=0.8 \
DEVFLOW_MEMORY_RELAY_TOKEN=<与 Hindsight 相同的令牌> DEVFLOW_MEMORY_RELAY_PORT=8899 \
DEEPSEEK_API_KEY=<已授权的密钥，只在环境中> \
corepack pnpm exec tsx scripts/project-memory-live-validation.mts
```

脚本只在获得提供方、模型和预算授权后运行；每次运行受 `DEVFLOW_MEMORY_LIVE_MAX_USD` 和 3 美元累计账本双重限制，报告写在 `out/project-memory-validation/`，14 项检查全部通过才算通过（2026-10-31 加入约定页之前是 13 项）。它覆盖抽取、召回、知识页和真实讨论（讨论用 `deepseek-flash`，可用 `DEVFLOW_MEMORY_LIVE_CONVERSATION_MODEL` 改），一次约 4 美分；讨论调用按 1M tokens 上下文预留，`DEVFLOW_MEMORY_LIVE_MAX_USD` 至少设为 0.4。结果见[2026-10-28 验证](../validation/project-memory-live-20261028.md)和[2026-10-29 全链路验证](../validation/project-memory-live-20261029.md)。

长讨论分段依赖 Hindsight `replace` 的行为：替换后旧版本里已不存在的内容被删除，从不重发的文档保持不变。升级 Hindsight 后用下面的命令确认，它在 `chunks` 模式的临时 bank 里运行，不调用模型，结束时删除 bank：

```sh
HINDSIGHT_SMOKE_AUTHORIZED=1 HINDSIGHT_SMOKE_ENDPOINT=http://127.0.0.1:8890 \
corepack pnpm exec tsx scripts/project-memory-segments-smoke.mts
```

更大规模的验证用 `scripts/project-memory-full-validation.mts`：53 份合成文档（含真实 Git 历史），覆盖采集裁剪、Hindsight 归纳、会话和编码简报压缩、知识页，以及编码简报和真实 Native v2 编码、阶段 Agent、Gate 评审、两种讨论协议和 `memory_search` 的召回，之后是自动采集、编辑、遗忘、遗忘来源和清空。它有单独的 2 美元账本（`ledger-full.json`），各阶段可以对同一个工作目录续跑；一次完整运行约 0.5 美元，其中编辑和遗忘之后重写知识页约 0.19 美元。`DEVFLOW_MEMORY_FULL_DRY=1` 只构造文档并做不花钱的检查。结果见[2026-10-29 完整验证](../validation/project-memory-full-20261029.md)。

### 历史验证

[2026-10-28 模型验证](../validation/project-memory-live-20261028.md)、[2026-10-31 记忆优化](../validation/project-memory-optimization-20261031.md)与[2026-11-04 收尾验证](../validation/project-memory-closeout-20261104.md)保留当时版本的试验条件。当前检索设置与本机重排请以本页及新建库复测为准。
