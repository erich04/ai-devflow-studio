# 用命令行开发并在团队中交接

不启动 Electron 也能用 Native V3。在本机选择可信 Git 项目，指定一个改动、可执行的测试和预算。先查看计划，授权后模型才开始开发。开发结束仍要检查补丁并明确批准。交付位置由结果中的 `workspace` 和 `branch` 给出，原项目当前分支留在原处。

Web 的「协作」记录团队任务由谁跟进。CLI 的任务记录留在本机。两者没有自动互传项目、聊天或代码的通道。

## 跑一个本机任务

先完成[仓库环境配置](../../README.md)。在 Studio 根目录使用 Node.js 24、Git 和已安装的依赖。下面的演示会新建空目录，准备一个故意只返回第一个值的项目。移动时一起保留整个 `dist-cli` 目录，包括分词器、SQLite 资源与许可文件。在 macOS 可直接执行其中的 `devflow.mjs`。在该目录运行 `shasum -a 256 -c SHA256SUMS` 可以检查文件复制是否完整。清单随构建生成，来源仍需自行确认。

```sh
corepack pnpm build:cli
studio_cli="$PWD/apps/desktop/dist-cli/devflow.mjs"
"$studio_cli" --help
demo="$(mktemp -d)"
export DEVFLOW_HOME="$demo/state"
repo="$demo/cart"
git init -q -b main "$repo"
printf '%s\n' 'export const total = values => values[0]' > "$repo/cart.mjs"
cat > "$repo/cart.test.mjs" <<'TEST'
import test from 'node:test'
import assert from 'node:assert/strict'
import { total } from './cart.mjs'
test('single item', () => assert.equal(total([2]), 2))
TEST
git -C "$repo" add cart.mjs cart.test.mjs
git -C "$repo" -c user.name=Demo -c user.email=demo@example.invalid commit -qm baseline
```

本机模型服务须提供 OpenAI 兼容的 Chat Completions 和工具调用。以下用 `127.0.0.1:8080` 举例，按本机服务替换端口与模型 ID。若需要认证，通过环境变量 `DEVFLOW_LOCAL_TOKEN` 提供。请自行确认回环服务的数据流向。

```sh
node "$studio_cli" --json run --repo "$repo" \
  --task '修复 cart.mjs 中的 total，让它把所有数值相加，空列表返回 0。在新的测试文件中增加回归测试。运行已保存的测试命令。保留已有测试。' \
  --language node --no-install --model local-model \
  --endpoint http://127.0.0.1:8080/v1 --max-calls 32
```

输出为 JSON。记录任务 `id` 和当前 `version`。在同一终端设置 `run_id`、`version` 后执行下列命令。重启后应继续使用相同的 `DEVFLOW_HOME`。创建任务时省略 `--execute` 可以先审阅执行选项。在无人值守场景，已确认执行范围后可把 `--execute --include-new-tests` 放到创建命令中。

```sh
node "$studio_cli" list
node "$studio_cli" status --run "$run_id"
node "$studio_cli" authorize --run "$run_id" --version "$version" --include-new-tests --verify-regression
```

这里多选了 `--verify-regression`，因为单件商品在旧实现上已经能通过。提交前应当用新增测试稳定复现多件商品或空列表的错误。检查 `revision.regression` 里的 `failedBefore`、`newTests` 和 `caseDigest`，再对照测试内容和需求。对只做重构或补正常路径测试的任务，可省略这个选项。

每次变更后重新读取状态。版本过期时先比较差异，避免覆盖新输入。以下命令分别用于查看和批准，需逐步执行。进入 `review` 后读取 `revision.files`、`revision.digest` 和最新的 `version`，把摘要赋给 `revision`。逐一核对每个文件、测试输出、独立验收状态和未解决的问题。

```sh
node "$studio_cli" status --run "$run_id" --diff cart.mjs --revision "$revision"
```

用 `--offset` 翻文件列表，用 `--position` 接续长补丁。可按返回的可用操作发起 `review` 或 `compare`。修订摘要变更时要重新审阅。审阅者按修订逐页读取差异。它再次读取同一版本的相同行时，若原文仍在当前请求里，可能只收到指向前次工具调用的引用。原始读取记录保持完整。`ready` 表示审阅者没有报告阻塞项。核对需求中的反例和实际测试结果，再决定是否执行下面的批准步骤。

