# Native 整仓开发的对照起点

[冻结清单](baseline.json)固定主干 `67858020` 的提交和树、历史协议的五份输入，以及新候选任务池的 SHA-256。旧版与新版 Native 都选择 Agent 策略。所有候选必须来自实际执行器，宿主核验结果与模型自述分开。

## 两组独立的问题

- 旧组沿用[历史资格规程](../../evaluation/README.md)，35 题中的 31 题合格，三个执行器分别为 V2、V3 和 OpenCode。保留原始题序、公开测试和独立断言。若调整资源上限，单独报告，不能替代原配置的发布判断。
- 新组在 `0670d0e9` 之前及该提交的祖先中选择历史改动，排除合并提交、旧任务基线与修复提交，要求改动涉及 2 至 7 份生产源码，且基线已存在相关测试。优先使用历史组未覆盖的测试路径，按 `sha256("devflow-5-phase-" + referenceSha)` 排序并按验收文件去重，冻结 [24 项原始清单](pool.json)。整仓拷贝不含远端、参考修复、后续历史与私有验收。
- 先在旧树叠加独立测试，要求有真实断言失败，再在参考树确认所有断言通过。只取顺序最前的 10 个合格任务。不按模型结果替换，不用它们调提示词或规则。候选资格记录与题目在对照阶段公开。可从根目录用 `node scripts/native-coding-evaluation.mjs qualify docs/validation/2026-12-13-native-baseline/pool.json out/repository-qualification` 独立复核。
- 每题按循环顺序各跑一次旧 Native、新 Native 和 OpenCode。同一任务使用相同模型、仓库、题意、公开命令、权限和资源上限。单独记录跨文件改动、有效新增测试、从失败恢复、干预、可合入检查、实际费用和耗时。未提交、超时和未知费用不能抹去。未经过独立验证的改动不计为可合入。模型结果不直接写回真实仓库。

## 第一阶段的执行边界

[共享判断](../../../packages/shared/src/harness/turn.ts)接收用量、已完成的工具批次和宿主检查结果。两端共用剩余机会、重复结果预警、交付检查和两次修复的上限。桌面保留持久化审批、独立验收与重启恢复。Worker 按租约持有上下文，仍由容器和操作员的交付计划限制可见工具。固定验收任务原有的人工控制不改。

桌面调度与授权模块集中在 [electron/harness](../../../apps/desktop/electron/harness/)。[归档脚本](../../../scripts/archive/README.md)保留历史演练。新任务副本、macOS npm 只读代理和独立网络授权见[使用指南](../../guides/native-coding-harness-v3.md)。渲染进程禁止页面跳转、嵌入视图和新窗口，外部 HTTP(S) 链接先经主进程确认。

## 主干开放问题核对

以下按阶段开始时的 27 项逐条核对。“已覆盖”指能找到对应实现和有界验证，不保证模型在所有输入下都成功。表中列出本次之前的实现证据，不改写历史实验成绩。部分问题仍需独立复现或进一步开发。

