# 核对仓库评测结果

从仓库根目录执行，每次读取一组已提交的 JSON，文件不匹配时以非零状态退出。命令不发送模型请求，不需要凭证。

```sh
corepack pnpm --silent eval:repository-report flash
corepack pnpm --silent eval:repository-report local
corepack pnpm --silent eval:repository-report paid
```

- [flash](../../docs/validation/2026-12-15-flash-report/README.md) 核对 DeepSeek Flash 的三方首轮、分句复测、异步失败题和后续诊断。只汇总用量，保留各组交付分数。
- [local](../../docs/validation/2026-12-13-repository-evaluation/method.md) 是默认值，复算 Qwen 4B 本机诊断。省略参数时行为不变。
- [paid](../../docs/validation/2026-12-13-repository-evaluation/README.md) 只读早期付费组的三次观察，未完成部分按缺失报告。

## 用本机模型重做仓库评测

以下流程在本机重做实验，会运行历史仓库中的程序。只用于已审查的仓库和开发环境。不要在存有他人数据的共享目录执行，勿将模型凭证、数据库连接、本机 SSH 配置或用户 npm 配置放进缓存。运行目录仅操作者可访问。依赖包、历史源码、模型和 OpenCode 都需要提前准备好。重算已有结果不需要这些资源。

## 建立独立实验

使用 macOS、Apple Silicon、APFS、Node 24.18.0、Corepack 的 pnpm 9.15.0、完整 Git 历史、`/opt/homebrew/bin/opencode` 1.18.15、`/opt/homebrew/bin/llama-server`。模型为 [Qwen3.5-4B-Q4_K_M.gguf](https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/tree/e87f176479d0855a907a41277aca2f8ee7a09523)，[启动器](local-server.mjs)每次校验文件 SHA-256。不要从项目自带脚本读取外部模型密钥。命令从当前仓库根目录执行。

```sh
set -eu
umask 077
root="$(mktemp -d /private/tmp/devflow-replication.XXXXXX)"
operator=scripts/repository-evaluation/reproduce.mjs
node --import tsx "$operator" prepare "$root"
mkdir "$root/old" "$root/current"
git archive 678580203cabcf7cafc90fe80de80ded165914a6 | tar -xf - -C "$root/old"
git archive f396abba242fd044d3a511bbeff7bb6d5af476db | tar -xf - -C "$root/current"
```

`prepare` 只重建父清单和缓存路由。新建的 `$root/parent/study.json` 必须与[父协议](../../docs/validation/2026-12-13-repository-evaluation/paid/plan.json)的 `frozenDigest` 一致。该清单保留三次外部模型观察对应的条件，但本入口只会启动本机模型。

提前在受信任环境为两个源目录安装锁定依赖，使用 `corepack pnpm install --frozen-lockfile --ignore-scripts`。将已核实的模型文件按原文件名放入 `$root`。预热步骤独立于试验，模型运行时无在线安装。

| 路径 | 需要的只读输入 |
| --- | --- |
| `$root/study/seed/corepack` | 仅放置 pnpm 9.15.0 的 Corepack 缓存，含 `v1/pnpm/9.15.0/bin/pnpm.cjs` |
| `$root/study/seed/store` | pnpm 9 的离线 store，覆盖 [41 个基线的 9 份锁文件](../../docs/validation/2026-12-13-repository-evaluation/preflight.json)。可在预热目录依次用 `git archive` 导出各个 `baseSha`，为每份不同的锁文件执行 `corepack pnpm install --frozen-lockfile --ignore-scripts --store-dir "$root/study/seed/store"` |
| `$root/study/seed/bin/rg` | 可执行的 ripgrep，摘要须匹配父协议中的 `rgDigest` |
| `$root/study/seed-<lockDigest>` | 对 `$root/study/seed-map.json` 中六个键，各建同一结构的目录，具备对应锁文件所需依赖。完整缓存也能用 `cp -cR` 分别复制。脚本拒绝用符号链接代替受信目录 |

每个位置独立保留仓库和证据。提前留足磁盘，分段运行。低于 16 GiB 时操作者会停止开始新任务。保留 `root` 的值，所有临时文件均在该目录下。日志和模型对话可能包含源码，不应公开。