```sh
node "$studio_cli" approve --run "$run_id" --version "$version" --revision "$revision"
```

检查 `status`、`delivery.status`、`delivery.publicTest`、`delivery.independent` 与修订摘要。命令退出码 0 也可能在等待人回复或审批。退出码 2 表示该次输出包含失败、交付冲突或待核账，1 表示请求未完成，130 表示收到中断。CLI 不会自动提 PR、推送或部署。

## 带走已验收的修改

希望在另一个工作区接着做时，先确认根任务已完成，公开测试与独立验收都已通过，且没有未结算的调用。使用批准**之后**的最新 `version` 和 `delivery.revisionDigest`。以下示例假定当前终端里的 `repo` 仍然指向起始版本，先核对它和返回的 `base` 一致。

```sh
node "$studio_cli" patch --run "$run_id" --version "$version" --revision "$revision"
git -C "$repo" rev-parse HEAD
```

结果里的 `patch` 是绝对路径，`digest` 是补丁文件本身的 SHA-256，`revision` 是批准时的修订摘要。把返回的路径赋给 `patch_file` 后可以检查将要引入的变化。

```sh
shasum -a 256 "$patch_file"
git -C "$repo" apply --stat "$patch_file"
git -C "$repo" apply --check "$patch_file"
```

补丁从获批修订中的变更文件生成，包含新增、删除、可执行位和文本差异。CLI 先在私有 Git 索引重放并比对树，再检查交付内容与验收记录。交付已变、输入摘要失配、二进制文件或检测到敏感内容时拒绝导出。若目标路径已有不同内容也会停止。只将文件保存在任务目录的 `exports` 下，原仓库的文件、分支和暂存区不会变。补丁可能含有业务代码和旧内容，分享前仍需亲自审查。

## 选测试和执行边界

| 选择 | 适用范围 |
|---|---|
| `--language node` | Git 跟踪的窄范围 Node test 文件，用 `node --test`。不加载 Jest 或 Vitest 的运行环境。 |
| `--language python` | `test_*.py`、`*_test.py`，用 `python3 -B -m unittest`。独立验收执行 Python 检查。 |
| `--language ruby` | `test_*.rb`、`*_test.rb`、`*_spec.rb`，用 `ruby --disable-gems` 依次执行纯脚本。独立验收执行 Ruby 检查。 |
| `--language minitest` | 同样的 Ruby 文件名，要求项目内已有可用的 `vendor/minitest/lib`，禁用 RubyGems 与插件扫描，自动启动 Minitest。独立验收仍用独立的 Ruby 检查。 |
| `--test 'node --test cart.test.mjs'` | 指定已核对的命令，和 `--language` 二选一。项目专用命令也需经过宿主权限检查。 |
| `--include-new-tests` | 在系统沙箱内给可安全拆解的测试命令追加合规新文件。原测试仍要运行。 |
| `--verify-regression` | 只用于断网系统沙箱，需要同时指定 `--include-new-tests`。对明列的 Node、Vitest、unittest 或 Minitest 文件在提交时做[四轮复现](../validation/2026-12-13-harness-experience/README.md)。原有对照必须通过，至少一项新增断言在原版稳定失败，候选稳定通过。 |
| `--no-install` | 适合无外部依赖的内置语言套件和显式 Node 文件列表。锁定依赖输入，跳过安装，输入变化会中止。不能配合 `--registry`。 |
| `--image NAME@sha256:DIGEST` | 使用已有的固定摘要镜像隔离命令。容器禁网，不接受动态新增测试或安装联网选项。默认使用系统沙箱。 |

Ruby 和 Minitest 按语言发现测试时会跳过 `vendor/minitest/lib/` 内的运行库。新增回归请放在该目录之外，例如 `test/order_test.rb`。构建助手 `vendor/minitest/lib/minitest/test_task.rb` 可以保留在 Git 中。

Python 用标准库 `unittest.TestCase`，测试路径要能按模块导入。Ruby 的 Minitest 用具名的 `Minitest::Test` 类和普通 `test_*` 方法。请让项目在断网、无宿主 gem 的环境下能加载源码。测试文件无需再 `require 'minitest/autorun'`，部分版本的这个入口会尝试读取沙箱外的 gem 目录。普通 Ruby 脚本不提供逐用例报告，不适用四轮复现。

