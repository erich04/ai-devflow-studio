# 无界面开发与团队交接的验证

[操作说明](../../guides/devflow-headless-and-team.md)从空目录开始，涵盖安装、任务、回归模式、批准和导出。下面分开记录验证执行环境与验证模型编程能力的实验。CLI 产物需要 Node.js 24 和本机 Git，团队流程需要 API、Web 和 Postgres。

## CLI 能否独立跑通

先构建，复制到仓库外再运行。以下检查在 macOS 上使用临时 Git、独立状态目录和回环接口，响应由脚本控制。没有调用付费模型。

```sh
corepack pnpm build:cli
(cd apps/desktop/dist-cli && shasum -a 256 -c SHA256SUMS)
DEVFLOW_TEST_BUILT_CLI=1 corepack pnpm exec vitest run --maxWorkers=1 apps/desktop/cli
```

| 检查点 | 操作和判定 |
|---|---|
| [独立产物](../../../apps/desktop/cli/execution.test.ts) | 移出仓库，在新的目录直接执行，核对随包文件的 SHA-256。创建任务、查看权限、开始执行、重新启动，按版本和修订批准。检查原分支不变。 |
| [导出](../../../apps/desktop/cli/patch.test.ts) | 核对已批准的差异，检查版本不符、文件后来更改等情况。额外从下面的大仓库演练导出补丁并执行 `git apply --check`。 |
| [技能与角色](../../../apps/desktop/cli/library.test.ts) | 只导入明确选择的文本，拒绝未知引用和含混角色。编辑或移除后，旧任务仍使用启动时的快照。 |
| [Squad](../../../apps/desktop/cli/execution.test.ts) | 测试作者在子任务里提问，答复后继续并合入新测试。验证者只读，必须检查最终修订。子任务和合并由实际运行时执行，委派选择由脚本给出。 |
| [中断恢复](../../../apps/desktop/cli/interruption.test.ts) | 在回环服务收到完整请求后，给独立 CLI 子进程发送 SIGINT、SIGTERM 或 SIGKILL，覆盖验收和编码。并发写被拒绝。恢复、普通继续和过期重试都不重发。按新版本显式重试后继续，强制退出留下的预留仍在，原仓库保持干净。 |
| [预算](../../../apps/desktop/cli/budget.test.ts) | 使用仓库中的历史计价表模拟中断、确定未发出、缺少缓存明细和已知用量。账本重开后保留未确认费用，单列估价、预留和合计。验证同额度拒绝大额重试，仍允许预算内的较小请求。 |

修复前，SIGINT 和 SIGTERM 会把已记账的未确认请求写回普通暂停，导致继续和确认重试都被拒绝。现在关闭时保留核账状态。新进程也能从[原会话](../../../apps/desktop/electron/native-coding-independent-harness.test.ts)和[独立验收工作进程](../../../apps/desktop/electron/native-coding-parallel-acceptance.test.ts)的历史暂停记录重建状态。另在主任务等待提交时中断独立验收，恢复后先核账，显式重试后回到待评审，原文件保持不变。回环服务的费用为零，无法据此验证服务商最终扣费。

### 多语言回归

- Node、Python unittest、纯 Ruby 以及带项目内依赖的 Minitest 都走过单独的 CLI 流程。CLI 语言选择器负责找测试和准备命令。它不能证明模型擅长这些语言，也不会在机器上自动安装解释器。
- Python 和 Minitest 通过[测试框架适配](../../../apps/desktop/electron/harness/interpreter-observer.ts)检查用例身份和结果。把同一套新增测试分别放回原版和改动版，各跑两次。初始化、收尾、跳过和运行环境失败不能代替新增业务断言。原有对照必须保留。支持范围与限制见[选择测试](../../guides/devflow-headless-and-team.md#选测试和执行边界)。
- 纯 Ruby 脚本可以跑公开和独立检查，没有 Minitest 用例身份时不能声称通过框架级四轮复现。Minitest 专项需要可用的本地库，验证夹具将它放到临时项目内，关闭全局插件加载。此模式与断网容器中的固定命令验证是两条路径。

## 在 Studio 大小的仓库运行

[五次演练](headless-simulation.json)使用合成的导出任务，仓库含真实项目文件。模型回复固定，命令、依赖准备、仓库隔离、进程重启、写入与审批均走实际路径。这里用的是开发期间的临时仓库和构建，不能由这些提交号在远程仓库直接检出。

- 同一份 2,698 个输入文件，两个构建按 A、B、B、A 顺序各跑两次。A 为 62.598、56.180 秒，B 为 44.224、72.306 秒。单次波动大于均值差，无法据此认定整体加速。
- 另一轮在 2,739 个输入文件上打开回归复现。6 次脚本回复，改 2 个文件，耗时 166.223 秒。2 项原测试都保持通过，1 项新增测试在原版稳定失败，在候选稳定通过。独立验收通过，批准后导出的 2 文件补丁可以应用。这个样本只确认了流程。

## 双人交接

```sh
corepack pnpm test:run-collaboration
```

[脚本](../../../scripts/run-collaboration-smoke.mts)使用临时的 Postgres 16 容器、真实迁移、API 和单独构建的 Next 页面。两套 Chromium 浏览器上下文用测试签发的本机会话进入同一任务，没有依赖线上登录。运行前准备好 Docker、对应镜像和 Playwright Chromium。

第 41 版迁移完成后，在临时库查询 `pg_class`。当前模式下 56 张普通表同时开启 `relrowsecurity` 与 `relforcerowsecurity`，其中包括 `run_collaboration_entries`。测试另外用无绕过权限的角色核对其他组织不能读取这些记录。

两人先后验证接手、交接、留言与释放。第一人接手时，第二人无需刷新就能看见，未发送的草稿仍保留。刷新后跟进人保持一致。撤销成员权限后，原窗口不再展示协作记录。最后读取数据库，顺序为 `claim → handoff → note → release`。另用[接口测试](../../../apps/api/src/routes/run-collaboration.test.ts)检查抢占冲突、重复请求与提交后通知，并用[数据库用例](../../../apps/api/src/db/rls-live.test.ts)验证读写范围。

实时通知只提示重新读取。客户端仍需持有效身份，接手任务不会取得审批授权。CLI 本地会话与团队交接记录分别保存。这一轮没有测试跨地域服务、多人共同编辑同一份源码或外部身份提供商。
