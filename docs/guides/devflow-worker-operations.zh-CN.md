# 云端任务的容量、模型路由和中断处理

管理对象是使用 PostgreSQL 的团队 API 和独立 Worker。桌面 Native 或 OpenCode 在用户电脑上执行的任务不经过这个调度器。先按[任务交付指南](devflow-task-lifecycle.zh-CN.md)建立运行环境，再按需启用节点登记和模型路由。两项配置默认均为空。

## 升级与权限

1. 暂停旧版 API 的入队和领取，等待在途写入完成并备份数据库。运行一次 `corepack pnpm --dir apps/api db:migrate`，核对 [Team 迁移目录](../../apps/api/src/db/migrate.ts) 与 `GET /ready`。升级时尚未结束的 Native 租约允许完成。因旧版缺少调用关联，异常中断时会要求人工核对。
2. 同时切换 API 与 Worker。`/health` 仅确认进程在响应。数据库或版本检查失败时，在负载均衡器中摘掉 `/ready` 返回 503 的进程。看不到数据库时不要把重试改成无条件重放。
3. 在受信任的运维环境设置 `DEVFLOW_DATABASE_URL`。下面两组管理命令使用数据库连接。不要把连接串、Worker 令牌或提供方密钥放进策略文件、任务内容或命令行参数。Worker 仍需具备已签名的组织范围与对应动作权限。

## 先算每个节点能同时运行多少任务

在节点上为主机进程、浏览器、Docker、临时快照和预热池预留余量。以下预算只覆盖实际领取的容器。每个独立资源池使用唯一的 `DEVFLOW_WORKER_ID`，同一 ID 的并发领取共用上限。

| 任务 | 同时占用 CPU | 内存与交换空间合计 | 显式临时挂载上限 |
|---|---:|---:|---:|
| 命令或普通 Native | 1 核 | 512 MiB | 128 MiB |
| Native 独立验收 | 2 核 | 1024 MiB | 192 MiB |

验收任务为候选容器和一个串行运行的只读验证容器同时留出额度。临时文件系统用量会计入内存。默认候选容器的 `/tmp` 和 `/workspace` 各限 64 MiB。验证容器读取专用快照，仅 `/tmp` 可写。任务无 Docker 套接字，按非特权 UID 运行。默认 Compose 部署的任务容器不联网，Worker 在自己的回环地址访问凭据代理。持有 Docker 套接字的 Worker 属于受信任主机组件，仍需按部署边界隔离机器。

将示例中的组织和节点替换成真实标识，保存为 `fleet.json`。

```json
{
  "nodes": [{
    "workerId": "worker-a",
    "cpuMillis": 4000,
    "memoryMiB": 2048,
    "scratchMiB": 512,
    "maxLeases": 4,
    "allowCommand": true,
    "allowNative": true,
    "allowDelivery": true,
    "draining": false
  }],
  "organizations": [{"orgId": "org-example", "managedWorkersOnly": true}]
}
```

```sh
corepack pnpm workers:capacity --apply fleet.json
corepack pnpm workers:capacity
```

- 命令仅更新列出的组织和节点。`managedWorkersOnly` 开启后，未登记节点不能领取该组织的任务。已登记节点只接收符合能力范围的 Docker 工作。验收还要求 Worker 配有受控目录。保留不再领取的节点时，设置 `draining` 为 `true`，等有效租约归零后停机。
- `allJobs` 覆盖整个队列。`managedDockerQueue` 只统计强制节点登记的组织。`ready` 按组织并发余量取一批最早的任务，`unplaced` 表示这批里按当前节点能力估计仍放不下的部分。
- `suggestedAdditionalNodes` 用 4 核、2048 MiB、512 MiB 临时空间、4 个租约的通用节点折算。估算只考虑最近 60 秒内轮询过且未排空的节点，假定签名授权、执行槽位、模型和目录匹配。它不会购买或启动机器。若等待数高而 `ready` 为零，先查组织限额和过期租约。若 `ready` 很高仍无人领取，再核对 Worker 进程、令牌范围、模型和目录。

## 启用受预算约束的模型路由

先由项目负责人保存云端项目预算。为 Worker 设置 `DEVFLOW_WORKER_BUDGET_ENABLED=true`、`DEVFLOW_MODEL_PROVIDER=deepseek`、`DEVFLOW_MODEL=deepseek-flash`。用已有凭据管理方式配置模型访问。每个组织可配置一组路由，使用相同的提供方、终端和凭据。提交人不能在任务中覆盖端点或备用模型。多个 API 通过同一数据库共享熔断状态。

