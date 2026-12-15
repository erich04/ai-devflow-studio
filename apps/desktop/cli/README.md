# DevFlow CLI 快速上手

在 macOS 上准备 Node.js 24 和 Git。把整个目录放在可信位置，保留子目录和校验清单。在解压出的目录里执行以下命令。

```sh
shasum -a 256 -c SHA256SUMS
node --version
./devflow.mjs --help
```

## 不调用模型，先看一次任务创建

下面会新建一个临时 Git 仓库和单独的状态目录，不改现有仓库。演示的求和函数只返回第一个值。原测试只检查单个值，会漏掉这个错误。

```sh
studio_cli="$PWD/devflow.mjs"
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
(cd "$repo" && node --test cart.test.mjs)
"$studio_cli" --json run --repo "$repo" \
  --task '修复 cart.mjs 的 total，计算所有数值的和，空列表返回 0。保留已有测试，增加新测试文件。运行已保存的测试命令。' \
  --language node --no-install --model local-model \
  --endpoint http://127.0.0.1:8080/v1 --max-calls 32
"$studio_cli" list
printf 'DEVFLOW_HOME=%s\n' "$DEVFLOW_HOME"
```

初始状态应为 `waiting_permission`，`usage.calls` 为 0。命令退出码 0 本身不能证明交付完成。重启后需要保留同一个 `DEVFLOW_HOME`。临时目录可能被系统清理，长期任务应选择仓库外的固定位置。

## 用真实模型完成这个任务

本包不含模型。先在上面的创建命令中填入实际模型名和本机服务地址，再创建新任务。服务必须支持 OpenAI 兼容的 Chat Completions 与工具调用。请核对服务的数据去向，认证使用环境变量 `DEVFLOW_LOCAL_TOKEN`。授权后才会调用模型并执行代码。请只使用可信项目。

确认任务和权限后，将下列示例中的变量设为相应输出值。每次操作前重新核对 `version` 和 `revision.digest`。

```sh
"$studio_cli" status --run "$run_id"
"$studio_cli" authorize --run "$run_id" --version "$version" --include-new-tests --verify-regression
```

这会要求新增回归测试在原版因断言失败，在修复版通过，分别跑两次。进入 `review` 后用 `status --run "$run_id" --diff 文件名 --revision "$revision"` 检查每个修改。确认同意该版本后才执行 `approve`。交付后核对实际状态、独立验收和工作区，可用 `patch` 导出已经验收的改动。CLI 不会自动推送或合入。

完整示例、暂停和恢复、Skill、Agent 和 Squad 见[仓库指南](https://github.com/erich04/ai-devflow-studio/blob/main/docs/guides/devflow-headless-and-team.md)。这是开发构建，未签名。
