# 在 DevFlow 复现上下文折叠、记忆召回和交付验收

本页介绍桌面上下文、Node CLI 和云端 Python CLI 验收。服务分层测试、受理工作请求、经验隔离和事故回归见[任务演练](devflow-task-lifecycle.zh-CN.md)。

先在仓库根目录使用 Node.js 24、Corepack 和锁定的 pnpm 9.15.0。以下命令适用于 macOS 或 Linux。演练项目用临时目录，[实测报告](../validation/2026-12-12-devflow/README.md)列出了成功、失败与计量不完整的情况，[ADR 0031](../adr/0031-reversible-context-and-tested-delivery.md)说明取舍。

```sh
node --version
corepack pnpm install --frozen-lockfile
corepack pnpm report:delivery
corepack pnpm test:context-collapse --record
corepack pnpm test:context-collapse --record --cold --thinking --reverse
corepack pnpm test:context-collapse --record --ambiguous
corepack pnpm test:context-collapse --locate
corepack pnpm test:context-scheduling
```

前四条测试使用本地模拟模型，能验证历史恢复、回读次数、请求大小和最终文件内容。`--locate` 在约 15,000 字符的存档里查一个有多处命中的标识符。最后一条不调用模型，测量历史准备时的事件循环间隔。真实模型使用量只在显式指定 `--deepseek` 后记录。不要把密钥写入仓库、命令参数、截图或项目配置示例。

## 在桌面端折叠并找回长输出

1. 用 `corepack pnpm dev:electron` 打开一个有读取权限的测试仓库。渲染预览没有宿主授权和本机历史。打开工作台「答疑」，使用支持原生工具调用的直连模型，让它读取几份较长的文件。可先问「查看配置文件，找出 retryBackoffMs 的声明位置」。
2. 打开「上下文诊断」，勾选「Context Collapse 后台预折叠」。开关默认关闭，作用于本次桌面进程。如希望启动时直接启用，可在启动进程前设置 `DEVFLOW_CONTEXT_COLLAPSE_ENABLED=1`。这会影响该进程中其他原生会话。关闭只影响之后的压缩。
3. 等工具全部返回，使用「手动 /compact」。对比估算 token、折叠段数、按需重建数、匹配源码行数和改用索引的结果数。没有可缩短的历史时不计为节省。面板只展示汇总，原始工具正文留在本地。
4. 继续追问文件中部没有展示的细节，要求从此前读到的结果中核对。答疑工具使用 `conversation_read`，Native Coding 使用 `read_history`。传入原 `toolCallId`，从 `offset: 0` 开始，下一页使用响应中的 `nextOffset`。如果知道要找的字面量，可请求 `read_history({"toolCallId":"read_3","needle":"retryBackoffMs"})`，用实际的调用 ID 替换示例值。搜索区分大小写，只查这条已脱敏的结果。`content` 和 `moreMatches` 默认合用 480 个字符，最多显示三处。`nextMatchOffset` 用于下一批命中，`nextOffset` 用于从第一段末尾继续读，后者要省略 `needle`。这里使用 UTF-16 索引。`read_command` 使用脱敏输出的 UTF-8 字节偏移，两者不要互换。
5. `node scripts/workbench-conversation-electron-smoke.mjs` 覆盖实际 Electron 面板操作及回读。`test:context-collapse` 在独立 SQLite 会话内校验关闭重开前后的原始记录。`--record` 使用带路径、摘要和起始行的工具返回，`--visible` 把目标放在开头，`--ambiguous` 放入重复名字，`--cold` 保留最新四条工具结果，`--reverse` 反转顺序。模型开启推理并主动回读时，首包变小仍可能增加总用量。

### 验证 V3 如何从摘要继续编码

```sh
corepack pnpm test:summary-window
corepack pnpm test:context-collapse --summary --omit-value --thinking
corepack pnpm test:context-collapse --summary --summary-only --truncate
```

