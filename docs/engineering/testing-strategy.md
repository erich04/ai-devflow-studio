<a id="devflow-studio-testing-strategy"></a>

# DevFlow Studio 测试策略

DevFlow Studio 对新增行为遵循测试驱动开发：先写最小的失败契约测试，再实现足以通过测试的行为，最后在同一组测试保护下重构。未涉及的测试数据驱动界面，无需追溯重写为 TDD。

<a id="current-persistence-baseline"></a>

## 当前持久化基线

- Team/API/Postgres 使用 [Team schema v41](../../apps/api/src/db/schema.ts)。v41 的运行交接记录单独保存在 `run_collaboration_entries`。`apps/api/src/db/rls-live.test.ts` 使用真实 Postgres 检查租户隔离。迁移测试覆盖新建数据库；含数据的 v11→v12 交付系列升级；v12→v13 服务商权威过期契约，不为旧版已签发凭据编造过期证据；v13→v14 有边界的服务商重试；v14→v15 已验证发布证据采用，保持旧凭据授权支持的发布不变；v15→v16 仅含元数据的 Agent Runtime 投影，不编造运行时摘要或审计；v16→v17 仅含元数据的 Agent Memory 投影，不编造记忆摘要或审计；v17→v18 为同一记忆生命周期版本增加独立质量审计版本；v18→v19 创建空的协调元数据投影；v19→v20 限定认证服务商，保留 GitHub 账号、接受 `local-development`、拒绝未知服务商；v20→v21 编码摘要约束接受 `native` 引擎并保留已有引擎值。保留记录沿用预留质量版本 0，直到首个新投影完成收敛；新记录从 1 开始。
- Electron/SQLite 使用 [Desktop schema v44](../../apps/desktop/electron/local-store-schema.ts)。本地存储测试覆盖新建数据库；Desktop schema 17→18 保留运行时数据的升级；18→19 只增加原生工具元数据审计，不编造授权或审计记录；19→20 增加 Local MCP 安装/审计来源，不编造安装或 MCP 审计；20→21 保留同步队列并仅允许运行时元数据摘要；21→22 检索索引迁移不编造快照、片段、向量或引用；22→23 惰性记忆候选迁移不编造候选；23→24 持久化修订/头版本/墓碑/派生索引/审计迁移不编造生命周期记录；24→25 移除来源候选唯一约束，但不丢失修订、头版本、墓碑、索引或审计历史；25→26 增加运行上下文，不编造附件；26→27 保留元数据同步队列、允许精确的记忆摘要 ID，不改变已有记录；27→28 协调会话迁移不编造会话、任务、图、交接、租约、审计或检查点；28→29 保留队列并允许精确协调会话 ID，不改变已有操作；29→30 增加编码差异净化来源；30→31 增加内容扫描/操作者处理结果；31→32 增加可索引的已存证据隐私来源；32→33 增加项目编码运行时配置及不可变 Native v2 Change Set。测试还覆盖 34→35 本地会话迁移，不编造聊天。所有迁移源码摘要均被锁定；隐私维护必须在全部迁移提交后进行；持久化只有一条“临时文件→原子重命名”出口；迁移失败须回滚；未知的新 schema 必须拒绝打开。

当前团队库还要检查组织隔离、模型预算、任务租约、Webhook 去重、共享入队额度和交付经验纠正事件。桌面从不同历史 v42 升级时要保留已有的会话与修订，参见[迁移验证](../../apps/desktop/electron/native-coding-schema-migration.test.ts)。

### 历史里程碑覆盖