| 问题 | 结论 | 依据或待办 |
| --- | --- | --- |
| [#135](https://github.com/erich04/ai-devflow-studio/issues/135) | 另查 | 钥匙串等待。复制应用触发的授权与正式安装要分别复现，缺现场恢复记录。 |
| [#202](https://github.com/erich04/ai-devflow-studio/issues/202) | 另查 | 窗口关闭。缺少同一运行的主进程与渲染器退出事件，不从结算状态推断原因。 |
| [#275](https://github.com/erich04/ai-devflow-studio/issues/275) | 保留 | 修订清单文案，按原议题指定的实现人处理。 |
| [#276](https://github.com/erich04/ai-devflow-studio/issues/276) | 保留 | 问题批注和跳转，沿用原议题的实现范围。 |
| [#277](https://github.com/erich04/ai-devflow-studio/issues/277) | 已覆盖 | 模型窗口与请求体分别计量，保留实际用量和预测偏差。见 [`004c347c`](https://github.com/erich04/ai-devflow-studio/commit/004c347c)、[`88ee045f`](https://github.com/erich04/ai-devflow-studio/commit/88ee045f) 与[校准记录](../2026-12-12-runtime-evidence/token-calibration.json)。 |
| [#278](https://github.com/erich04/ai-devflow-studio/issues/278) | 保留 | 左栏原文与右栏批注，按原议题指定的实现人处理。 |
| [#311](https://github.com/erich04/ai-devflow-studio/issues/311) | 部分 | 记忆已有独立模块。预算查询与工作流存储仍需各自完成拆分和回归。 |
| [#312](https://github.com/erich04/ai-devflow-studio/issues/312) | 讨论 | 生成式会话摘要明确暂缓。可逆的工具历史折叠没有替代这份方案评审。 |
| [#313](https://github.com/erich04/ai-devflow-studio/issues/313) | 已覆盖 | [`55805262`](https://github.com/erich04/ai-devflow-studio/commit/55805262) 区分检索超时、无事实和原文命中，详见[故障回放](../2026-12-13-memory-lifecycle/discussion.json)。 |
| [#314](https://github.com/erich04/ai-devflow-studio/issues/314) | 已覆盖 | 筛选计数反例已进入[渲染行为评测](../2026-12-12-lifecycle/README.md)。新旧树对照仍可能漏掉其他变体。 |
| [#315](https://github.com/erich04/ai-devflow-studio/issues/315) | 已覆盖 | [`5b125f3e`](https://github.com/erich04/ai-devflow-studio/commit/5b125f3e) 只找回同一轮、同一身份的答复，未确认时保留失败，见 workbench-opencode-executor.test.ts。 |
| [#316](https://github.com/erich04/ai-devflow-studio/issues/316) | 已覆盖 | [`457552d7`](https://github.com/erich04/ai-devflow-studio/commit/457552d7) 和[Electron 重启](../2026-12-13-memory-lifecycle/electron.json)检查显式配置与实际生效值。 |
| [#317](https://github.com/erich04/ai-devflow-studio/issues/317) | 已覆盖 | [`89e39662`](https://github.com/erich04/ai-devflow-studio/commit/89e39662) 已结算、待确认和冲突费用分别展示，见 conversation-cost.test.ts。 |
| [#318](https://github.com/erich04/ai-devflow-studio/issues/318) | 已覆盖 | [`769fed97`](https://github.com/erich04/ai-devflow-studio/commit/769fed97) 关联故障类别、中继和预算尝试，测试覆盖多次提取与清理。不能据此追认当时那次 500 的原因。 |
| [#319](https://github.com/erich04/ai-devflow-studio/issues/319) | 部分 | 原 5 秒时限下，Hindsight 重放测试单独执行三次超时两次。达到提交上限仍按一秒重查。按未知结果的 30 秒间隔继续核对后，80 个模拟时钟周期内查询从 65 降至 15，本地持久化从 130 降至 30。另一项百万次读取压力测试仍需单独观察。 |
| [#320](https://github.com/erich04/ai-devflow-studio/issues/320) | 已覆盖 | [`abc3d5c3`](https://github.com/erich04/ai-devflow-studio/commit/abc3d5c3) 将失败、获准修订和重跑按内容摘要关联，见 workflow.test.ts。 |
| [#321](https://github.com/erich04/ai-devflow-studio/issues/321) | 已覆盖 | [`65db50bb`](https://github.com/erich04/ai-devflow-studio/commit/65db50bb) 提供整合状态和显式恢复，[中继恢复记录](../2026-12-12-studio-cases/memory-recovery.json)包含前后计数。 |
| [#322](https://github.com/erich04/ai-devflow-studio/issues/322) | 已覆盖 | [`39d9d7a4`](https://github.com/erich04/ai-devflow-studio/commit/39d9d7a4) 加入交叉条件、引文与例外检查，见 clarification-scenarios.test.ts。例外由人确认。 |
| [#323](https://github.com/erich04/ai-devflow-studio/issues/323) | 已覆盖 | [`ce25d731`](https://github.com/erich04/ai-devflow-studio/commit/ce25d731) 区分本版原文和签核状态，见 workbench-conversation-service.test.ts 的提案、修订与签收链路。 |
| [#324](https://github.com/erich04/ai-devflow-studio/issues/324) | 已覆盖 | [`43500f18`](https://github.com/erich04/ai-devflow-studio/commit/43500f18) 区分 HTTP 成功和无效输出，保留提案正文、失败阶段及请求引用。 |
| [#325](https://github.com/erich04/ai-devflow-studio/issues/325) | 已覆盖 | [`c4f50811`](https://github.com/erich04/ai-devflow-studio/commit/c4f50811) 与 [`27a5c1f3`](https://github.com/erich04/ai-devflow-studio/commit/27a5c1f3) 提供签署前字节差额和返回设计路径，见 brief-recovery.test.ts。缩写后仍要重新核准。 |
| [#326](https://github.com/erich04/ai-devflow-studio/issues/326) | 已覆盖 | [`d18c673e`](https://github.com/erich04/ai-devflow-studio/commit/d18c673e) 区分 TLS 前中断、发送未知和输入过长，见 provider-recovery.test.ts。 |
| [#327](https://github.com/erich04/ai-devflow-studio/issues/327) | 部分 | [重建语法错误](../2026-12-12-lifecycle/README.md)有修复记录。仍需验证在连续修订中能否识别同一个未解诊断。 |
| [#328](https://github.com/erich04/ai-devflow-studio/issues/328) | 已覆盖 | [`02108848`](https://github.com/erich04/ai-devflow-studio/commit/02108848) 绑定签署版本并排除旧异议，[多轮结果](../2026-12-12-lifecycle/README.md)保留误判。 |
| [#331](https://github.com/erich04/ai-devflow-studio/issues/331) | 已覆盖 | [`3744d76f`](https://github.com/erich04/ai-devflow-studio/commit/3744d76f) 支持本人编辑、覆盖、清空常驻约定和发送前校验，见 project-memory-recall.test.ts。 |
| [#332](https://github.com/erich04/ai-devflow-studio/issues/332) | 已覆盖 | [`f8e8a5f1`](https://github.com/erich04/ai-devflow-studio/commit/f8e8a5f1)、[`55805262`](https://github.com/erich04/ai-devflow-studio/commit/55805262) 和[重排复测](../2026-12-13-memory-lifecycle/README.md)核对长问题延迟、超时和初排回退。留出编码题没有观察到命中提升。 |
| [#333](https://github.com/erich04/ai-devflow-studio/issues/333) | 部分 | 已有 Worker、事件流和受控委派。角色、技能、智能体、团队和并行协作仍需接入产品。 |


后续对 [#327 的移行场景](../2026-12-13-headless-collaboration/README.md#语法错误移了一行)增加了真实解析器和桌面复现。上表保留第一次复核时的判断。