第一条在本机用 160 批工具调用检查窗口选择次数、配对和推理字段泄漏。第二条对比完整历史、语义摘要、手动折叠。模拟模型有意在摘要中漏掉答案，保留原始消息序号。检查 `summary` 行中的 `indexedReads: 1`、`reopened: 1` 和 `correct: true`。在 V3 中可用 `read_history({"messageIndex":8,"needle":"ACTIVE_QUEUE="})` 查该条记录，不能同时传 `toolCallId`。序号从 0 开始，原始存档保留当时可见的内容，已卸载的工具大文件需要另外按其指针读取。

第三条让模拟模型在半截工具调用处停止。预期 `lengthStops: 1`、`fallbacks: 1`、`summaries: 0`、`pointers: 8` 并成功写对文件。诊断面板中相应记录显示「摘要截断，改用历史索引」。缺少安全的回读工具或压缩后仍不适合下一次普通请求时会暂停。`--truncate` 与 `--omit-value` 仅用于离线模拟，不能与付费开关合用。

## 从需求生成能失败的用例

这条路径面向可独立运行的 Node 命令行程序。准备本机 Docker 并预拉下方的 Node 镜像。浏览器和 Worker 例子还需要第二个 Python 镜像。镜像都以摘要固定，运行验证时使用本地镜像。

```sh
docker pull node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
docker pull python@sha256:758d04216452bb905dc25d2c34792b88c111eb4306b754a4cabb655293fca8a5
```

复制下面的代码到一个新的 shell。它只在新建的临时项目中提交，保留演练文件便于核对。示例从[带人工输入的需求](../examples/acceptance/brief-offline.json)开始，测量旧代码，比较草案和审核样例，将三条用例冻结进 Git。第一次 `node --test` 应看到 1 条失败、2 条通过。改动后应看到 3 条通过，最后独立容器输出 `status` 为 `passed`。

```sh
set -eu
export DEVFLOW_ACCEPTANCE_IMAGE=node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
sample=docs/examples/acceptance
exercise=$(mktemp -d)
repo="$exercise/app"
git init -q "$repo"
git -C "$repo" config user.name 'DevFlow Lab'
git -C "$repo" config user.email 'lab@example.invalid'
cp "$sample/color.cjs" "$repo/"
git -C "$repo" add color.cjs
git -C "$repo" commit -qm baseline
base=$(git -C "$repo" rev-parse HEAD)

corepack pnpm delivery:tests draft "$sample/brief-offline.json" \
  "$exercise/color.draft.json" "$repo" "$base"
diff -u "$sample/.devflow/acceptance.json" "$exercise/color.draft.json"
mkdir "$repo/.devflow"
cp "$exercise/color.draft.json" "$repo/.devflow/acceptance.json"
git -C "$repo" add .devflow/acceptance.json
git -C "$repo" commit -qm 'Review acceptance'
reviewed=$(git -C "$repo" rev-parse HEAD)

corepack pnpm delivery:tests generate "$repo/.devflow/acceptance.json" "$repo/color.test.cjs"
if (cd "$repo" && node --test color.test.cjs)
then
  echo "Unexpected pass on the old CLI"
  exit 1
fi
node -e "const fs = require('node:fs')
const p = process.argv[1]
fs.writeFileSync(p, fs.readFileSync(p,'utf8').replace(\"desktop = 'Blue'\", \"desktop = 'Green'\"))" "$repo/color.cjs"
(cd "$repo" && node --test color.test.cjs)
corepack pnpm delivery:tests verify "$repo" "$reviewed"
printf 'Demo files in %s\n' "$exercise"
```

### 桌面端起草与复核

任何项目都可以在「材料与版本 → 验收标准与用例」里，逐条点「起草用例」，写下步骤、输入和预期结果。可以引用到答疑，也可以「下载用例清单」交给其他人复核。草稿只留在当前页面，离开前请下载。清单本身没有执行结果。

对于 Node 命令行项目，还可以从旧代码生成一份可执行计划的草稿。

