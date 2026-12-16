# DevFlow Studio 实测与复现

这里汇总 2026 年 12 月的源码实测。要从头走一遍产品，先看[从工作请求到回归](../guides/devflow-task-lifecycle.zh-CN.md)。要核验某个结论，可以从下面的问题直接进入实现、原始记录和反例。安装包范围以[路线图的发布记录](../roadmap.md#当前发布)为准。

| 要验证什么 | 重点读数 | 证据 |
|---|---|---|
| Vitest 测试使用新函数时能否找到已有调用 | 183 个旧文件加模拟改动，172 个位置与预选一致。别名与带说明的断言在禁网沙箱完成四轮验证，模型回复由脚本提供 | [Vitest 公开测试](2026-12-15-native-vitest-callers/README.md) |
| 提示旧版没有函数后能从哪里改起 | 3 份同题草稿均定位到公开测试第 6 行。5 份已交付补丁未追加提示。只做离线复查 | [原有调用示例](2026-12-15-native-public-examples/README.md) |
| 同一模型下，哪几份补丁可交付 | Flash 首轮各 2/3，另一次新题仅 OpenCode 交付。170 次请求含复测，六份脱敏归档可离线复算 | [三方对照、失败和费用](2026-12-15-flash-report/README.md) |
| 缩短列表仍付不起下一次预留怎么办 | 在副本中只缩短 3 条旧搜索，原预算可继续。另用人工对照验证更换测试入口的效果，未计为交付 | [搜索与请求预留](2026-12-15-native-search-budget/README.md) |
| 如何发现回归测试在原版跑不到断言 | 两份旧草稿都能提示。另一次 Flash 复测恢复了真实截断，草稿通过 32 + 8 项检查，但仍有 1 个测试报错，未交付 | [新测试与原版入口](2026-12-15-native-original-api/README.md) |
| 费用预留挡住了提交怎么办 | 两份冻结会话各申请一次，原先都被拒，缩短 9 条旧列表后均获准，逐条回查一致。离线重放不计交付 | [提交前的请求预算](2026-12-15-native-task-budget/README.md) |
| 开发回复被截断后能否继续 | 两种工具菜单均可回读。整仓另行复测两份草稿都通过 32 项行为与 8 项调用方检查，未满足交付条件。这两次未触发开发扩额，后一次单独诊断触发并恢复 | [开发纠错与提交前预算](2026-12-15-native-coding-output/README.md) |
| 折叠后还能看到异步失败吗 | 保护整组延迟失败和超时。同一新题中，Studio 接入的 OpenCode 交付并贡献两处生产改动 | [异步失败、独立复核与采用](2026-12-15-native-deferred-failures/README.md) |
| 新测试有没有漏掉改动的调用方 | 真实交付离线重放，宿主发现只测了排序，提示复查阅读工具。导入图不能证明运行时覆盖 | [公开计划通过后的复查](2026-12-15-native-test-imports/README.md) |
| Native 每轮整仓校验要花多久 | 在 2,934 个文件上重放相同操作，启动至待审中位数从 60.85 秒降至 44.88 秒，减少 26.2%。三份内容和回归证据相同 | [宿主用时与完整性](2026-12-15-native-snapshot-io/README.md) |
| Studio 自己修好的阅读建议用上了吗 | 导出原稿通过 12 项行为和 7 项调用方检查。另补 4 个边界用例，修复原稿仍会指错行的 1 例 | [原稿、测试移植与坐标修正](2026-12-15-native-reading-ranges/README.md) |
| 同样的预算下 OpenCode 能否进入开发 | 同一批 Flash 三题，Studio 接入的 OpenCode 和两版 Native 各交付 2 份。独立出题和权限机制不同 | [中继计量与三方对照](2026-12-15-opencode-metering/README.md) |
| 独立验收被截断后能否继续 | Flash 原题复测，改动版交付 1 份，出题第二次成功，未触发扩额。对照版连续 3 次截断 | [起草限额和自动修正的回归测试](2026-12-15-native-author-recovery/README.md) |
| 新版在相同模型下能交付更多吗 | Flash 1214 三题中两版 Native 都交付 2 份，1 道新题。两版的私有验收都漏掉了一个调用方反例 | [首次写入、有效测试与补丁](2026-12-15-native-runtime-contracts/README.md) |
| 哪次交付真的用在了 Studio | 检索改动尝试 5 次，选中的原稿通过 27 项外部检查，新测试能复现旧问题，代码审阅另计 | [检索改动、全部尝试与审阅](2026-12-13-harness-experience/studio/README.md) |
| 在整仓里能推进到哪一步 | 本地 Qwen 4B 配三种执行器的 10 个新题均为 0/10。另有历史 31 题和单独的外部模型小样本 | [整仓交付与失败定位](2026-12-13-repository-evaluation/README.md) |
| 在同一失败处能恢复吗 | 两个已见任务的六次完整尝试没有交付。另行重放导入错误，有提示时第 2 次请求修好，对照用到第 6 次 | [完整任务与中途恢复](2026-12-14-native-field-repair/README.md) |
| 嵌套调用会挤掉后面的需求吗 | 同样的 4 个合成问题，在讨论和编码的预算下，末句约定由 0/4 变为 4/4。项目修复通过 18 项外部行为检查 | [桌面查询与隔离索引](2026-12-14-nested-recall/README.md) |
| 能否修正自己生成的测试 | 新版在字段任务里用普通补丁改对 5/5 处，括号任务第一次请求就精确删掉多余字符。两份测试仍不能证明回归 | [限定位置的补丁](2026-12-14-native-targeted-edit/README.md) |
| 新写的 Node 测试能执行到断言吗 | 两个已知现场中，首次生成可运行的从 0/2 到 1/2，仍未识别正确实现。另一份导入补丁由 CLI 重放，加载后 4 个用例未通过 | [生成、导入和整题复测](2026-12-14-node-test-authoring/README.md) |
| 旧工具结果还能找回来吗 | 合成档案 8 次都找回目标值，额外查询也计入开销 | [档案实验](2026-12-12-runtime-evidence/README.md#上下文与成本) |
| 有限预算里能交出正确代码吗 | 同一组 30 题，Agent 首稿 26 题通过，限一次返修后 27 题 | [四路对照](2026-12-12-runtime-evidence/README.md#真实模型与独立判题) |
| 模块级历史问题能修几道 | 从 12 个历史问题提取模块，初轮 7 → 8 题通过 | [逐题人工介入](2026-12-12-studio-cases/README.md) |
| 错误记忆会改变代码吗 | 核对来源后，应修改的 48 次中正确修改 44 次，另 24 次应保留的全部保留 | [记忆污染与纠正](2026-12-13-memory-lifecycle/README.md) |
| 已知故障能带来什么检查 | 真实索引、桌面经验复用、[四题三方对照](2026-12-13-harness-experience/deepseek/README.md)与 41 题公开测试兼容性 | [从历史记录到回归测试](2026-12-13-harness-experience/README.md) |
| 一万个任务怎么排队 | 三轮入队中位 1,163 条/秒。一次容量实验只领取 80 条 | [队列与容量](2026-12-13-reliability/README.md#一万个任务进入队列后会怎样) |
| 命令行能否独立交付、团队怎样交接 | 本机模型完成购物车修复、四次整仓诊断未交付、重启和四轮回归、补丁导出、两个浏览器会话的交接与撤权 | [无界面开发与协作](2026-12-13-headless-collaboration/README.md) |
| Worker 退出后会重复执行或扣费吗 | 普通任务可接管，可能已计费的调用暂停等核账 | [进程与网络故障](2026-12-13-reliability/README.md#进程消失时能重试哪些操作) |
| 沙箱和追踪能证明什么 | 第一次浏览器交付成功，追踪丢了中间的召回记录。修复后重跑三个阶段 | [追踪缺口与复验](2026-12-13-reliability/README.md#长任务的追踪窗口) |
| 第二个 Agent 值得用吗 | 24 次尝试含 2 次缺交，独立审查路径最终通过 17 次 | [配对和增量成本](2026-12-13-collaboration/README.md) |
| 测试全绿能否复现原问题 | 12 题里 9 套终稿能复现旧问题，其中 8 套又检出两个指定变体并完成隔离交付 | [公开测试与反例](2026-12-13-test-comparison/README.md) |

## 真实仓库对照的起点

[优化前版本、任务选择与 27 个问题的证据](2026-12-13-native-baseline/README.md)固定两套独立评测的边界。[Qwen 4B 本机整仓诊断](2026-12-13-repository-evaluation/README.md)已运行 10 道新题与 31 道历史题，共 123 次。两组都未达到独立交付要求。[早期复测](2026-12-13-harness-experience/README.md)按模型和已见任务另计。当前的 [Flash 实测](2026-12-15-flash-report/README.md)将首次交付、复测和人工协助分开。[Studio 检索改动](2026-12-13-harness-experience/studio/README.md)可直接对照模型交付、外部检查和人工审阅后的提交。

## 桌面编码

### 为什么保留原文

桌面端默认关闭后台预折叠。可在[上下文面板](../../apps/desktop/src/ContextEngineeringPanel.tsx)勾选「Context Collapse 后台预折叠」，本次进程生效。也可在启动时设置 `DEVFLOW_CONTEXT_COLLAPSE_ENABLED=1`。

[共享折叠逻辑](../../packages/shared/src/node/context-collapse.ts)处理已闭合的工具调用和结果。[桌面上下文](../../apps/desktop/electron/native-coding-context.ts)按边界保留最新活动与来源标识，允许同会话回读。Worker 只在[本次租约](../../apps/worker/src/runner/cloud-context.ts)内保存原文。语义摘要会消耗一次模型调用，摘要本身不能证明原文或授权操作。

[合成实验](2026-12-12-runtime-evidence/live-context.json)中，完整历史和折叠各跑两次，平均输入从 13,920 降至 3,469 token。另一组含生成摘要的开销，平均为 14,902。模拟窗口、输入和缓存状态都会影响差值。档案定位成功不能证明能正确执行跨多次修订的要求。详见[开放源码对照与取舍](../adr/0031-reversible-context-and-tested-delivery.md)。

### 为什么保留两种执行器

[Native 策略](../../apps/desktop/electron/harness/policy.ts)让宿主控制编辑范围、升级和审批。默认 Auto 从 Fast 开始，必要时在同一会话转入 Agent。OpenCode 有独立的工具循环，由适配层处理[子任务](../engineering/opencode-bounded-tasks.md)和授权。[容量检查](../../apps/desktop/electron/harness/capacity.ts)分别检查上下文、请求字节和整项任务上限。[提交预算](../../apps/desktop/electron/harness/delivery-budget.ts)按近期消耗提示收敛，真正的额度仍在请求前核验。

[30 题](2026-12-12-runtime-evidence/README.md)含 8 道历史修复的缩减版和 22 道构造题。20 道开发题、10 道预先留出的题，每条路径跑一次。历史 V2、Agent（记录中的 V3）、OpenCode、Auto 的首稿及最终成绩依次是 23 → 23、26 → 27、20 → 23、24 → 26。执行器的工具与权限有差异。`handoff-restart` 的撤销检查四路均失败。评分停在审批前，不能解释成 PR 交付率，也未完成[早期 31 题发布对照](../evaluation/README.md)。

### 真实问题如何进入开发

以 #315 尾答恢复、#317 会话费用、#321 记忆重试为例，先把问题边界写进[任务目录](../../scripts/studio-cases/catalog.ts)，再冻结有缺陷的初始文件、参考实现和[单条规则被破坏的反例](../../scripts/studio-cases/controls.ts)。[四轮结果](2026-12-12-studio-cases/README.md#四轮结果)把缺交留在分母，分别记录模型的实现和私有测试质量。任务拆解、多文件集成、最终取舍和完整回归由维护端完成。第四轮首份私测只接受 4/12 份参考实现。下文公开测试实验的可见信息和返修方式不同，两组比例不能直接相减。

## 记忆与后台服务

### 召回了正确来源，仍然可能改错

[事实复核](../../apps/desktop/electron/project-memory-review.ts)与[召回](../../apps/desktop/electron/project-memory-recall.ts)核验归属、来源和版本。冲突未解决时保留现状。用户的复核有效 30 天，读取不续期。参见[更正、隔离和遗忘](../adr/0034-project-memory-evidence.md)。

24 个合成配置任务按三种顺序重复，并比较无记忆、原始召回、核对来源三组，共 216 次模型调用。[原始召回与核对后](2026-12-13-memory-lifecycle/README.md)正确修改从 9/48 到 44/48，应保留却被改动从 12/24 降到 0/24。另一个 1,218 条材料的检索实验中，长需求命中从 6/36 到词法重排的 30/36，但留出编码问题的首条正确结果平均倒数排名从 0.724 降到 0.686。检索命中和正确交付需要分别验证。

### 一万个任务从入队到领取

两个 API 副本共享 [PostgreSQL 队列](../../apps/api/src/repositories/postgres-execution-job-repository.ts)。24 个客户端向 20 个组织各提交 500 个任务，压测时放宽入队速率。三轮 p95 分别为 26.8、28.1、28.9 毫秒。两个节点各 24 槽，手动加入第三个 32 槽节点，合计领取 80 条，重复 0 条，还有 9,920 条排队。每个组织最多占 4 个有效租约。容量建议降到零时仍有积压。详见[容量与人工扩容](../guides/devflow-worker-operations.zh-CN.md)。

### 安全接管和未知费用

[Worker](../../apps/worker/src/runner/job-runner.ts)的旧租约无法提交新结果。终止正在执行命令的 Worker 后，实测在第 5.396 秒确认接管，旧提交被拒绝。若模型端已经收到请求，[网关](../../apps/api/src/repositories/model-gateway.ts)和[派发记录](../../apps/api/src/repositories/worker-model-dispatch.ts)保留可能产生的费用。保护期后，两份相同模拟账单只产生一次入账。实测还包括重启 API、数据库断连与模型响应中断。参见[何时可以重试](../adr/0033-worker-leases-and-model-routes.md)。本机多进程与容器测试未覆盖多机房故障。

### 容器与追踪

[桌面命令运行器](../../apps/desktop/electron/coding-command-runner.ts)为新增测试对照使用固定镜像、只读目录及断网容器。[Worker 的追踪窗口](../../apps/worker/src/runner/run-trace.ts)最多保留 64 条操作，优先保留开头和每类操作与结果的首次记录。修复 #342 后，[三轮浏览器交付](2026-12-13-reliability/trace-retention.json)能看到召回记录，验收分别通过 5/5、5/5、7/7。追踪有界，完整日志仍需独立管理。

## 审查与交付

### 让独立会话审查，还是由原作者自查

[委派权限](../../apps/desktop/electron/native-coding-delegation.ts)限定角色和路径。[独立审查者](../../apps/desktop/electron/native-coding-peer-review.ts)看冻结差异，不能署名批准。12 题各尝试两次。22 次有初稿，自查和独立审查复用相同初稿并轮换先后。#318 两次缺交，#315 两次用完步数只能沿用初稿，剩下 20 次实际发起审查。初稿通过 14/24，自查后有效通过 13/24，缺交时保留原稿为 14/24，独立审查及按需返修后通过 17/24。自查和独立审查路径分别新增 70、91 次调用。自查要求重新提交，审查路径可以保留原稿。详见[比较设计及误判](2026-12-13-collaboration/README.md)。

### 当实现和测试同时由模型编写

审查页的[容器对照](../../apps/desktop/electron/native-coding-regression-runner.ts)只执行新增的独立 Node 测试。开发阶段还可授权[提交前复现](2026-12-13-harness-experience/README.md#先改了实现如何知道新测试能抓住原来的问题)，将原测试作为必须通过的对照。对同一修订分别跑两次原版和修改版。真实工作中仍须核对断言是否针对用户报告的错误。[五次同题并行演练](2026-12-13-test-comparison/README.md#再让两个-agent-从零写实现和公开测试)有四次完成隔离交付。第四场项目测试通过、审查同意，原版也全部通过，演练停在待审。脚本模拟协调和审批。开发、编写测试、返修和审查用真实模型。操作步骤见[桌面指南](../guides/native-coding-harness-v3.md#对照运行新增测试)。

## 在本机核验

在源码根目录使用 Node.js 24 和仓库固定的 pnpm 9.15.0。依赖安装后，以下命令读取已归档的结果，不会联系模型服务。

```sh
corepack pnpm report:peer-review
corepack pnpm report:generated-suites
corepack pnpm eval:repository-report
node --import tsx scripts/repository-evaluation/followup.mjs
corepack pnpm exec vitest run scripts/benchmark/score.test.ts scripts/studio-cases/score.test.ts scripts/studio-cases/generated-score.test.ts
```

要实际运行程序，可按[本地确定性演示](../../README.md#try-the-desktop-with-deterministic-demo-runtimes)启动 Electron，或按[测试交付指南](../guides/devflow-tested-delivery.md)准备隔离容器。真实提供方调用需另外授权，重放账本无法重新生成模型答案。发布验收、历史实验与当前源码分开保留。