四轮复现保留每个文件的用例标识摘要。跳过、初始化失败、清理失败、加载错误和没有完整报告的执行不能充当断言失败。unittest 的子测试和预期失败、Minitest 的零断言用例暂不支持。四轮结果仍来自项目自己的测试，独立验收和人工批准照常执行。

独立验收起草时，如果同一版需求和输入连续两次在相同的输出上限被截断，且用量均已确认，系统会评估能否把下一次起草的输出上限调高。须启用思考并能确认模型支持，最多翻倍且不超过 16,384 个 token。费用按未命中缓存的价格估算，还要为至少一次普通开发调用留出额度。不会增加任务的调用次数、总费用上限，也不会把开发对话发给出题方。余量不足或无法估算时仍用原上限。再次截断且无法继续时，任务以 `output_length` 暂停。设置 `DEVFLOW_LONG_CONTENT_ENABLED=0` 可关闭自动扩额。设置 `DEVFLOW_STEP_RECOVERY_ENABLED=0` 会关闭这类响应的自动重试。

在 Node 的免安装模式下，独立验收作者必须先预测断言在原版上的结果。宿主在断网副本里实际运行。导入失败、未执行断言、预期与观察不一致，都会阻止采用该验收。这个过程只使用基线，纠正信息只发给独立验收作者。它和 `--verify-regression` 各自检验不同的代码，后者检验开发者新增的公开测试。

如果任务点名了源码，且可从公开 Node 测试沿相对导入找到它，第一次撰写验收时优先使用这组文件，最多 16 份、合计 32 KiB。含动态加载、第三方模块、未解析的文件或需要纠正时，改用原有的仓库检索。静态导入只用于选择输入，不能证明运行时覆盖。

自动选取只支持 1 至 64 个安全、无重名且总命令长度符合上限的文件。大型仓库建议明确给出测试命令。`--test 'python3 -B -m unittest test_value.py'` 和对应的自动选取使用相同的 Python 独立验收。只有受支持的完整命令和明确的字面路径才会选择解释器。Ruby 多文件和 Minitest 请优先用 `--language`，避免漏跑文件。确保选定的解释器、测试库或本地依赖缓存可用。测试进程的网络策略和宿主调用模型的权限独立。

默认目录是 `~/.devflow-cli`，必须由当前用户拥有且仅对自己开放，建议 `0700`。运行目录和项目不得相互包含。工作区必须是干净的 Git 根目录。不要导入未知仓库、他人的运行目录或未经检查的指令。运行记录、补丁与模型响应可能包含敏感业务内容。

本地调用默认上限 40 次，最多 256 次。远程模式必须显式选择 `--provider deepseek`、受支持的模型、`--allow-remote` 和 `--max-usd`，并设置 `DEVFLOW_DEEPSEEK_API_KEY`。使用前需要确认允许传输的代码与日志范围以及预算。凭据不要写进任务、Skill 或参数。费用账本持久化在任务目录中。查看 `status` 返回的 `usage`，其中 `estimatedUsd` 是已知用量估价，`reservedUsd` 是未确认的费用上限，两者之和为预算占用 `accountedUsd`。实际扣费以服务商为准。即使是零费用的本地任务，`reserved` 仍可能包含异常退出前尚未完成记账的请求。

模型可见的 `modelCalls` 记录本轮开始时的可用次数，包含当前调用。主任务、子任务、独立验收和重试共用上限。其他成员可能同时消费额度，最终以派发时的账本为准。接近上限时应预留测试和提交的调用。耗尽后任务暂停并显示 `model_call_limit`。旧任务的账本文件丢失、不完整或额度不一致时，恢复原始记录后才能继续。创建空文件无法重置已用额度。恢复时会核对 Studio 中主任务、子任务和独立验收的调用编号。即使旧账本的额度设置相同，缺少已派发或结果未知的记录也会停止执行。额外的未结算预留继续占用额度。请一起备份和恢复完整的任务目录。

CLI 先在会话中记录“等待预留”，再在账本中记录“尚未发送”。依次清除两处标记后才联系模型。进程被强制终止时，先用 `recover` 恢复，再根据最新版本决定是否执行 `retry-unknown`。恢复本身不会重发请求。