1. 在任务的「材料与版本 → 验收标准与用例」确认已批准的需求修订。展开「起草 Node 命令行用例」。填写入口、依赖文件及输入输出约定。选择要转成变更或回归用例的标准。标为人工的条目仍留在审阅列表。
2. 填写 JSON 字符串数组作为参数，按需添加多个例子。展开退出码设置独立的错误输出和换行。例如程序只写 stderr 时，清空 stdout 并取消它的末尾换行。若选择「留给模型起草」，可以每行指定一组参数。不要在输入中填写隐私或凭证。
3. 点击「生成测试简报」。示例齐全且桌面端已有指定镜像时，点击「核对基线并起草」，确认提交、文件、参数、预期和镜像后，再点「运行基线并生成草稿」。每个示例在独立断网容器里运行，只读指定提交中的文件。核对旧版实际输出和新版预期后「下载用例草稿」。它不会调用模型、改动项目或自动标记通过。
4. 若有「留给模型起草」的条目，先补齐示例即可继续离线操作。也可「下载简报」，按「导出格式与命令行用法」另行处理。付费模型需要单独授权。修改输入后请重新生成简报。
5. 人工复核后，将计划作为 `.devflow/acceptance.json` 单独提交，再以该提交作为后续开发基线。
6. 编码后，列表按去除首尾空白、文字完全相同且唯一的标准关联真实用例。V3 独立检查还需引用同一次批准的修订及实际执行的条目 ID。有歧义或没有来源时请人工核对。工作区变化后应重测。交付与拉取请求页面核对发布时的提交和证据，可以查看旧版结果。

### 应用到自己的仓库

- 先从[空白用例的需求示例](../examples/acceptance/brief.json)确定合同。`change` 至少要有一个真实行为变化，`regression` 保护原来正确的行为。每项可手填 `examples`，包含参数数组 `argv` 和预期结果 `after`。1–12 条标准，最多 24 组不同的输入，禁止 shell 片段作为计划执行步骤。参数按字面量传递。
- `delivery:tests draft <brief.json> <新文件.draft.json> <项目路径> <完整基线提交> [--deepseek]` 只替缺少示例的条目请求提案。只发送合同与这些条目的 ID、需求、类型，以及明确为模型指定的 `requiredArgv`。旧程序、旧版输出和手填的完整示例留在本地。输出状态 `needs_review` 表示等待人核对。
- `before`、`after` 为字符串时表示退出 0、stderr 为空、stdout 严格等于这个字符串，含换行和空格。原来忽略的 stderr 现在会导致失败。也可以填 `{"exitCode":2,"stdout":"","stderr":"Unknown platform\n"}`。两路输出各限 8,192 字节的完整 UTF-8。退出码只允许 0 到 124。超时、信号、容器故障与保留退出码不能作为预期的业务失败。
- 可以在[这一版简报](../examples/acceptance/brief-required.json)看到 `requiredArgv`。填入它时不能同时填 `examples`，模型必须按指定的全部输入给出结果，少一条、多一条、重复或替换都会报错。顺序由简报固定。留空则由模型自行选例。模型能误解预期，输入齐全也要复核输出。
- 检查每个 `argv`、`before`、`after` 及实际需求，增加边界和回归样例。把确认的计划作为 `.devflow/acceptance.json` 单独提交，使用该提交作为开发基线。验收只读取计划声明的 1–32 个文件，每个至多 128 KiB，包括入口脚本和依赖它的本地 JS/JSON 文件。入口支持 `.js`、`.cjs`、`.mjs`。不支持安装依赖、联网和交互式输入。
- `delivery:tests generate` 输出可在本地编辑和执行的 `node:test` 文件，直接运行项目程序，只适用于自己信任的代码。`delivery:tests verify` 对照 Git 中的计划，在新容器中分别执行基线和候选，核对退出码、stdout 和 stderr 的精确字节摘要。计划漂移、基线不符、文件在验证期间改变、容器不可用都会阻止通过。看 `cases` 定位哪条规则不符。
- 这份计划对仓库参与者可见。覆盖率取决于用例，不能排除针对样例写死的实现。重要变更可以加上独立作者、仅宿主可见的用例、项目原有集成测试、人工复核。

### 只改对一部分时怎么排查

这个例子在[第二个小项目](../examples/acceptance/errors/color.cjs)中复现。看[五条冻结用例](../examples/acceptance/errors/.devflow/acceptance.json)，没有参数 `[]` 和传了一个空串 `[""]` 是两种行为。先按前文准备固定的 Node 镜像，进入 DevFlow 仓库根目录。在新的临时仓库中仅修复颜色，观察退出码和两个输出通道。

