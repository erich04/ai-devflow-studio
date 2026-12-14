# 编码执行器评测与证据

## 先选择对应的试验

- [完整 Studio 仓库的开发对照](../validation/2026-12-13-repository-evaluation/README.md)分开报告 10 个新题和原 31 题。在固定的本机模型和时间限制下，123 个计划位置均已运行，两个分组均无通过独立验收的交付。原发布门槛没有通过。使用 `corepack pnpm eval:repository-report` 离线复算，外部模型小样本另加 `paid`。

- [已知题复测与检索代码交付](../validation/2026-12-13-harness-experience/README.md)区分模型写过的草稿、独立验收通过的交付和经过代码审阅的提交。用 `node --import tsx scripts/repository-evaluation/followup.mjs` 复核归档，完整提交关系检查需要本地 Git 历史。
- [当前源码的实测索引](../validation/README.md)连接 [30 题四路对照](../validation/2026-12-12-runtime-evidence/README.md)、[12 个真实问题](../validation/2026-12-12-studio-cases/README.md)、[独立审查](../validation/2026-12-13-collaboration/README.md)和[生成测试](../validation/2026-12-13-test-comparison/README.md)。这些数据集的分母、可见信息和收尾条件不同。
- [2026-12-12 任务交付和执行器对照](../validation/2026-12-12-lifecycle/README.md)覆盖公开问题重建、真实模型、独立容器判分、长输入召回和后端负载。用 `corepack pnpm report:lifecycle` 离线复算。新题与同题复测分开报告。
- [上下文与交付试验](../validation/2026-12-12-devflow/README.md)保留长窗口、压缩和受控任务的早期对照。用 `corepack pnpm report:delivery` 复算。
- 下文是原 31 题 Native V3 发布比较协议。2026-10-27 的 r8 有 10 题、31 次观测，三个执行器都未通过独立验收，V3 出现 5 次错误成功。r6 和 r7 分别保留 21/93 与 5/93 次观测，两轮遇到 HTTP 402。详见[原始记录](native-coding-v3-live-20261011.md)。后续小样本没有补齐这套发布比较。

默认使用固定回放或离线记录。真实模型试验需要另行核对提供方、数据范围、当次预算和终止条件。

## 固定输入与资格

- [任务候选集 v2](native-coding-v3-tasks.json)：35 项，固定仓库、基线 SHA、参考修复 SHA、验收文件和开发/保留划分。
- [行为任务说明](native-coding-v3-task-briefs.json)：逐题写明现象、期望行为和不可破坏的边界。真实模型输入使用这里的 `prompt`，不再只给提交标题；运行前同时冻结本文件与候选清单的摘要。模型看不到资格报告、参考提交或验收测试。
- [实际资格结果](native-coding-v3-qualification-20261011.json)：31 项合格，4 项保留为不合格；合格要求参考修复全部断言通过，基线至少一个断言失败。编译/收集错误、超时不能冒充成功复现。
- [公开测试计划](native-coding-v3-public-test-plans.json)：每题三个执行器使用相同的保存命令。选择基线已存在的对应测试文件；全部是未来新增文件时，按同目录最长名称前缀选择现有测试。只使用基线内容，不公开未来断言。这是局部回归，不是全仓库发布验收；私有参考断言和原 31 题保持不变。
- [公开测试资格记录](native-coding-v3-public-qualification-20261011.json)：31 项、2,923 条断言通过；保留首次虚拟时钟失败、同条件复验、代码摘要与原始日志来源。
- [最初 30 项清单](native-coding-v3-tasks-v1.json)保留。尚未进行任何模型实验时，因资格检查发现问题追加了 5 项；没有按模型输赢筛题。
- 不合格原因：01 的基线也通过；16、18 同时依赖 Playwright，当前 Vitest 资格工具没有覆盖；33 的参考修复仍有一项断言失败。它们不算解题成功，也不从报告抹掉。

原始资格输出在忽略目录 `out/native-v3-evaluation/qualification-20261011-r2/`，包括每题基线/参考测试 JSON、安装日志、验收文件与报告摘要。前 30 项的结果沿用相同任务定义的首次实际执行，保留 `sourceManifestDigest`；新增 5 项另外执行。每一份参考断言都有固定 SHA，不能从候选的测试结果反推通过。

## 复验题目

```sh
node scripts/native-coding-evaluation.mjs qualify docs/evaluation/native-coding-v3-tasks.json out/native-v3-evaluation/new-qualification
```

也可以在最后追加一个或多个任务 ID。脚本在独立临时目录导出精确基线及参考版本，将参考验收测试放入验证副本，按各自 lockfile 安装依赖后实际运行。没有挂载开发仓库的 node_modules，也不向历史测试传递模型密钥等环境变量。目录是新建的；失败事实保留，不能覆盖旧输出假装首次通过。

这一步只验证题目的基线/参考测试。行为任务说明根据相应提交的公开问题和新增行为断言整理，不改变已有资格结果，也不把资格通过解释为提示已完成实测。历史回归题之外的[交互与故障实验规程](native-coding-v3-interactive-protocol.md)单独覆盖深层调查、澄清、插话、恢复、子任务、文件变更和证据失效；不能用一个总通过率遮盖未测类别。

## 三执行器运行规则

`scripts/native-coding-public-plans.mts qualify <公开计划> <新目录>` 使用真实命令执行器、隔离 Git 基线和冻结依赖安装，先证明每条公开保存命令可运行。报告保留通过/跳过数、进程收据、日志摘要及执行代码摘要。冻结实验前必须存在覆盖全部 31 题的匹配资格结果；不得根据模型输赢省略题目。完整产品仓库的发布、历史和元数据测试仍由产品 CI 运行。