- 如果在预留前中断，会话仍保留第一处标记，可以没有对应账目。
- 如果已预留且两处标记都还在，确认重试时会把原请求结算为未发送，释放金额预留。已写入的预留始终计入上限。即使是连接失败或明确未收费的请求，账本也必须保留对应的预留编号。
- 如果只剩账本标记、旧记录缺少证据或费用不明，保留未结算金额。未结算时不能导出补丁。明确未计费的 429 或 503 可以按重试策略再试，每次都消耗一次请求额度。

Agent 主任务刚创建文本文件、读回它，随后又误用空的 `expectedHash` 新建同一路径时，首次拒绝不会改动文件。若下一轮出现 `retry_last_write`，模型可以明确选择提交刚被拒绝的原文，同时提供路径、读取版本和正文引用。宿主再次核对权限和文件内容。换任务、执行其他动作、文件被改动或删除，旧引用都会失效。初始仓库已有的路径、子任务和二进制内容不支持此操作。成功写入后仍需运行测试和完成验收。

## 从开发失败中恢复

Agent 改完文件后可以查看写入回执。以下提示只使用当前开发任务及公开测试的信息。它们不能代替正式类型检查、回归复现和独立验收。没有提示也可能是文件过大、超时、权限受限或不支持该格式。

- **补丁找不到原文**。先用 `read_file` 或 `read_ranges` 读取目标行。再用 `apply_patch`，提交同一文件当前的 `expectedHash`、空的 `before`、`beforeRange` 和替换文本 `after`。例如 `{"startLine":12,"limit":2}` 选第 12 和 13 行。只允许同一页可见的 1 至 200 个完整行，必须唯一匹配原始文件。不能同时使用 `additional`。保留该范围末尾的换行，替换内部的换行由 `after` 指定。
- **重复写入同一内容**。如果在空改动之间插入一次对同一版本、同一文件的重读，仍然累计空改动次数。达到任务的无进展上限时会先提醒，再次重复才会暂停。改用新的证据来源或实际改动文件会中断这组重复记录。
- **意外覆盖**。把最近定位失败的小补丁直接当整份文件提交时，工具可能拒绝写入。确认确实要整份重写后，Agent 可在 `write_file` 显式设置 `confirmWholeFile`。这不会绕过文件版本、授权或脱敏占位符检查。遇到遮盖内容，请保留该部分并修改附近可见的行。
- **代码无法解析**。查看 `sourceDiagnostics` 的首个错误。若小文件只去掉该处一个右括号就能通过解析，`omission` 提示这个字符。请先核对上下文，再提交局部补丁。
- **测试无法启动**。公开 Node 测试因模块缺失而失败时，若选中的新增测试只有一个未解析的相对导入且有唯一可读的后缀，`repair_import` 可提示行号与扩展名。修好后重跑测试。模块加载失败不能证明回归测试捕获了缺陷。
- **类型或调用错误**。`typePreview` 在独立工作线程中用内存里的 ES2022 声明检查小型独立 TypeScript 模块。已授权执行和纳入新增测试时，主开发者新写的 Node `.mjs` 测试若仅依赖一个读过并改过的独立 `.ts` 模块及受支持的 Node 测试库，还可检查原版和改版同时报告的调用错误。每个输入上限 32 KiB，限时 2.5 秒，不加载项目配置或执行代码。请核对公开 API，保留断言本意，再跑保存的命令。
- **Node 无法加载正则表达式**。保存的命令明确列出 `node --test` 的测试路径时，`invalid_regexp` 指出宿主 V8 编译失败的位置。先核对转义、字符组和标志。新增的错误需要修好才能提交。已有的相同错误、无法确认归属的错误或默认跳过的测试夹具交给实际运行判断。
- **返回字段变化**。明确要求保留返回结构、开启 `--include-new-tests` 且主开发者读过原文件时，`typePreview.scope` 可能为 `return_shape`。它给出位置和顶层字段增减数。请检查有变化的分支、调用方的读法和原有示例，分别测试旧用法和新用法。该提示只用于检查，不会改文件，也不能证明接口兼容。

详见[本机对照与失败记录](../validation/2026-12-14-native-field-repair/README.md)。

明确要求在平分时比较另一项时，开发与独立验收会各自收到构造反例的建议。例如先让两件商品价格相同，只交换评分，再令价格与评分倾向相反。验证选择能否严格遵守两条排序规则。独立验收的具体测试仍对开发者隔离。见[写入后检查与整仓复测](../validation/2026-12-15-native-runtime-contracts/README.md)。

### 独立验收如何处理断言