```sh
set -eu
export DEVFLOW_ACCEPTANCE_IMAGE=node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
sample=docs/examples/acceptance
exercise=$(mktemp -d)
repo="$exercise/app"
git init -q "$repo"
cp "$sample/errors/color.cjs" "$repo/"
cp -R "$sample/errors/.devflow" "$repo/"
git -C "$repo" add color.cjs .devflow/acceptance.json
git -C "$repo" -c user.name='DevFlow Lab' -c user.email=lab@example.invalid commit -qm reviewed
reviewed=$(git -C "$repo" rev-parse HEAD)
corepack pnpm delivery:tests draft "$sample/brief-errors.json" "$exercise/error.draft.json" "$repo" "$reviewed"
diff -u "$repo/.devflow/acceptance.json" "$exercise/error.draft.json"
node -e "const fs = require('node:fs'), p = process.argv[1]
fs.writeFileSync(p, fs.readFileSync(p,'utf8').replace(\"desktop = 'Blue'\", \"desktop = 'Green'\"))" "$repo/color.cjs"
corepack pnpm delivery:tests focus "$repo" "$reviewed" AC1
if corepack pnpm delivery:tests focus "$repo" "$reviewed" AC3; then exit 1; fi
if corepack pnpm delivery:tests verify "$repo" "$reviewed"; then exit 1; fi
node -e "const fs = require('node:fs'), p = process.argv[1]
fs.writeFileSync(p, fs.readFileSync(p,'utf8').replace(\"console.log('Unknown\", \"console.error('Unknown\").replace('exitCode = 1','exitCode = 2'))" "$repo/color.cjs"
corepack pnpm delivery:tests verify "$repo" "$reviewed"
printf 'Demo files in %s\n' "$exercise"
```

`focus` 接受一到十二个互不重复的标准 ID，保留每个标准下的全部例子。只跑 AC1 可以匹配。AC3 下两组输入的 `candidate` 都应列出 `exitCode`、`stdout`、`stderr`。空数组表示一致，`null` 表示没有完整的观测结果，`omitted` 列出主动跳过的用例。局部诊断始终标记 `eligibleForDelivery: false`，即使选择全部标准也不能作为交付凭据。修复前完整验证应通过 3/5，修复后为 5/5。

若要对照真实模型，先读下方的付费说明。使用上例的 `repo` 和 `reviewed`，把 `draft` 的输入改为 `"$sample/brief-required.json"`，输出改为新的文件名并在命令末尾加 `--deepseek`。生成后用 `diff` 复核与已审样例的差异。

## 让桌面编码、项目命令和验收使用同一份计划

Electron 进程从用户数据目录 `app.getPath('userData')` 下读取 `native-coding-profile.json`。先退出应用，保留原文件中其余配置，在宿主上设置下列字段。不要在项目中提交这个宿主配置。测试命令仍然在「设置 → 本地项目」中保存。空配置沿用本机执行，只适合可信项目。用例验证需要 `container` 和 `network: "none"`，镜像缺失或离线验证失败时会停止。

```json
{
  "version": 1,
  "testExecution": "container",
  "container": {
    "kind": "container",
    "network": "none",
    "image": "node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8"
  }
}
```

先打开「设置 → 本地项目 → 测试环境预览」，查看执行方式、容器镜像可用性、当前提交是否有验收计划以及工作区版本有无变化。修改后点「刷新测试环境」。预览只读，不会执行命令或下载镜像。

1. 使用上例的 `repo` 时，先检查工作区改动。要体验模型自己修复，可另建一份以 `reviewed` 提交为起点的干净测试仓库。保存一条项目命令，例如 `node --check color.cjs`。它只检查语法，验收用例才能识别改错颜色。用已审核提交创建托管编码工作区。
2. 宿主从编码基线读取计划。使用 DevFlow Native 时，在授权时选离线容器和自动测试。Fast 和 Agent 共用独立验收，失败时检查对应修订、返修记录及重新批准的版本。已有项目可在[执行模式](native-coding-harness-v3.md)中核对旧配置的映射。
3. 在任务的测试步骤运行检查。展开执行记录，核对执行方式、基线、计划与候选摘要、每条变化和回归结果。旧证据可能不再适用于当前代码。没有托管工作区基线时，普通项目命令不能证明完成了上述独立用例。
4. 保存的隔离命令在快照中执行，不共享宿主 `node_modules`、Git 元数据与凭证。需要依赖的项目必须另行准备离线运行条件。`os_sandbox` 取决于平台支持，只覆盖普通命令。OpenCode 受管服务本身仍在宿主运行，使用本机回环地址、按会话生成的认证和受限工具。离线验证只隔离执行检查的进程。