## 公开控制、冻结和运行

```sh
node --import tsx "$operator" baseline "$root" 1
node --import tsx "$operator" baseline "$root" 41
node --import tsx "$operator" freeze "$root"
```

基线的数字是累计题数。控制检查覆盖基线 SHA、测试命令、锁文件、全部断言数量和进程退出状态。每个控制保留单独的安装日志、Vitest 报告和判定。发现不匹配先检查失败原因，保留失败证据并使用新目录重建。只有 41 项均通过才能冻结。记录 `freeze` 输出的本次摘要。

```sh
# 使用刚才输出的 64 位摘要
digest="$(shasum -a 256 "$root/study/study.json" | cut -d ' ' -f 1)"
node --import tsx "$operator" run "$root" "$digest" 1
node --import tsx "$operator" grade "$root" "$digest"
# 检查首项原始记录和剩余资源，确认后才扩大累计次数
node --import tsx "$operator" run "$root" "$digest" 123
node --import tsx "$operator" grade "$root" "$digest"
node --import tsx "$operator" export "$root" "$digest"
```

只有 `run` 发起推理，必须给出 1 至 123 的累计上限。每个位置的 `started.json` 与 `receipt.json` 记录开始和封存。已封存且摘要吻合的运行跳过。只有开始记录、缺失交付或摘要不符时先检查，不能覆盖重跑替换成绩。

`grade` 只检查连续封存的位置，在独立目录恢复评测输入。只有实际受管工作区的交付参与主分数。私有草稿和参考反例单列。`export` 将可复核的精简数据写入 `$root/publication`，拒绝覆盖。不要将整个实验目录或生成的历史补丁放进主仓库。

## 如何解读复跑

发布的资格记录删除了原始机器字段，执行器文件也经过统一排版。生成的客户端会引用这次的本机路径。复跑得到新的客户端、操作者、输入和清单摘要。比较时同时保留新旧摘要、模型设置、版本、时间及资源上限。即使用相同种子，模型采样、后台负载和并发事件顺序也会使单次结果有差异。

原有付费试验的封存和计量逻辑保留在 `freeze.mjs`、`dispatch.mjs`、`billing.mjs` 中。上述入口均不启动付费轮次。


## 单独核对交互与故障

沿用前面生成的 `$root` 与本机实验的 `$digest`。这个入口仅在本机工作，不读取付费凭据。它拒绝复用收费轮次，要求一份新目录和相同的受测归档、二进制、权重、依赖缓存与本地传输设置。

```sh
faults=scripts/repository-evaluation/faults.mjs
protocol=$(node --import tsx "$faults" freeze "$root" "$digest")
node --import tsx "$faults" run "$root" "$digest" "$protocol"
```

`freeze` 只生成并封存操作者。第二条命令会按顺序启动 15 次本机推理实验。在独立目录里复用[原有场景](../../docs/evaluation/native-coding-v3-interactive-protocol.md)的提示、故障事件与断言，替换为回环模型和按次数限制的本机账本。3 次深层调查每次最多 192 次请求、80 步、420 秒活动时间。其余 12 次每种最多 48 次请求、8 分钟，父子任务和中断续跑共享该场景额度。每个场景的技术授权由脚本执行，合成的预设操作不能代表人工可用性测试。

为了避免误报，深层调查要求三处生产代码实际变更、原测试未改、宿主确认交付且独立断言通过。人工无改动任务在批准前检查修订为空，批准后逐字核对原始文件。未确认请求场景还必须保留那条未确认的记录。输出 `$root/faults/faults.json` 只包含结论、允许的失败类别、次数、耗时和摘要。整组所有子项均通过才算该组通过。这 8 组不计入 123 次仓库对照。


## 判分版本与数据保留

新建计划的 `closure` 为 1。执行、继续、评分与导出需要同一套脚本。每个位置关单时记录额外的文件和操作摘要。保留 `worker/baseline`、`worker/run`、计费记录和初次判分目录直到完成核验。导出时会重新比较文件内容和测试报告。切换分支、修改评分器或清理工作目录后，不能在同一计划下混合补跑。公开资料中的旧观察均按[方法说明](../../docs/validation/2026-12-13-repository-evaluation/method.md)标明事后核对时间点。