示例 `route.json` 允许切换到定价不同的 Pro 模型。只希望暂停调用时将 `fallbackModel` 设为 `null`。

```json
{
  "orgId": "org-example",
  "providerId": "deepseek",
  "primaryModel": "deepseek-flash",
  "fallbackModel": "deepseek-v4-pro",
  "failureThreshold": 3,
  "cooldownMs": 30000,
  "timeoutMs": 25000,
  "notSentRetries": 1
}
```

```sh
corepack pnpm workers:gateway --apply route.json
corepack pnpm workers:gateway --show org-example
```

- 组织有策略时，普通命令照常运行。Native 任务只派给声明预算能力且主模型一致的 Worker。应用前确认同一组织的 Worker 指向同一提供方账户池。模型或项目预算不匹配时先排查配置。
- 超时、限流、上游不可用与无效响应计入故障。达到阈值后，新预留只能走获准的可用通道。冷却后一次只放行一个探测，其余请求使用备用通道或停止。策略相同的重复部署不会重置探测。不同版本、过期探测和旧代的回执仍入账，无法解除当前熔断。
- `failureThreshold` 可设为 1–20，`cooldownMs` 为 500–600000，`timeoutMs` 为 250–30000。Worker 的整体任务时限仍然生效。`notSentRetries` 可设为 0、1、2。只有本机代理明确确认未送达、没有用量且属于暂时凭据不可用或发送前中止时，才会在结清前一次预留后退避重试。每次重新检查权限、租约、路由与费用。
- 备用模型限于[路由协议](../../packages/shared/src/model-gateway.ts)中的 DeepSeek 文本模型。OpenAI 兼容提供方支持单模型熔断，备用字段必须为空。核对 `circuits` 的当前状态与 `outcomes` 的 24 小时记录。`dispatches` 包含成功预留后仍未发送的尝试。核账不会改写当时的发送记录。确认余额及费用时请查询预算账本，不能根据路由统计中的 `reserved` 数量推算余额。仅在决定撤销路由限制后，使用当前查询返回的版本执行 `corepack pnpm workers:gateway --remove org-example REVISION`。

## 从执行事件排查一次中断

在 Web 团队任务列表展开任务，再展开“执行追踪”。按 Trace ID 和租约序号比对模型路由、工具、容器与独立验收。每次租约最多保留 64 条操作。优先保留开头 8 条，以及每种操作首次成功和首次失败的记录，剩余位置留给最近的操作。页面按完成顺序展示并标注省略条数。模型路由另保留最近 32 条。嵌套操作的耗时有重叠。Trace ID 可由客户端传入，不能用作凭据、幂等键或任务唯一标识。

| 观察 | 处理 |
|---|---|
| `MODEL_CIRCUIT_OPEN` | 本次没有发起新的上游请求。查可用通道、探测状态和项目预算。 |
| `MODEL_REVIEW_REQUIRED` | 查看最近待核对的调用标识。在费用核对面板按项目和调用标识查找记录。已经结清的记录可直接核对，仍在预留的记录超过 10 分钟后才可由有权限的负责人按实际账单处理。 |
| `MODEL_ID_MISMATCH` 或响应中断 | 保留原始预留与来源，核实真实模型及账单，避免按错误价格结算。仅凭没有返回正文无法认定零费用。 |
| `FENCED` | 当前结果来自已失效的租约。核对新的领取事件，旧进程不能覆盖结果。 |
| `lease_uncertain` | 续租结果无法确认，Worker 停止工作。恢复数据库和 API 连接后检查对账及租约回收。 |

核账成功只更新费用，不自动重新提交任务。检查历史产物与外部副作用后，再决定是否发起新任务。对于需要调用外部系统的自定义工具，仍需使用该系统提供的幂等键或外部状态查询。

## 验证

使用 Node 24、Docker 和已固定摘要的镜像。在仓库根目录依次运行。演练启动独立的 PostgreSQL、API、Worker 和本机模拟提供方。最后一条命令额外等待约 10 分钟，验证真实保护期和跨副本核账。

```sh
export DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE=python@sha256:758d04216452bb905dc25d2c34792b88c111eb4306b754a4cabb655293fca8a5
docker pull "$DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE"
corepack pnpm bench:queue 10000 24 --managed
corepack pnpm bench:workers
corepack pnpm --dir apps/worker build
corepack pnpm test:worker-faults --built-worker
corepack pnpm test:worker-faults --built-worker --wait-for-ledger
```

参见[设计决策](../adr/0033-worker-leases-and-model-routes.md)和[本次实测](../validation/2026-12-13-reliability/README.md)。