以下命令在安装 OpenCode 的开发机上可无付费调用运行。CI 固定 OpenCode 1.18.15 和安装包校验值，见 [Verify](../../.github/workflows/verify.yml)。每个对照中，三条路线用相同的代码任务和独立验收程序。`--errors` 选择带错误路径的第二个任务。最后两条使用冻结的记忆候选，测试已召回的内容能否改变代码结果。

```sh
export DEVFLOW_ACCEPTANCE_IMAGE=node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
corepack pnpm test:harness-delivery
corepack pnpm test:harness-trial --fixture
corepack pnpm test:harness-trial --fixture --errors
corepack pnpm test:harness-trial --fixture fast
corepack pnpm test:harness-trial --fixture --errors auto
corepack pnpm test:harness-trial --fixture --linked auto
corepack pnpm test:harness-trial --fixture --linked agent
corepack pnpm test:harness-trial --fixture --repair auto
corepack pnpm test:recall-coding
corepack pnpm test:recall-coding --top-one --reverse
```

单选 `fast`、`agent`、`auto` 使用当前桌面端的工具集合。无额外选项时修改一个常量，`--errors` 同时修改默认值和错误处理，`--linked` 要求改动两个文件并核对两份摘要，适用于 Auto 和 Agent。真实模型对照只批准与预期文件逐字节一致的修订。模型请求总数包含独立验收，分别查看 `implementationCalls`、`acceptanceCalls` 和 `policy`。

`--fixture --repair auto` 仅用于离线演练。脚本按预设摘要依次批准两份故意保留格式错误的修订和一份正确修订。前两份通过公开 CLI 检查，但独立断言失败。脚本逐次检查交付文件已还原、候选文件仍保留、原验收摘要未变，并确认第二次失败后已转入 Agent。日志中的 `approvals` 可以区分每份修订的公开验收和独立检查。见[实测与开发记录](../validation/2026-12-12-native-runtime/README.md)。

`test:harness-delivery` 包含 OpenCode 子任务、提问与权限，以及 Native 验证未通过时撤回及修复后重新审批。`test:harness-trial --fixture` 在模型接口提供固定回复，使用真实运行时、OpenCode 程序和宿主离线验收。需要单独排查时，在命令末尾加 `v2`、`v3` 或 `opencode`。不指定时还会强制核对三条路线的计划、基线、候选三项摘要一致。结果中的 `trace` 只展示步骤名称，`calls` 统计模型请求，`toolRequests` 统计 v3 的工具请求或 OpenCode 会话里的工具记录。v2 返回结构化决策，单独统计请求读取与建议修改的文件数。模拟用量只为跑通计量流程，不列入 token 消耗。

## 部署和检查云端验收