预检返回 `RuntimeError` 时，先核对异步调用和初始化。手动抛错会让宿主难以分清断言失败和普通异常。若测试意图是当 `actual !== expected` 时失败，把整段判断改成 `check(actual === expected)`，保留原来的输入和期望。不能靠追加 `check(true)` 证明功能正确。若需求本身是拒绝特定输入，应明确核对拒绝的原因，让其他异常继续抛出。具体纠错信息只给出题方。

### 第一次运行新增的 Node 测试之前

启用追加新测试，且保存的是 `node --test` 加上明确的文件名时，开发者会在可用的测试范围里看到 `.mjs` 的导入和断言写法。相对路径要带实际后缀，例如 `./example.ts`。写好后核对新测试是否调用了项目公开接口，再运行保存的计划。

写入回执中的 `nextPatch.importEdit` 可给出一对带引号的路径。提示只针对当前开发者新增、可追加、语法检查通过且不超过 32 KiB 的 `.mjs` 测试。同目录的简单名称必须只缺一个能确定的后缀，原文只能出现一次。开发者须读过匹配文件的当前版本，或读过原版后亲手改成当前版本。

先确认导入的是预期模块。选择修正时，调用普通的 `apply_patch`，把测试文件的 `path`、`nextPatch.expectedHash` 的值和 `importEdit` 的 `before`、`after` 作为四个并列参数传入。写入仍会核对版本。提示本身不会改文件或运行测试。见[首次写入与补丁复核](../validation/2026-12-14-node-test-authoring/README.md)。

### 精确修改自己新写的测试

主开发者有执行权限、测试计划采用 Node 且允许新增测试时，刚写入的 `.mjs` 测试可能收到 `nextPatch.diagnosticEdit`。只适用于本次新增、不超过 32 KiB 的文件。先核对测试意图，再选择是否调用 `apply_patch`。路径和 `expectedHash` 用回执对应的值，`before`、`after` 和 `diagnosticCount` 一起照用。

- 连写的右圆括号多了一个。解析检查确认只删一处就能通过，且调用分组满足限制，才提供删除建议。只修正语法，断言仍可能写错。
- 同一个字段读错了 2 到 8 次。仅在受支持的 Node 相等断言中，实际值直接读错一层属性，预期值是字面量，已有用法能说明正确路径，两版公开类型都能验证改法时才给出建议。不会替换文件里所有同名字符。

这一步由开发者显式决定。不能附带 `beforeRange` 或其他修改。宿主会重查任务、完整修订、可见回执、文件摘要和位置。若文件已变，重新读取再编辑。改好后仍须运行保存的测试，检查断言是否捕获真实差异。见[从失败点开始的两组对照](../validation/2026-12-14-native-targeted-edit/README.md)。

## 暂停与恢复

- 读取 `pauseReason`、`question`、`permission` 和 `children`。主任务的 `development.next` 给出下一步建议。若 `development.syntax` 存在，可查看上次写入时未解决错误的路径、行列、编号和出现次数。
- 对子任务的问答或权限决定使用 `--child` 选择具体任务。执行权限只对当前操作生效。
- 需要澄清时用 `reply`，目标变化时用 `steer`。继续前重新确认目标与版本。任务闲置时可用 `pause`。同一任务一次只允许一个进程写入。任务在前台运行时，在原终端按 Ctrl+C 请求停止，等待进程退出，再读一次 `status`。若请求结果不确定，先对账。已经停在可恢复状态时，用 `resume` 继续。
- 若根任务显示 `authorization_expired`，使用 `renew --run "$run_id" --version "$version"` 续签执行授权。若显示 `task_limit`，先读取 `limits`，再按需用 `extend --run "$run_id" --version "$version" --max-steps 120 --max-active-ms 5400000` 增加步数或活动时间。示例把上限设为 120 步和 90 分钟。参数为新的总上限，未提供的保留原值。至少提高一项，不能降低另一项。
- 续签或增加执行时间不会扩大模型请求次数与费用预算，也不会自动执行、批准或重新提交。读回新版本，再发起 `resume`。若恢复到评审，请重新查看差异。
- 强制退出后先运行 `status --run ID`。如果记录仍为运行中，确认旧进程已经退出，带最新版本执行 `recover --run ID --version N`。恢复会检查旧进程和交付记录，安全时可继续工作。旧版在 Ctrl+C 后停在 `paused / application_shutdown` 且无法继续的任务也可这样恢复。
- 遇到 `reconciling / model_delivery_unknown` 时先核对服务端和本地账本。此时 `resume` 无法继续。确认可以发起一次新请求后，用 `retry-unknown --run ID --version N`，这可能产生额外费用。独立验收请求由主任务确认，普通子任务增加 `--child` 和子任务 ID。之前的未知费用仍会占用预算。
- `reject`、`approve`、`review`、`compare` 都绑定版本和摘要。具体参数见 `--help`。对外发布需另行执行团队流程。