下列 V2.1 和 V2.2 验收描述当时冻结的契约。旧记忆候选和晋升流程已退出当前桌面工作流，现行验证见[项目记忆](project-memory.md#验证)。

- 已完成的 V2.2 Slice 3 矩阵证明：固定且归 Electron 主进程所有的 Specialist 注册表、不透明任务权限重验、精确子运行时/上下文创建、原子提交终态结果及确定性依赖汇合、固定的快速失败归因，以及记录为 `task_retried` 的一次只读 `repository_read` 恢复。同进程与冷启动重放都不重复 Specialist 启动、结果、交接或重试；可变或有歧义的副作用仍不允许重试。协调/存储/注册表/权限专项矩阵共 275 项测试通过。
- 已完成的 V2.2 Slice 5 矩阵证明：严格仅含元数据的桌面投影、仅带标识与版本的渲染进程命令、主进程构造固定计划、精确启动/恢复 Specialist，以及经确认的单调取消。冷启动后，通用运行时恢复无法认领协调表引用的 Supervisor 或 Specialist 运行时。安装包门禁保存一个部分执行的三任务 DAG 和一个已启动只读 Specialist，重新打开后保持完全相同的会话/任务/运行时/审计/检查点证据，记录 `coordinationRestartDuplicateEffects: 0`，取消协调，再完成未改变的单 Agent GitHub 交付路径。
- V2.1 检索索引测试证明：持久化失败时，原子激活保留此前的当前快照；来源更新/删除清除过期的当前身份；损坏、不匹配、跨作用域、非有限数或超过 1024 片段的状态均拒绝使用。显式且有边界的重建只恢复派生索引状态，保留所属本地项目和 Run。已完成的 Slice 3 矩阵通过 143 项本地存储测试和 43 项共享检索测试；仓库验证通过 192 个测试文件、2729 项测试。
- 已完成的 V2.1 Slice 4 记忆矩阵证明：仅从已接受结果生成惰性候选；主进程持有不透明的提升/修订/删除能力；保留不可变历史；显式报告乐观并发冲突；按作用域/可见性/过期状态过滤；先写墓碑再停止检索；持久化失败回滚；重启后安全清理派生索引；审计仅含元数据；阻止旧重放。通过 152 项本地存储测试和 48 项共享检索/记忆测试；活跃阶段文档契约推进到 Slice 5 后，仓库单元验证通过 192 个文件、2743 项测试。
- 已完成的 V2.1 Slice 5 上下文矩阵证明：schema 25→26 不编造附件；运行时创建与完整主进程上下文原子提交；精确重放/冷启动后保持一个附件；知识刷新和记忆修订/删除/过期均无法通过当前性检查；即使初次检查与持久化能力授权预留之间权限发生变化，过期上下文也不会触发任何外部工具工作。渲染投影 v2 仅暴露附件/计数/身份摘要来源；桌面可见知识引用和持久记忆计数，来源路径、正文及作用域会话保留在主进程。专项矩阵通过：155 项本地存储、18 项桌面运行时、8 项共享上下文、3 项渲染投影、1 项渲染访问、1 项控制台状态及 3 项运行时面板测试。独立记忆生命周期矩阵通过 4 项共享投影、6 项主进程访问、6 项主进程人工操作和 7 项面板测试。安装包零重复执行验证后，仓库单元验证通过 197 个文件、2790 项测试。
- V2.1 的 Agent Memory 生命周期界面验证过陈述修订、删除墓碑和中断恢复。当时的投影要求原始输出、本地路径和已删除陈述仅保留在主进程。现行面板验证 Hindsight 事实、来源失效、检索设置和显式约定。
- 已完成的 V2.1 Slice 6 矩阵证明：Team schema 18 不编造记忆摘要；Desktop schema 27 保留旧队列记录；精确的生命周期与已接受上下文变化合并为一个仅带标识的操作；Seed/Postgres 分别对生命周期和质量投影执行单调版本校验；Web 拒绝额外本地内容，不提供记忆或运行时修改动作。
- V2.1 候选版本绑定评估器运行时移除服务商和凭据权限。它绑定精确候选 SHA、冻结语料 SHA-256 及 ADR/PRD/共享契约组合 SHA-256；比较词法检索与混合检索，以及无记忆与作用域内有效记忆；要求达到精确引用下限，并且付费服务商调用、生命周期、隔离、删除、复活、来源、原始输出、路径或机密违规均为零。团队投影质量使用独立 `qualityVersion` 证据，不能代替本地记忆内容或提升权限。完成状态只接受不可变的双文件证据集，以及通过候选版本的干净直接子提交中的事实文档更新。
- 桌面安装包试点必须精确执行一次 `scenario.evaluate` Local MCP 工具，持久化一条 started 和一条 succeeded、绑定安装身份的元数据审计；冷启动后保留一个已接受动作，不再授权、调用 MCP 或新增审计。还须完成一次获批的确定性原生编码修复，保存一个权限决策和精确的读取/写入/已保存测试审计对，冷启动后不重复工具副作用。同次安装包运行还须从已接受观测中原子生成一个惰性候选，提升、修订一次、写墓碑并清除，再重新打开并验证：一个候选、两个修订、一个墓碑、四条精确记忆审计、零派生索引记录、`memoryRestartDuplicateEffects: 0`。此外，部分活跃的 V2.2 协调会话冷启动后不得重复接受启动或增加持久记录；取消其子运行时，返回 `coordinationRestartDuplicateEffects: 0` 和 `coordinationCancellation: passed`，再继续原有单 Agent 对比。
- 编码执行器契约测试须证明：能力拒绝发生在服务商/工作区副作用之前；请求归主进程所有且不含路径；权限轮次有序且有上限；重复权限和过期时审批被拒绝；无需权限的完成路径可运行；成功/失败/取消/超时统一返回体现清理状态的终态结果。渲染投影、组件和端到端测试覆盖空闲、全部活跃与终态、精确 Run/Node/Project 作用域、冲突历史、过期/TTL/摘要失败、多文件不折行审查、工作台到 Agents 的焦点转移、新 Run 重试说明，以及已删除工作区拒绝。

<a id="test-layers"></a>

## 测试层次

- **共享领域逻辑**：`packages/shared/src/*.test.ts` 中的 Vitest 单元测试覆盖策略、知识、命令安全、同步、交付状态、脱敏和验收契约。
- **Electron 主进程与 preload**：解析器、本地存储、运行时、IPC 和冒烟测试覆盖文件系统、Shell、SQLite、凭据、发布、重启核对及受控写入路径。渲染端测试须证明其只收到交付状态，未收到 GitHub App 凭据。
- **API/Postgres**：路由与仓储测试覆盖请求校验、角色/会话权限、仓库绑定、交付请求审批、凭据授权、远端核验、Draft 完成、撤销、审计和脱敏。
- **桌面/Web 界面**：组件测试覆盖可见状态和明确用户操作；浏览器端到端测试覆盖工作台与团队控制台路径。
- **确定性 GitHub 交付**：模拟 GitHub 客户端和本地裸仓库证明精确提交、非强制发布、跨尝试采用已核验发布证据及 Draft 核对，无需写入外部服务。
- **桌面安装包**：冒烟覆盖生产主进程/preload/渲染进程边界、本地 SQLite、本地模拟 API、本地裸仓库、崩溃/重启核对和凭据不落盘。试点还经可信 Local MCP 测试环境完成一次无副作用 Agent Runtime，证明冷启动后已接受动作数仍精确为一。它还通过真实工作流/Gate 前提、一次编辑批准、已保存测试及精确的零重复执行恢复，运行原生编码路径。
- **全新系统与生命周期**：Postgres 和 Docker 冒烟验证当前迁移、真实服务连接、保留数据卷升级、事务重试和有边界的回滚。
- **私有沙箱**：明确授权的私有 GitHub 沙箱仅为冻结候选版本验证真实 GitHub App 认证和一个 Draft PR。

### 从验收标准到交付证据

1. 将用户可观察的结果写成带编号的标准，保留正常、边界、错误与原有行为。模型可以起草输入和预期，仓库所有者检查并提交。案例绑定标准摘要，改写标准后要重新核对。
2. 先在基线运行。复现缺陷的用例应在原版触发对应断言，在修复版通过。保护既有行为的用例应在两版都通过。按标准 ID 调试只用于定位问题。交付前在干净环境运行完整计划，核对实际输出、错误输出和退出码。
3. 冻结计划与起点后比较实际执行路径。桌面新建任务使用 Native 或 OpenCode，历史 V2 可作为评测基线。分开记录模型自述、项目自测、独立验收和人工确认，交付前复核准确字节。
4. 中断测试在工具记录保存后关闭会话，重开数据库，检查可回读的来源、失效的授权和未确认的写入。比较记忆策略时固定任务与裁判，同时报告失败的样本。

[桌面和 CLI 复跑指南](../guides/devflow-tested-delivery.md)覆盖 Node 和 Python 命令行用例。[任务交付演练](../guides/devflow-task-lifecycle.zh-CN.md)补充服务验收、定向故障、修复、回归与重启。新建独立问题时同时锁定原始失败、正确参考与局部修复反例，不能用同题复测替换首次结果。[实测与限制](../validation/2026-12-12-lifecycle/README.md)分别记录各组结果。

公开回归测试还要检查能否复现。对新增独立 Node 测试，先固定原版和修改版，交替运行，核对用例身份与断言失败位置。两版都通过只能说明这些用例没有观察到差异。用参考版排查误报，再用每次只破坏一条规则的变体检查漏报。参见[计分、缺交与复测边界](../validation/2026-12-13-test-comparison/README.md)。

Web 类型检查在临时目录执行 Next 构建，使用源文件和已安装依赖，不复制 `.env.local`。开发服务器、浏览器测试和类型检查有各自的生成目录。正式 `build` 和 `test:build-output-smoke` 都会写入正式输出目录，仍要串行执行。

<a id="required-gates-by-change-type"></a>

## 按变更类型要求的门禁

- 共享策略、治理或交付状态转换：先失败的共享单元测试、`typecheck` 和相关集成测试。
- Gate 审批、交付请求审批或例外写入路径：共享/单元测试，加 Electron 或 API 权限覆盖。
- 桌面执行或发布：Electron 运行时/单元覆盖，加桌面安装包冒烟。
- 团队 API、迁移或 Postgres 持久化：路由/仓储覆盖，加 Postgres 冒烟。
- Compose、升级、备份或回滚行为：Docker 生命周期冒烟。
- 用户可见工作流界面：组件测试；影响操作路径时增加浏览器端到端测试。
- 桌面执行以 macOS 为主，按范围增加 Electron 真实窗口、受控文件系统和命令验证。日常验证运行通用脚本检查。

<a id="verification-commands"></a>

## 验证命令

日常运行 `corepack pnpm verify`，包括类型检查、Vitest 和通用运行脚本检查。涉及浏览器、Electron、Postgres、Docker、打包或真实服务时，另按上文选择相应门禁。Docker 题库与服务浏览器用例需要显式配置镜像和开关。无开关时跳过的用例不能计为通过。

### 历史发布矩阵

以下保留 V1.5 候选的命令范围。当前发布依据见[路线图](../roadmap.md)。

```bash
corepack pnpm verify
corepack pnpm build
corepack pnpm test:build-output-smoke
corepack pnpm test:e2e
corepack pnpm test:electron-smoke
corepack pnpm test:native-coding-electron-smoke
corepack pnpm test:v15-github-delivery
DEVFLOW_DATABASE_URL=postgres://... corepack pnpm test:postgres-smoke
DEVFLOW_DATABASE_URL=postgres://... corepack pnpm test:local-auth-postgres-smoke
corepack pnpm test:docker-smoke
corepack pnpm test:docker-lifecycle-smoke
corepack pnpm build:desktop-pilot
corepack pnpm test:desktop-pilot-smoke
DEVFLOW_PACKAGED_SMOKE_NETWORK_MODE=offline \
  corepack pnpm test:v15-github-delivery-packaged-smoke
```

V2.2 精确候选版本的 `workflow_dispatch` 也是产物的权威来源。其 `macOS verify` 任务上传 `ai-devflow-studio-v22-candidate-desktop`；正式 V2.2 验收记录该归档摘要。本地 `release:status` 和 Release 工作流均重新读取索引/清单，并对同一归档字节计算哈希。Release 工作流还在下载前通过 GitHub Run 与 Job API 核验记录。可以对当前 Runner 重建包做冒烟，但不能静默替换候选产物。

<a id="external-cost-and-remote-write-boundary"></a>

## 外部费用与远端写入边界

确定性和安装包 GitHub 交付门禁使用本地模拟服务和本地裸仓库。真实私有 GitHub 沙箱是另行授权、仅用于发布的门禁：一个候选版本、一个获批分支、一个 Draft PR，不自动重试，绝不合并。

本策略不授权付费服务商冒烟。固定回放可以在隔离配置下驱动真实 OpenCode 可执行文件，上游使用本机模拟端点。向外部模型发送请求须另行明确提供方、数据范围和费用。

<a id="unified-workbench-coverage"></a>

## 统一工作台覆盖

`test:workbench-conversation-electron-smoke` 使用真实文件页面、preload、主进程、SQLite 及结构化服务商 HTTP 客户端，模型端点独立隔离。它打开八个默认节点的全部页签，检查计数和会话动作，覆盖问题、明确发布提案、私有记忆、独立历史、重试、取消、重启及响应式主题。

安装包 GitHub 交付冒烟还在真实测试仓库编码、测试通过、获批分支发布、Draft PR 核对和最终业务验收后查询每个节点。聊天须看到完成状态、编码证据、通过的测试、交付意图和最终 Gate 策略，不得再修改工作流。覆盖矩阵见 `workbench-conversations.md`。