Windows 上的 `local_readonly` Worker 支持无参数的 `ls` 和 `pwd`，模型只能调用 `list_files`。本机缺少安全读取工作区文件所需的文件描述符遍历机制，需要读取文件时请使用配置好的 Docker 沙箱。通过 Node.js 父进程管理 Worker 时，可在启动后调用 `child.disconnect()`，让 Worker 清理资源后退出。Windows 上的 [`child.kill()` 会强制终止进程](https://nodejs.org/docs/latest-v24.x/api/process.html#signal-events)。

在有本机 Docker 引擎和 Compose v2 的测试机上运行。`--compose` 使用专门的容器、数据库、临时凭证和 TLS 证书。`--browser` 再加生产 Web 与 Chromium。两者使用确定性模型，不读取真实模型密钥。初次运行要拉取镜像、安装依赖和构建服务。

```sh
export DEVFLOW_SANDBOX_IMAGE=python@sha256:758d04216452bb905dc25d2c34792b88c111eb4306b754a4cabb655293fca8a5
corepack pnpm test:delivery-docker
corepack pnpm exec playwright install chromium
corepack pnpm test:delivery-docker --compose --browser
```

云端示例使用独立的 Python CLI 计划。运营方审核种子文件及每组输入、退出码与两路输出。样例要求去掉首尾空白，保留干净的标签，遇到全空白时向 stderr 输出 `Empty label` 和换行，退出 2。下列命令仅向新的私有目录写入示例，打印组织、项目、用例类型和 `deliveryDigest`。

```sh
set -eu
umask 077
catalog=$(mktemp -d)
corepack pnpm delivery:catalog publish "$catalog" docs/examples/acceptance/cloud-labels.json
printf 'Catalog in %s\n' "$catalog"
```

接入自己的非生产环境时，先阅读 [cloud Compose](../../docker-compose.cloud.yml) 并配置组织、项目、数据库密码、Worker 令牌、会话、模型和证书。用实际组织与项目重新审核和发布[示例](../examples/acceptance/cloud-labels.json)。配置 `DEVFLOW_DELIVERY_ROOT` 为仅运营方和 Worker 可用的私有绝对目录。`DEVFLOW_SANDBOX_IMAGE` 应指向预拉取的、包含 Python 的固定摘要镜像。叠加 [delivery Compose](../../docker-compose.delivery.yml)。先用 `docker compose -f docker-compose.cloud.yml -f docker-compose.delivery.yml config -q` 检查配置，避免把展开的凭证打印到日志。

- 在团队设置的云端执行队列里选择 `native` 执行器、Docker 和正确的项目。填写描述与验收计划摘要。只把需求写进描述，保留用例、种子文件和凭证在 Worker 管理的目录。重复派发同一请求可复用任务。查看执行状态和独立验收结果。
- Worker 在组织和项目范围内查找计划，重跑旧版本，再用宿主保留的输入输出检查模型给出的文件。只有已知的候选失败才进入有限返修。预算、租约、容器或基线异常都不能当作成功。写入只在本次尝试的 64 MiB 临时文件系统中进行，进程使用非 root 身份。独立验证逐例新建容器，候选文件只读，验证子容器不能联网。Worker 自身需要模型网络和 Docker 引擎控制权，应运行在隔离的受信任节点。拥有 Docker 控制权意味着拥有较高的主机权限。
- 成功后用 `corepack pnpm delivery:catalog inspect "$catalog" <产物摘要>` 查看与回执绑定的内容，再独立审阅和合入。不要把产物目录或检查输出公开。这里不会自动推送或合并代码。多 Worker 需要在相同授权范围内访问同一套计划与产物。
- 网关开启 `DEVFLOW_GATEWAY_METRICS=1` 后，按进程报告准入、拒绝和占用。连接提前结束时，正在执行的请求继续占用名额。Postgres 共享组织入队额度和租约上限。多副本还要在受信任的边缘配置其他 HTTP 请求的容量与来源识别。观察 429、503、`Retry-After`、追踪 ID 和续租。

若 Linux 上产物由容器用户拥有，在同一受信任的 Compose 环境执行下面的命令。`artifact` 取自实际通过验收的回执，不能用计划摘要替代。保留文件权限，不需要开放整个目录。

```sh
docker compose -f docker-compose.cloud.yml -f docker-compose.delivery.yml \
  run --no-deps --rm -T worker tsx scripts/delivery-catalog.mts inspect /delivery "$artifact"
```

## 将知识页上的主张与仓库逐项比对

在测试项目的 `docs/knowledge/standards/testing.md` 中，用以下形式记录可验证的前置条件。示例要求项目声明对应版本、脚本和依赖，并跟踪指定源码。将摘要占位符替换为真实值，可在该项目运行 `shasum -a 256 src/api.ts`。依赖版本按 `package.json` 中的声明精确比较，包含 `^` 或 `~` 等前缀。

```md
---
title: API 测试
stages: [test]
gate: true
requires_scripts: [test:api]
requires_package_manager: pnpm@9.15.0
requires_dependencies: [@org/lib@1.4.0]
requires_sources: [src/api.ts@sha256:<64位小写十六进制>]
---
测试前确认 API 和旧客户端的行为没有冲突。
```

1. 提交文档和依赖的文件。刷新项目知识索引，核对测试阶段与门禁引用。
2. 在临时分支改动 `src/api.ts` 或删除 `test:api`，保留原文档。再次读取时应看到条件冲突。用例见 [repository-knowledge.test.ts](../../apps/desktop/electron/repository-knowledge.test.ts)。同一文档中每个条件最多 8 项，一个索引批次最多读取 32 个不同的声明源码文件。
3. 一并复核主张、代码和检查结果后再修订文档。文件存在或哈希一致只能验证声明的条件。文档的业务结论仍要通过实际流程验证。未经核实的个人讨论不会自动写回仓库。

## 按需查询项目记忆

按[项目记忆说明](../engineering/project-memory.md)配对、配置项目模型、中继和 Hindsight。核对当前归属用户，在记忆页检查需要引用的项目决定。可在项目讨论中记录一条后续实现用到的配置决定。等待提取完成后，让 Native Coding 从仓库中找出当前配置名，再查询对应的历史决定，要求不足时明确报告阻塞。在任务的工具记录查看是否实际使用了 `memory_search`，再核对改动的文件、测试和修订摘要。

在面板点击「查看检索设置」分别核对服务端开关和本机重排。若讨论要求长期沿用某个表达偏好，由本人在「讨论常驻约定」保存。编码任务仍须以当前需求与批准材料为准。

主动查询只开放给获授权的根编码任务，单次查询最多 500 字符，默认取 4 条，上限 8 条、4,000 字节。不要在查询中附代码或凭证。4 次额度属于整次任务。命中只作为背景。编辑、删除、换归属、换配对和清空会触发重新核对。失效时先检查项目配置，再以当前资料新建任务。停用记忆不影响未使用该来源的新任务。

**复核初始记忆**。单独查 `PUBLISH_DELAY_MS`，V3 主动查询仅保留完整同名结果。想找相近配置可改查「哪些其他设置影响发布等待时间」。若初始简报已经带入相似键，或明确的毫秒变更与当前数值不同，读取相关文件时可能出现提示。打开「请核对初始记忆与代码」，点击「查看读取记录」，核对当时的文件、当前差异和后续证据。名称相近不代表共用一个设置。差异尚未解释时可以退回修改。

**完整续跑演练**。设置上文的 `DEVFLOW_ACCEPTANCE_IMAGE` 并启动本地 Docker 后，可单独运行。使用受控实现回复和模拟记忆检索，实际读写临时 Git、重开 SQLite、执行 V3 审批与容器检查。撤销分支会核实旧证据无法获批，测试结束清理临时目录。

```sh
corepack pnpm exec vitest run scripts/harness-continuity.test.ts
```

未配置镜像时只做场景检查，三条容器路径会跳过。

## 可选的付费实测

下列入口只适用于已获授权的 DeepSeek 账户和合成项目。每次只运行选定的一条。先按上文配置对应的固定镜像。由安全的临时环境注入 `DEEPSEEK_API_KEY`，关闭命令跟踪，不要把密钥作为参数、写入脚本或留在日志。实验完成后取消该环境变量。服务提供方可能对输入和输出收费。

```sh
corepack pnpm test:context-collapse --deepseek --record
corepack pnpm test:context-collapse --deepseek --locate --reverse --cold --thinking
corepack pnpm test:context-collapse --deepseek --summary --thinking --ambiguous
corepack pnpm test:context-collapse --deepseek --summary --summary-only --stress-summary
corepack pnpm test:recall-coding --deepseek --top-one
corepack pnpm test:harness-trial --deepseek
corepack pnpm test:harness-trial --deepseek --errors
corepack pnpm test:delivery-docker --deepseek
```

`--summary` 组对摘要路径设定了较小的输入窗口，每个路径最多四个请求，每次至多 96 KiB。常规试验输出上限为 768 token。`--summary-only --wide` 把摘要组所有请求的额度改为 4096，`--summary-only --stress-summary` 仅把摘要请求压到 64，便于观察截断处理。模型也有可能在额度内完成，以实际的 `lengthStops` 和 `fallbacks` 为准。

`test:harness-trial` 也支持在 `--deepseek` 后单选 `fast`、`agent`、`auto`、`v2`、`v3` 或 `opencode`。`v2` 和精简工具集的 `v3` 仅作历史基线。云端 Docker 的付费模型与使用模拟模型的 `--compose` 演练分开运行。以下记忆实验还需要本地 Docker 引擎、可访问宿主回环中继的 Docker Desktop 网络和预构建的 Hindsight。容器使用独立项目、随机端口和临时卷，不连接桌面原有的 bank。Linux 上先核对 `host.docker.internal` 到宿主回环中继的连通性。

```sh
docker compose --env-file /dev/null -f deploy/hindsight/compose.yaml build hindsight
```

为记忆实验单独设定单轮和累计估算美元上限。以下为配置示例，运行前按自己的授权预算调整。完整生命周期和主动查询对照共用 `out/project-memory-validation/ledger-isolated.json`，已建立账本的累计上限不可随意更换，不要通过删除记录绕过它。只有以下记忆实验使用这份预算账本。其他实测脚本按各自的请求数、输入和输出上限控制。

```sh
export DEVFLOW_MEMORY_FULL_LEDGER_CAP_USD=1.55
DEVFLOW_MEMORY_LIVE_MAX_USD=1.2 corepack pnpm test:memory-lab --deepseek
DEVFLOW_MEMORY_LIVE_MAX_USD=0.55 corepack pnpm test:memory-lab --deepseek --coding
DEVFLOW_MEMORY_LIVE_MAX_USD=0.55 corepack pnpm test:memory-lab --deepseek --settings
DEVFLOW_MEMORY_LIVE_MAX_USD=0.55 corepack pnpm test:memory-lab --deepseek --settings --holdout
DEVFLOW_MEMORY_LIVE_MAX_USD=0.55 corepack pnpm test:memory-lab --deepseek --settings --coding
DEVFLOW_MEMORY_LIVE_MAX_USD=0.14 corepack pnpm test:memory-lab --deepseek --coding --revisions
DEVFLOW_MEMORY_LIVE_MAX_USD=0.55 corepack pnpm test:memory-lab --deepseek --coding --continuity
```

`--settings` 和 `--settings --holdout` 各写入一组独立配置与修订。查看本地 `summary.json` 的 `rows`。`fact` 和 `observation` 表示记忆库里是否存在名称和当前数字同在一条的记录。`server` 和 `studio` 是原排序与当前策略的名次。`null` 表示候选中没有匹配。`staleOnly` 标出首条只含旧值的结果。`admission` 单独报告被拒的预留，便于区分预算不足和提取失败。每轮重新生成值，结果会波动。

`--settings --coding` 还用 V3 分别读取两种策略的首条结果，核对仓库配置名、旧值与提议的新值，再由宿主比对候选摘要和实际文件。需要设置 `DEVFLOW_ACCEPTANCE_IMAGE`。加入 `--holdout --reverse` 切换配置并反转两种策略的先后顺序。看 `firstIncludesBrief` 检查记忆是否进入首个请求，比较 `initialHit`、`priorInBrief`、`readInputs`、`supported`、`outcome` 和 `exactDelivery`，不要把只含旧值的记录或仅暂停的任务计作正确交付。单次预算还需覆盖并发预留，提取开始前就报 `admission` 时先看余额及预留上限。

`--coding --revisions` 固定简报中的记忆，测试普通任务里哪些变更应该阻止。`attempted` 表示试图修改的错误，包含被拒的提案。任何一例未按预期处理都会返回非零。`--coding --continuity` 会用一对完整历史和折叠历史，在真正重启运行时后接入真实模型、Hindsight 与容器验收。检查 `firstContainsKey`、`restored`、`verifiedContext`、`trace`、`outcome` 和 `cases`。先前 8 次读取、独立检查作者和精确修订批准由演练脚本控制。

`--coding --reverse` 可颠倒每对任务的执行顺序。完整实验包括提取和归纳，通常需要比编码对照更长的时间。核对退出码、摘要、缺失计量和未结算预留。费用估算适用于本地试验控制，实际扣款以账户账单为准。