## 复用 Skill、自定义 Agent 与 Squad

只显式导入审阅过的文件。Skill 使用纯文本，头部仅含单行的 `name`、`description`。正文不会执行脚本、递归导入或自动加载仓库中的其他内容。名称以小写字母开头，只含小写字母、数字和连字符，最多 48 个字符。

```sh
cat > "$demo/SKILL.md" <<'SKILL'
---
name: cart-cases
description: 购物车合计回归
---
先复现两个商品的合计错误。再检查空列表和单项。保留原测试。
SKILL
printf '%s\n' '{"name":"lead","role":"lead","instructions":"先检查调用者，再合并回归测试。","skills":[]}' > "$demo/lead.json"
printf '%s\n' '{"name":"writer","role":"test_author","instructions":"单独写可复现的回归。","skills":["cart-cases"]}' > "$demo/writer.json"
printf '%s\n' '{"name":"checker","role":"verifier","instructions":"核对最终代码与断言。","skills":[]}' > "$demo/checker.json"
printf '%s\n' '{"name":"cart","lead":"lead","members":[{"agent":"writer","paths":["multiple.test.mjs"],"required":true},{"agent":"checker","paths":[],"required":true}]}' > "$demo/cart.json"
node "$studio_cli" skill put --file "$demo/SKILL.md"
node "$studio_cli" agent put --file "$demo/lead.json"
node "$studio_cli" agent put --file "$demo/writer.json"
node "$studio_cli" agent put --file "$demo/checker.json"
node "$studio_cli" squad put --file "$demo/cart.json"
node "$studio_cli" squad show --name cart
```

创建下一次任务时选 `--agent lead` 或 `--squad cart`。每个 Agent 最多选 4 个 Skill。通过 `list`、`show` 查看条目和摘要，更新用 `put --file PATH --expect SHA256`，删除用 `remove --name NAME --expect SHA256`。先解除引用再删除。既有任务保留启动时的配置快照。

同一 Squad 的每个角色只能出现一次。`developer` 和 `test_author` 在隔离副本里写入指定范围，后者只能写允许的测试文件。`planner`、`explorer`、`verifier`、`memory_curator` 只读。代码审查员独立。标为 `required` 的成员必须实际交回成果，写入的内容要合并且保持一致，只读成员提交报告时必须引用实际读过的文件。验证者需要检查最终这版内容，有可读的变更文件时，至少引用其中一份的当前版本。如果改动只有二进制文件或删除，引用实际读过的调用方或测试，并说明哪些内容无法直接判断。宿主按最终快照中的文件字节判定二进制，文件后缀和验证者自述不会放宽要求。来源由读取记录和文件摘要核对。这项检查无法判断报告中的推理是否正确。角色指令与 Skill 不授予新权限。

## 团队任务交接

按[本地团队流程](../../README.md#start-a-local-team-without-github-login)启动 API 和 Web，使用已迁移至 `0041_run_collaboration.sql` 的 Postgres。进入团队任务详情，在协作区查看跟进人和最近 50 条记录。普通项目成员可接手无人跟进的任务、留言，当前跟进人可释放或写明情况后交接给其他合格成员。负责人或项目主管可以说明原因并接管。只读者不能写入。交接保留原有审批权限与任务状态。

写入包含任务版本、协作版本和独立命令 ID。服务在同一事务内核验当前成员和令牌，串行处理并发接手。重试同一命令不会重复留言，冲突时刷新并核对对方的操作。交接名单只发给当前可操作的跟进人，显示名称与资格从同一次查询返回。刷新记录就能看到新加入的人，已撤权的选择会被清空。Web 收到 SSE 事件后按当前身份重新读取，连接恢复时刷新，并每 20 秒补查，以处理断线或跨进程漏掉的事件。

验证命令和已知限制见[实测记录](../validation/2026-12-13-headless-collaboration/README.md)。