已有明确基线失败时，可在命令末尾追加任务 ID，在新目录复验；原输出不覆盖，完整冻结仍要求全部 31 项结果。首次公开资格检查中，30 号题的已有 HTTP 引擎套件出现 58 条通过、1 条虚拟时钟超时，随后同条件一次复验 59 条全部通过。断言与任务均未修改，两次结果同时保留。这一基线时序波动是实验限制，正式模型试验不会据此获得重试或额外提示。

历史试验所用模型名、账户额度和授权只解释对应记录。新批次记录实际模型标识和用量。凭据在受控的调用端注入，不得存入仓库、候选工作区或报告。

真实端点检查输出在 `out/native-v3-evaluation/endpoint-20261011-r1/`：思考 high / 非思考 × SSE / 非流式四组全部通过，每组含两轮工具调用及结构化 JSON；20 次实际调用，用量 6,929 输入 / 645 输出 token，按当前公开单价计算 $0.001874268。账本没有未知费用。这是端点兼容性结果，不是编码解题结果或账户账单。

`scripts/native-coding-trial-live.mts` 通过生产 `CodingRuntime`、Native v2/v3 或 OpenCode HTTP 适配层执行；每次模型调用经过 `governAgentProvider` / `createGovernedOpencodeProxy` 和独立持久化账本。OpenCode 仅取得本地转发令牌。三个执行器均使用隔离项目，不连接用户日常团队数据库。

`scripts/native-coding-batch-live.mjs freeze <新目录>` 封存输入、代码提交、评测器摘要、阈值和操作规则；`run <已封存目录> <私有密钥文件>` 执行并独立评分。候选只取得无远程地址、无历史后续提交的基线及行为要求；独立验证恢复原测试和配置，再叠加参考断言。输入或代码变化必须建立新实验，不覆盖失败记录。付费脚本不在 CI 中自动运行。

批次开始前通过官方可用性接口检查提供方；记录可用状态，不记录账户金额或凭据。运行中观察到明确的 HTTP 401／402 时停止派发，已有任务按原规则结束并保留记录。Native 子任务额外权限与父任务一样拒绝；没有预先给定答案的子问题会结束该次历史任务，不编造回答，也不因父任务仍在等待而空转到截止时间。

以下是 2026 年 10 月冻结的同模型对照配置。Native v2 保留原 4,096 输出上限和固定流程，v3 使用 high 模式输出上限与 80 步累计限制，OpenCode 适配层保留 24 次工具调用上限。不能据此给原生 Agent 排名，也不能单独把所有差异归因于“是否多轮”。读工具统计包括调查、差异和命令输出读取；修复次数统计再次提交的冻结修订，不等于冻结前所有编辑/测试循环次数。

实验前记录并冻结：候选代码提交、31 项合格任务的输入、各执行器及模型版本、每题/总费用或 token 上限、环境、工具/网络范围、重试与人工介入规则、重复次数和验收阈值。同模型优先；不同模型分组报告，不把模型差异归于 Harness。保留任务不能参与提示或默认阈值调参。

候选仓库只得到基线和任务说明，不能得到参考 SHA、参考补丁或隐藏验收文件。真实调用必须经过 DevFlow 的预算和执行入口。独立验证副本由评价程序/操作者持有，覆盖参考验收及保护测试配置；不能让模型删改测试或配置后仅用退出码判成功。发生不确定请求时保留原收费事实，额外 attempt 同样计入预算。

每个 trial 保存 Coding Run、最终内容摘要、原始模型/工具日志引用、独立验收输出、费用账本及环境摘要。`independentPassed` 必须来自独立验收，不能复制模型的完成声明或宿主批准状态。

## 评分数据

`runs.json` 是观测记录数组，每行至少包含：

```json
{
  "taskId": "devflow-history-02",
  "engine": "native-v3",
  "trial": 1,
  "provider": "实际提供方",
  "model": "实际模型版本",
  "claimedCompleted": false,
  "independentPassed": false,
  "costUsd": null,
  "durationMs": 1000,
  "metrics": {
    "humanInterventions": 0,
    "inputTokens": null,
    "outputTokens": null,
    "peakContextTokens": null,
    "effectiveInvestigationSteps": 0,
    "repairAttempts": 0,
    "recoveryAttempts": 0,
    "recoverySuccesses": 0
  }
}
```

上面仅是格式示例，不是本次观测。未知费用和指标写 null；未执行不能填 0 或通过。实际记录另保留证据引用。三个执行器使用相同 trial 编号；不完整重复、重复记录和不同模型比较都必须可见。

```sh
node scripts/native-coding-evaluation.mjs score docs/evaluation/native-coding-v3-tasks.json runs.json docs/evaluation/native-coding-v3-qualification-20261011.json new-score.json
```

评分包含观察/缺失数量、独立通过率与区间、误报成功、父子合计费用、未知费用、用时、人工介入、上下文/调查/修复/恢复指标，以及同模型的 v2/v3 配对结果。全部候选都保留在报告；未执行/不合格项不伪造完成率。需要只对合格题计算比较时，先冻结一个明确的合格子集输入及其摘要，同时保留全量资格报告。

`releaseReady` 始终不由这份统计工具自动变成 true：它无法单独证明观测来源、预授权费用、真实端点兼容或跨平台行为。发布评审须核对原始工件与预先冻结的门槛。少量任务零误报不代表现实错误率为零。
