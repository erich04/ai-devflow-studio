# ADR 0031 · 可逆上下文、项目记忆与独立验收

2026-12-12 · 当前实现的设计记录，延续 [0029 多轮编码](0029-native-coding-harness-v3.md)和 [0030 项目记忆](0030-hindsight-project-memory.md)。[实测记录](../validation/2026-12-12-devflow/README.md)列出有效和无效的条件，[复跑指南](../guides/devflow-tested-delivery.md)给出命令和运行范围。

## 需要解决的问题

长任务可能丢失读过的证据。初始需求里的词不足以检索编码中途才出现的名称。开发者、模型和工具可能同时相信一段错误的说明。即使测试进程以 0 退出、模型宣告完成，候选代码也可能没有实现用户要求。

因此把判断分成四项。历史记录能否恢复，记忆和知识在当前范围内是否仍可用，执行环境是否符合本轮授权，指定修订能否通过独立观察。每项都有单独的失败结果，不能互相替代。

## 参考过的实现

复核时按下列固定提交阅读源码。表内是设计对照。DevFlow 继续使用自己的任务协议、历史存储、授权和审批。

| 上游 | 观察 | 本项目的选择 |
| --- | --- | --- |
| [OpenCode compaction](https://github.com/anomalyco/opencode/blob/c740f6dcb2805d6d627df1169c03ca792b181190/packages/core/src/session/compaction.ts#L348-L437) 与[处理流程](https://github.com/anomalyco/opencode/blob/c740f6dcb2805d6d627df1169c03ca792b181190/packages/core/src/session/compaction.ts#L707) | 保护最近消息、修剪旧输出，单独处理压缩请求 | 冷缓存保留最近四条结果，跨越边界的批次整组保护。压缩对象为本地已闭合的调用，未完成请求交给恢复逻辑。上游源码快照和实际运行的 OpenCode 1.18.15 分开记录。 |
| [Codex compact](https://github.com/openai/codex/blob/b84b6b35a4742cd95c85e23ef4e84c22ee52896f/codex-rs/core/src/compact.rs#L363-L424) | 压缩时重建模型能看到的历史，显式组织用户消息与摘要 | 单独保存投影和来源摘要。保留人的澄清与反馈，旧结果保持低信任，完整内容可以回读。 |
| [DeepSeek Harness 的工具结果修剪器](https://github.com/deepseek-ai/deepseek-harness/blob/2e39e70496aa02986ca6a820c5d497e816b69d7e/packages/compaction/compaction-tool-result-pruner/src/index.ts#L43-L125) | 对工具结果保留部分内容，同时维持事件结构 | 输出指针、首段摘录和按名称保留原文行分别做对照。保留失败摘要、调用 ID 和来源身份。 |
| [OpenHands StuckDetector](https://github.com/OpenHands/software-agent-sdk/blob/45cf668c5e2af38c6cc8c2eb6ae4f0d6f828e4c3/openhands-sdk/openhands/sdk/conversation/stuck_detector.py#L181) 与[交替模式](https://github.com/OpenHands/software-agent-sdk/blob/45cf668c5e2af38c6cc8c2eb6ae4f0d6f828e4c3/openhands-sdk/openhands/sdk/conversation/stuck_detector.py#L436) | 按成对的动作与观察判断是否停滞 | V3 在最后一条工具返回持久化时记录整批指纹。只读组检测 1 至 3 步循环，先提示，仍重复才暂停。写入、子任务控制和命令轮询保留原有边界。 |
| [LangGraph 持久化](https://docs.langchain.com/oss/python/langgraph/persistence) | 检查点和并行步骤的已完成写入有各自的恢复语义 | 使用现有 SQLite、操作 ID、租约代次和回执恢复。已完成的读取保留结果，未知写入需要核对。没有引入第二个运行时。 |
| [LangChain ensemble](https://github.com/langchain-ai/langchain/blob/46af7cb3242e6ebb551b02df119ffb56ad0109d7/libs/langchain/langchain_classic/retrievers/ensemble.py#L304-L346) | 对多个检索器的排名贡献求和 | 先保留每种意图的前排命中，再用倒数名次支持度处理同名次。与仅主查询、保留首位的 RRF 和轮转用同一批候选比较。 |
| [OpenClaw 混合检索](https://github.com/openclaw/openclaw/blob/6ca0b2c6358e792157a0b49c71e9ccf1f1937a03/extensions/memory-core/src/memory/hybrid.ts#L250-L278) 与 [MMR](https://github.com/openclaw/openclaw/blob/6ca0b2c6358e792157a0b49c71e9ccf1f1937a03/extensions/memory-core/src/memory/mmr.ts#L25-L78) | 把精确路径与非精确结果分开，后者可进行多样性重排 | 仓库源文件由 Git 校验，记忆由 Hindsight 检索。相似配置名和关键数值容易误合并，目前只去重一致内容。没有主张已验证 MMR 或普遍的时间衰减。 |
| [Hindsight Recall](https://docs.hindsight.ai/api-reference/recall-memories/) 和[固定的 1.0.0 镜像](../../deploy/hindsight/Dockerfile) | 实测镜像内 `hindsight_api/engine/memory_engine.py` 的观察优先逻辑会移除部分支撑事实 | 一般问题保留观察优先。原始事实、具体出处和部分字面量查询允许事实直接竞争。检索不触发模型式反思。对照结果见[记忆实验](../validation/2026-12-12-devflow/README.md)。 |

另比对了本地 Claude Code 研究快照的查询循环。快照能看到压缩与溢出恢复的调用时机，缺少完整的折叠服务实现。因此只将它作为顺序参考。实现和实验均不依赖该快照。

## Context Collapse 和 compact 的区别

初始代码已有后台准备、TTL 指针和压缩边界。缺口包括重启后未准备的片段、被淘汰的缓存、折叠后难以找回精确原文，以及无法从单次请求变小推断完成任务的总用量。

1. [折叠引擎](../../packages/shared/src/node/context-collapse.ts)保留每组调用与全部返回的完整快照。每次最多处理 16 组，单批运行到约 4 ms 就在下一组前让出执行权。单组执行时间不受硬实时保证。重置代次后旧作业不再发布结果。
2. 到手动压缩、窗口阈值、缓存冷却或明确的超窗拒绝时，检查配对、范围和 SHA-256。尚未准备的片段在当前已校验的历史内最多尝试重建 2 MiB。内容已经变化的缓存不能覆盖新结果。折叠后更长就保留原组。消息的保存与重建是不同动作。
3. [源码摘录](../../packages/shared/src/node/collapse-source-lines.ts)只查看文件读取结果。根据用户输入中的具体标识符，从最近的已校验片段中选取最多 4 处，单行上限 240 字节，总扫描预算 2 MiB。敏感页、超长行和不完整记录放弃摘录。同一名字在多行出现时只给定向查找参数，不选择某个值。
4. [原始结果定位](../../packages/shared/src/node/archived-tool-result.ts)限本会话、单个调用，先整体脱敏再按 UTF-16 游标查找。字面量模式最多三段共用一个字符预算。不同会话、重复 ID、隐藏推理、私有检查和原工具未返回的文件内容不属于这一读取面。如果工具本来已卸载到文件，历史只含当时可见的指针和摘录。
5. [TTL 与溢出恢复](../../apps/desktop/electron/ttl-microcompact.ts)保护批次和近期结果。模型明确拒绝超长请求时可以有限压缩重试。超时后无法判断写入是否发生时，需要先核对再继续。普通语义摘要、缩减工具内容、失效缓存和重试各有自己的计量。
6. 新记录对来源、投影条目与被移除的调用批次一起计算校验值。旧记录仅有结构校验，升级时只依据原始序号与真实的调用 ID 重建对应关系。旧版将摘录记作用户消息时，读取投影需按来源区分人的指示与合成内容。
7. 桌面后台预折叠默认关闭。手动操作和运行时开关见[复跑指南](../guides/devflow-tested-delivery.md)。折叠后的短请求可能引发多次回读。评估终点为精确交付、所有请求的输入和输出、缓存用量与时延。面板的 token 估算不能代替提供方用量。

[云端 Native Worker](../../apps/worker/src/runner/cloud-context.ts)在每次租约内独立维护请求窗口和 8 MiB 原文缓存。根据实际用量修正估算，缓存命中较高时推迟折叠，仍检查输入上限。云端回读受同一尝试与存档容量限制。恢复桌面历史所用的持久化机制不跨租约复用。

### 语义摘要与截断

[摘要选择器](../../apps/desktop/electron/native-coding-summary.ts)按完整批次建立可见消息到原始序号的映射，折叠过的内容不会因编写摘要再次全部展开。对真实请求序列化器做二分测量，保留能放入窗口的前缀，未被摘要消费的折叠结果继续生效。摘要只接收公开字段，隐藏推理不能作为用户消息重新出现。保留用户原话和澄清结果，模型写的交接内容只作为导航。V3 的 `read_history` 可用 `messageIndex` 查摘要标注的原记录。

[编码循环](../../apps/desktop/electron/native-coding-loop.ts)仅在服务端明确回复 `output_length` 时考虑切换策略。若已有安全回读工具，宿主可把旧结果换成指针，连同系统提示、工具和运行状态重新测量。只有下一次普通请求能落回阈值内才保存这次转换。同一段历史只执行一次，摘要请求的成本保留。代码回复截断时，宿主丢弃该批全部调用，在剩余步数内给一次拆小步骤的提示。没有权威停止原因时按原有错误类别处理，送达不明进入核对。

## 记忆和知识的有效期

[查询计划](../../apps/desktop/electron/project-memory-recall.ts)先脱敏，把输入截到完整 UTF-8 字符。每路最多 1,500 字节。主查询检索预算按入口限制在 1,024 至 8,192 tokens，最多三个不同子查询平分另一份。最终注入仍按入口的条数和字节预算执行。对同一身份但内容冲突的记录放弃整项。主查询失败时返回降级结果，不让次要意图单独接管当前问题。

当任务描述很长而明确问题只有一行时，可以用剩余名额单独检索问题。[本机重排](../../apps/desktop/electron/project-memory-rerank.ts)在剩余总时限内使用有限候选，保留已有的精确命中和修订保护。重排超时退回首轮，服务端重排和本机重排是两项独立设置。

只有一个未加引号的配置键时，优先用 Hindsight 归纳结果。明确索取来源、只传反引号包裹的键或比较多个可识别标识符时，允许原始事实参与。原始事实可能仅含旧值，归纳也可能同时含有两个值。工具只提供线索，不能据命中顺序认定哪个值有效。

每路先核对前排记录的修订依据。如果原事实与问题指向同一个配置名，修订需包含大小写相同的完整标识符。未知格式或来自未来的修订时间不能支持提前。对不超过 256 个 UTF-16 单元、仅含一个可识别代码标识符的短查询，在前 16 条内把首个完整匹配移到首位，其余保持顺序。历史和原因类问题跳过提前处理。之后保留各意图最佳名次。其他同名次候选按各路 `1 / (4 + rank)` 之和破同分，`rank` 从 1 开始。同一路重复出现的 ID 只有一票。局部修订判断有误判风险，时间较新本身不足以推翻旧值。涉及精确约束时应核对来源和当前代码。

[主动记忆工具](../../apps/desktop/electron/native-coding-memory.ts)允许 V3 根任务在识别文件或符号后再查询。绑定归属、项目、端点、bank、代次及配对，工具返回前持久化命中身份与内容摘要。中途编辑、遗忘、关闭、换代或换配对后，继续执行、接受回复和批准交付前都要核对。若回复已到达但上下文失效，只保留调用计量。检查以 DevFlow 记录的变更为准。运维方直接改写远端数据需配套失效处理。

[仓库条件](../../apps/desktop/electron/repository-knowledge-requirements.ts)由代码仓的受跟踪文件验证。可以检查脚本存在性、声明的包管理器与依赖版本，或限定路径的源码摘要。重用知识索引时也需重查。条件有冲突的材料从注入中排除，声明适用的门禁阶段不允许以缺失知识悄然放行。内容本身是否合理仍由用户、代码和业务检查决定。

[编码阶段的核对](../../apps/desktop/electron/native-coding-memory-check.ts)只发出负面提示。V3 主动以单个驼峰、下划线或点分名称查询时，先处理候选冲突和脱敏，再去掉全文没有该完整名称的结果。自然语言保留语义检索。不能依赖名称检索识别别名。

V3 简报对完整注入的初始记忆记录正文在提示中的 UTF-16 区间。读取文件时按这部分内容核对完整标识符。同名证据缺失且只有前后缀或大小写相近时提示对应行。对只有一条、一个键、两个明确整数毫秒值的替换记录，如果读到的简单赋值与两个数字都不同，还可提示核实原值。独立的单值文件须由用户点名、说明毫秒单位并且整份读完才会提示。长文本、带表达式的赋值、多来源冲突、单位换算和动态配置不在此规则的可靠范围内。

核对范围只覆盖普通 `read_file` 的可见行。每次最多检查 256 个标识符，展示至多 4 个行号。审阅页只展示当前目标下宿主完成的读取，按路径、类型和行号去重，保留最近六项与原记录入口。提示本身不授权编辑，不代替独立测试或人工审批。实验中出现过模型收到提示后仍提交错误候选，详见[配置变更对照](../validation/2026-12-12-devflow/README.md)。

## 将开发结果绑定到可复核的修订

- [用例生成](../../scripts/acceptance-cases.mts)依据需求起草带 ID 的输入与预期，宿主实测基线。人可以指定必须覆盖的输入，模型只负责提议输出，不能漏项或更换输入。用户检查变更、边界和保持不变的行为后，单独提交计划。开发中可以运行生成的 `node:test`。局部调试按标准 ID 给出不匹配的通道，永远不产生交付回执。最终检查从已批准基线取计划，独立执行旧版与候选，核对两路输出和退出码。共享用例可见，仍有写死答案的风险。
- Native v2、v3 与 OpenCode 可以复用受管工作区的验收计划。v3 还能使用见不到候选改动的独立作者。后者只能引用本轮授权的条目。宿主保存修订、命令和逐项结论。未通过、证据失效或基线无法复现时，不能沿用绿色结果。桌面用当前批准版本中唯一匹配的标准关联实际用例。独立检查还要核对来源和实际执行的 ID。交付和 PR 只关联有对应提交和测试身份的历史结果。手工验收保留其人工性质。
- [OpenCode 进程](../../apps/desktop/electron/opencode-process.ts)限定回环服务，按会话生成认证，拒绝跳转及跨服务转发。子任务通过该实例的 SDK 访问。OpenCode 服务仍是宿主进程，验证子进程的沙箱不能延伸为整个 OpenCode 的安全保证。
- [云端计划](../../apps/worker/src/runner/verified-delivery.ts)由运营方在私有目录发布，任务只引用摘要。Worker 校验组织和项目，向模型提供实现所需信息，宿主保留预期与检查程序。每次验证使用[独立的 Docker 环境](../../apps/worker/src/runner/docker-delivery.ts)，无模型凭证、无网络、只读候选。只对已知的候选失败最多自动返修两次，并受轮数、金额及租约限制。成功产物以新摘要原子发布，用户仍需审阅是否合入。
- 桌面示例使用小型 Node CLI。云端另支持 Python CLI 和受限的函数、WSGI 接口与无脚本表单。服务层有明确的输入、文件与期望契约。受影响的检查优先运行，只有全部检查通过才能发布候选。浏览器适配器按需启用，详见[交付演练](../guides/devflow-task-lifecycle.zh-CN.md)。
- PR 评审凭签收身份、时间和正文摘要核验上游决定。导航摘要不能作为决定正文。失败后的修订审批与重跑按记录身份核对。过期证据、工作请求链接和历史记忆都不能自行证明新修订已验收。

## 后端边界和剩余风险

[HTTP 网关](../../apps/api/src/http-gateway.ts)是服务内的入口。校验浏览器来源、配对频率和追踪 ID，分开计算普通请求、SSE 和结算续租，在请求处理函数和响应均结束后还回名额。客户端断开不代表事务已结束。[Node HTTP 时限](https://nodejs.org/docs/latest-v24.x/api/http.html#httpcreateserveroptions-requestlistener)保护接收阶段。它不限制所有路由的业务处理总时长。多副本共享[组织入队配额与活跃租约限制](../../apps/api/src/repositories/execution-queue-policy.ts)，其他入口和配对频率仍需要受信边缘进行统一保护。数据库连接、租约和组织权限由服务端分别核对。事务内串行使用同一连接，失败后无法确认复位时丢弃连接，参考 [node-postgres 连接池](https://node-postgres.com/apis/pool)和 [PostgreSQL 锁](https://www.postgresql.org/docs/16/explicit-locking.html)。

[Docker 运行参数](https://docs.docker.com/reference/cli/docker/container/run/)按调用入口指定。云端临时写入使用 [tmpfs](https://docs.docker.com/engine/storage/tmpfs/)，不能承诺宿主从不交换到磁盘。Worker 有 Docker 控制能力，应使用受信任的专用节点。Compose 演练没有证明强对抗多租户隔离或多副本高可用。默认本机执行只适用于可信项目。上线还应按组织配置外部配额、镜像更新、产物保留和删除策略、容量告警和备份恢复。
