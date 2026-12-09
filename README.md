# TrafficLab · 流量分发与 A/B 实验平台

面向搜索/推荐团队的开源 A/B 实验平台：把「流量怎么分、哪个版本更好」做成一层可自部署的薄壳，让实验从接入到出结论都不必离开自己的系统。

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)

> **当前进度（M9）**：M1 交付 monorepo 脚手架、以命令层为中心的领域地基、多租户认证、Bearer API token、成员管理、审计日志与最小可用 Web UI；M2 交付分层/实验/变体 CRUD 与状态机、确定性分桶规范与冻结测试向量、assignment API、TypeScript SDK、分配 Playground，以及从动作目录动态生成工具的 MCP server 骨架；M3 交付事件管线（`event.ingest` + `POST /v1/events` 别名，`/api` 冻结别名 → Queue 去重/归属/按日聚合）、指标定义与实验挂载（rate/count/mean + 主指标）、聚合回传（`event.backfill` 覆盖写）、原始事件 webhook 转发、Cron 去重清理与 Web 指标库。M4 交付统计报告：主指标 uplift 与显著性（z 检验 / Welch t）、SRM、guardrail 判定与建议结论（`report.get` 实时计算）、报告快照刷新（`report.refresh` + Cron 每 30 分钟）、按动作的信任策略（`trust.get` / `trust.set`），以及实验详情报告区与列表告警徽标。M5 交付姐妹项目联动：QueryJudge / CaseLoop 连接器（token AES-256-GCM 加密落库、输出恒脱敏、`CREDENTIAL_KEY` 缺失时 fail-closed）、QueryJudge 逐变体测评编排（`link.qjLaunch` 建轮次 → 导共享查询集与逐变体结果集 → 启动）、轮次追踪与 Cron 每 30 分钟状态同步（`23,53 * * * *`）、`report.get` 的 `qj` 指标区块与 `sb` 合同降级区块、`/links` 连接设置页与实验详情联动区；CaseLoop 逐变体 badcase 对比因对方尚无 variant 标签字段按合同降级隐藏（缺口已记入 CaseLoop backlog）。M6 交付发布打磨：信任策略全量强制执行（dispatch 层对 token 身份生效，`confirm` 动作返回 `403 trust_requires_human`，cookie 会话不受影响；`trust.set` 自身默认 `confirm`，需人类会话先放宽；新增 `/trust` 设置页）、托管 MCP HTTP 传输（`POST /v1/mcp`，JSON-RPC 子集，Bearer 鉴权，与 stdio 同源）、SDK 事件上报（`track` 自动补归属）与配置轮询（`startPolling`）、`@trafficlab/sdk` / `@trafficlab/mcp` npm 发布就绪；并修复实验状态迁移与配置版本竞态，补齐事件入队 128 KiB 守卫、`link.qjFail` 逃生口与 QJ 配置原子写入。M7 交付运营收尾与打磨：租户级运营概览（`ops.summary` + `/overview`）、实验报告导出（`report.export`，CSV / JSON 同源于 `report.get`），以及 QJ 同款的 demo 模式（`[env.demo]` 开关、演示账号破坏性操作 `403 demo_guarded`、电商搜索种子场景；M9 起 demo 由 CI 每次部署导入 seed，不再跑每日重置 Cron）；同时关闭 `experiment.update` 的 update↔update 配置版本竞态。M8 交付 QJ 对齐的快速层：`/v1` 正式 API 与冻结的 `/api` 别名（Web / SDK / MCP 默认 `/v1`，SDK 增 `apiPrefix`、MCP 增 `TRAFFICLAB_API_PREFIX`）；测试与 CI 基线（worker 20s / hook 30s 预算、workspace 串行、`tsc --noEmit` 与迁移清单检查）；账号治理（`member.update` 改名 / 角色 / 启停 + last-admin 守卫、token 归属与 `/settings/tokens`、`account.changePassword` 与 `/settings/account`、`sessionVersion` 即时吊销旧会话）；数据出口（租户级 tar.gz 全量导出 `GET /v1/tenant/export`、`assignment.export` 分桶配置包）；入口与 demo（匿名 landing、登录后 `/overview` 仪表盘、`/v1/demo/status` 与 token 保护的 `/v1/demo/reset`）；以及发布工程（CHANGELOG / CONTRIBUTING / SECURITY、tag 版本校验与当时的 `publish-npm` job；M9 起 tag 不再发布 npm）。M9 交付平台解耦与 Node 自部署：平台中立的 `@trafficlab/core`（领域动作、路由契约、schema、分桶、统计与导出，通过 `Services` 端口注入宿主能力）、只做 Cloudflare 适配的 `worker`，以及单进程 Node 22 + SQLite 的 `@trafficlab/server`；新增 Docker 镜像与 docker smoke CI、core 边界门禁（禁止 `@cloudflare/*` / `cloudflare:workers` / `drizzle-orm/d1` / `db.batch(` 等 D1 专用代码）、core/server `tsc --noEmit`，并将 root/worker/web/sdk/mcp 版本统一为 `1.0.0`；同时把 Cloudflare 发布收敛为 **tag `v*` 只部署免费计划 demo**（`trafficlab-demo`，共享 `trafficlab` D1 / `SESSIONS` KV / `event-ingest` Queue、无 Cron、CI 每次部署导入 demo seed），npm 包改为手动发布。Cloudflare 上只提供 demo（`trafficlab-demo`）；默认环境与 Node/Docker 自托管仍由用户自行部署，按下方「快速开始」在本地、自己的 Cloudflare 账号或 Docker / Node 运行。

详细设计见 [docs/2026-12-05-traffic-lab-design.md](docs/2026-12-05-traffic-lab-design.md)；搜索实验 Phase 0 契约见 [contracts/search/README.md](contracts/search/README.md)。

## 产品定位

TrafficLab 只做**一层简单的壳**。各家公司内部实验基建通常已经很成熟，正面硬拼没有胜算；本项目的价值锚点是**接入成本**——搜索/推荐团队几小时内接上自己的业务系统，实验上下文还能透传给 QueryJudge / CaseLoop（原 SearchBadcase），让「分流 → 出结论」不出系统。

产品的核心是**一份确定性分桶规范**：`hash(unit_id + ":" + layer_id + ":" + salt) mod 10000 → bucket ∈ [0, 9999]`，同一层内各实验持有互不重叠的桶区间，变体再在实验区间内切子区间。同一份规范提供三种用法，深浅接入都覆盖：

- **Assignment API**：批量传入 `unit_id`，直接拿变体与 payload；无状态、无副作用，接入门槛最低。
- **轻量 SDK**（v1 为 TypeScript，服务端/浏览器通用，但 token 建议只放服务端）：拉取配置后在本地分桶，运行时零依赖。
- **配置导出**：区间表 + 算法规范 + 跨语言测试向量，团队自己的分流器按规范实现即可。

三种用法共用同一套测试向量钉死口径，保证不会出现「API 分到 A、SDK 分到 B」的漂移。分桶、实验实体与这三种形态已在 M2 交付。

## 特性矩阵

| 能力 | 状态 | 入口 / 说明 |
| --- | --- | --- |
| 多租户认证、成员与角色 | M1 已交付 | `tenant_admin` / `experimenter` / `viewer`；KV 会话 + Bearer API token |
| API token 与审计日志 | M1 已交付；M8 归属 | `/settings/tokens`（旧 `/admin/tokens` 重定向）、`/admin/audit`；token 只存哈希，审计 append-only，默认只看自己的 token |
| 分层 / 实验 / 分组管理 | M2 已交付 | `/layers`、`/experiments`；CRUD + `draft → running → paused → concluded → archived` 状态机与配置版本 |
| 分桶规范 + 测试向量 | M2 已交付 | [docs/bucketing-spec.md](docs/bucketing-spec.md)、[bucketing-vectors/v1.json](bucketing-vectors/v1.json) |
| Assignment API | M2 已交付 | `assignment.assign`（单批 ≤500 个 unit）/ `assignment.config`（SDK 配置包） |
| TypeScript SDK | M2 已交付；M6 打磨 | `@trafficlab/sdk`（`packages/sdk`），拉取配置后本地分桶、零运行时依赖；M6 增 `track` 事件上报与 `startPolling` 配置轮询 |
| 分配 Playground | M2 已交付 | `/playground`：粘贴 unit_id，批量预览桶号/实验/变体/payload |
| MCP server | M2 已交付；M6 托管 HTTP | `@trafficlab/mcp`（`packages/mcp`）stdio server + Worker 托管 `POST /v1/mcp`；工具从动作目录动态生成 |
| SDK 事件上报与轮询 | M6 已交付 | `track` 按 `unitId` 自动补 `variant_id` / `config_version`、行级容错；`startPolling` 定时刷新配置 |
| npm 发布就绪 | M6 就绪；M9 手动发布 | `@trafficlab/sdk` / `@trafficlab/mcp` 已移除 `private`、`publishConfig.access = "public"`；npm 发布改为维护者按需手动执行（`pnpm --filter ... publish`），tag 不再触发发布 |
| 事件管线 | M3 已交付 | `event.ingest`（单批 ≤500，行级容错）/ `POST /v1/events` 别名 → Queue `event-ingest` 消费（`event_id` 去重、归属解析、UTC 日粒度 rollup） |
| 指标定义与挂载 | M3 已交付 | `metric.*`；rate / count / mean 三种口径、方向与 guardrail；实验级挂载且恰好一个主指标（`/metrics`、实验详情指标区） |
| 聚合回传 | M3 已交付 | `event.backfill`（单批 ≤1000 行）；同 `batch_id` 覆盖写，重算重发不双计 |
| 原始事件 Webhook | M3 已交付 | `event.setWebhook` / `event.getWebhook`；Queue 消费后 best-effort 转发，失败仅日志 |
| 去重清理 | M3 已交付 | Cron `37 3 * * *` 每天清理 7 天前的 `event_dedup` 行，并写系统审计 |
| 统计报告 | M4 已交付 | `report.get` 实时计算逐变体 uplift/显著性、SRM、guardrail 与建议结论；实验详情报告区展示，列表页显示 SRM/护栏告警徽标 |
| 报告刷新 | M4 已交付 | `report.refresh` 手动刷新 + Cron `13,43 * * * *` 每 30 分钟刷新 running 实验快照；v1 每实验只保留最新一条快照 |
| 信任策略 | M6 已交付（M4 引入） | `trust.get` / `trust.set` 逐动作 `auto` / `confirm`；token 调用 `confirm` 动作返回 `403 trust_requires_human`（cookie 会话不受影响）；`/trust` 设置页 |
| 姐妹项目连接器 | M5 已交付 | `link.create` / `link.list` / `link.get` / `link.update` / `link.delete` / `link.test`（`/links`）；endpoint + token，AES-256-GCM 加密落库、输出恒脱敏、`CREDENTIAL_KEY` 缺失时 fail-closed |
| QueryJudge 联动 | M5 已交付 | `experiment.qj.configure` + `link.qjLaunch` 逐变体建轮次 / 导共享查询集 / 导结果集 / 启动；Cron `23,53 * * * *` 同步轮次并拉 NDCG@10，`report.get` 的 `qj` 区块与实验详情联动区展示 |
| CaseLoop 联动 | M5 合同降级 | 连接与 `link.test` 可用；逐变体 badcase 对比因 CaseLoop 缺 variant 标签字段降级隐藏（`sb: { enabled: false, reason: "caseloop_pending_variant_tag" }`），待对方 backlog 补齐后启用 |
| 运营概览 | M7 已交付 | `ops.summary`（任意已认证角色）+ `/overview`：实验状态计数、分层数、当日事件量（近似口径）、活跃告警与最近 10 条结论 |
| 报告导出 | M7 已交付 | `report.export`：`csv` 返回 `{ csv }`、`json` 返回 `report.get` 载荷；实验详情报告区提供「下载 CSV / 下载 JSON」 |
| demo 模式 | M7 已交付（能力）；M9 部署 | `[env.demo]` 命名环境开启 `DEMO_MODE`：固定演示账号、破坏性操作 `403 demo_guarded`；共享 `trafficlab` D1 / `SESSIONS` KV / `event-ingest` Queue，`crons = []`，CI 每次部署导入 seed，手动 reset 为 best-effort；详见「[demo 模式](#demo-模式)」 |
| API 版本化 | M8 已交付 | `/v1` 为正式 API，`/api` 为冻结别名，两者路径、响应、状态码与鉴权完全一致；Web / SDK / MCP 默认 `/v1` |
| 账号治理 | M8 已交付 | `member.update`（改名 / 角色 / 禁用 / 重新启用，`409 last_admin` 守卫）、`account.changePassword`、`sessionVersion` 旧会话即时吊销；`/admin/members`、`/settings/account` |
| Token 归属 | M8 已交付 | `token.list` 默认只看自己的，`tenant_admin` 可 `all: true`；`token.revoke` 只能吊销自己（admin 例外）；`/settings/tokens`（旧 `/admin/tokens` 重定向） |
| 租户数据导出 | M8 已交付 | `GET /v1/tenant/export`（`tenant_admin`）：tar.gz + manifest + JSONL，预 gzip 20MB 上限，凭证与 webhook URL 不出包；demo 账号 `403 demo_guarded` |
| 分桶配置包 | M8 已交付 | `assignment.export`：`trafficlab.bucketing-config/v1` JSON，含 salt、running 区间、变体、算法常量与 100 条测试向量；任意已认证角色可下载 |
| 入口（landing / dashboard） | M8 已交付 | 匿名 `/` 为公开 landing；已登录 `/` 跳转 `/overview` 仪表盘；demo 部署显示演示入口 |
| npm 发布 | M6 就绪；M9 手动 | `@trafficlab/sdk` / `@trafficlab/mcp` 发布改为维护者手动 `pnpm --filter ... publish`；发布前可用 `node scripts/check-release-versions.mjs <tag>` 校验版本，tag 本身不再触发 npm 发布 |
| 搜索实验维度切片 | Phase 1 已交付 | 增量测量表 `dimension_sets` + `rollup_facts`；`report.slices` 按 `device` / `market` / `category_l1` / `intent_type` 切片，实验详情页 Slice explorer 展示逐切片 SRM、95% CI 与数据质量徽标；整体报告仍读 `rollups` |

## 架构：命令层为中心

所有领域操作都定义为**动作（Action）**，集中在 `packages/worker/src/actions/index.ts` 注册。每个动作声明：

```ts
{
  name: "member.invite",           // 唯一名称，M2 起映射为 MCP 工具名（. → _）
  description: "...",              // 供 MCP / Agent 阅读
  input: z.object({ ... }),        // zod schema，同时用于校验与工具参数
  permission: { kind: "role", roles: [...] },
  trustDefault: "auto" | "confirm",// 内建默认；M6 起 token 调 confirm 动作返回 403 trust_requires_human
  audit: { entity: "membership" },
  handler: async (ctx, input) => { ... },
}
```

任何状态变更都必须经过 `dispatchAction`（`packages/worker/src/actions/dispatch.ts`），顺序固定为 **Actor 解析 → zod 校验 → 权限 → 信任门禁 → handler → 审计**。路由层不允许绕过命令层直接写库：

```
Web UI (Vue) ─┐
              ├──▶ POST /v1/actions/:name ──▶ dispatchAction ──▶ action handler
MCP server ───┘         （同一动作契约）              │
                                                      ├─ zod 校验
                                                      ├─ 权限（角色 / token）
                                                      ├─ 信任门禁（token + confirm → 403）
                                                      └─ 审计（append-only、脱敏）
```

- **Web UI 与 MCP / Agent 是同一动作层的两个客户端**。MCP 工具从 action registry 生成，参数 schema 直接来自 zod，人类与 Agent 的行为天然一致。
- **多租户行级隔离**：所有业务表带 `tenant_id`，`Actor` 携带租户与角色；跨租户访问与不存在统一返回 `404`。
- **审计不可绕过**：审计日志 append-only、无外键，实体删除后仍保留；输入中匹配 `/password|token|secret/i` 的字段值写入前替换为 `[redacted]`。
- **认证**：登录会话存 KV（`tl_session` cookie，7 天滑动过期）；Agent 使用 Bearer API token（`tl_…`，只存哈希，每人上限 20 个有效 token，已撤销的不计入）。M8 起会话携带 `sessionVersion`：自助改密、管理员重置密码与禁用账号会递增版本，旧 cookie 会话立即 401；API token 不受会话版本影响。`token.list` 默认只返回自己的 token，`tenant_admin` 可传 `all: true` 查看全部。
- **姐妹项目凭据**：link token 以 AES-256-GCM 加密落库（`enc:v1:<base64(iv)>:<base64(ct+tag)>`），API 永不返回 token 或密文（只给 `has_token`）；解密只在内存中进行，明文不落库、不进日志与错误消息。主密钥 `CREDENTIAL_KEY` 未配置时，带 token 的写入返回 `503 encryption_not_configured`（fail-closed），不带 token 的连接仍可创建。
- **已注册动作**：M1 交付 `token.create` / `token.list` / `token.revoke` 与 `member.invite` / `member.list` / `member.resetPassword` / `member.disable`；M2 增加 `layer.create` / `layer.list` / `layer.get` / `layer.delete`、`experiment.create` / `experiment.list` / `experiment.get` / `experiment.update` / `experiment.delete` / `experiment.start` / `experiment.pause` / `experiment.resume` / `experiment.conclude` / `experiment.archive`，以及 `assignment.config` / `assignment.assign`；M3 增加 `metric.create` / `metric.list` / `metric.get` / `metric.update` / `metric.delete` / `metric.attach` / `metric.detach` 与 `event.ingest` / `event.backfill` / `event.setWebhook` / `event.getWebhook`；M4 增加 `report.get` / `report.refresh` 与 `trust.get` / `trust.set`；M5 增加 `link.create` / `link.list` / `link.get` / `link.update` / `link.delete` / `link.test`、`experiment.qj.configure` / `experiment.sb.configure` 与 `link.qjLaunch`；M6 增加 `link.qjFail`（把在途 QJ 追踪行强制标为失败）；M7 增加只读的 `ops.summary` 与 `report.export`（`trustDefault` 均为 `auto`，审计 `summary`）；M8 增加 `member.update`、`account.changePassword` 与只读的 `assignment.export`（`trustDefault: auto`），租户导出 `GET /v1/tenant/export` 走独立路由并在路由内执行 demo 守卫。
- **异步管线**：`event.ingest` 只做行级校验并把有效行投递到 Queue，不直接写 rollup；Queue consumer（`packages/worker/src/queues/event-ingest.ts`）负责去重、归属与聚合，Cron（`packages/worker/src/cron/cleanup.ts`）负责过期去重记录清理，另一个 Cron（`packages/worker/src/cron/report-refresh.ts`）每 30 分钟刷新 running 实验的报告快照；`packages/worker/src/cron/qj-sync.ts` 每 30 分钟（:23 / :53）推进 QueryJudge 轮次追踪并拉取完结指标。`POST /v1/events` 是 `event.ingest` 的薄别名，校验、权限、审计与响应完全一致。`event.ingest` 在投递前按 JSON 序列化后的 UTF-8 字节估算消息大小，超过 Cloudflare Queues 的 128 KiB 上限时该批有效行计入 `invalid`（reason 为 `message_too_large`），不会入队。

仓库结构：

| 路径 | 职责 |
| --- | --- |
| `packages/core` | 平台中立的领域核心：动作与路由契约、Drizzle schema 与迁移、分桶规范、统计报告、导出、MCP 动作目录；通过 `Database` / `SessionStore` / `PasswordHasher` / `JobQueue` 端口依赖宿主 |
| `packages/server` | Node 22 + SQLite 宿主：Hono Node 适配、SQLite 数据库与迁移、进程内事件队列、Cron 调度与静态资源服务；Docker 镜像实际运行的就是它 |
| `packages/worker` | Cloudflare 适配器与部署配置：Hono Worker API、D1 / KV / Queue / Assets 绑定、审计、事件 Queue 消费者、姐妹项目连接器与 QueryJudge 编排、demo 守卫与种子，以及 Cron（去重清理 / 报告快照 / QJ 轮次同步 / demo 重置） |
| `packages/web` | Vue 3 + Vite + Pinia + vue-i18n（中文优先）的 Web UI，含公开 landing、登录后运营仪表盘、分层、实验与统计报告、指标库、分配 Playground、连接设置页（`/links`）、信任策略页（`/trust`）、账号改密页（`/settings/account`）、Token 页（`/settings/tokens`）与实验联动区 |
| `packages/sdk` | `@trafficlab/sdk`：零运行时依赖的 TypeScript 本地分桶、事件上报与配置轮询 SDK |
| `packages/mcp` | `@trafficlab/mcp`：stdio MCP server，启动时从动作目录生成工具；Worker 另提供同源的托管 `POST /v1/mcp` |
| `bucketing-vectors` | 冻结的跨语言测试向量（`v1.json`，100 组） |
| `docs` | 设计文档、分桶规范、实施计划与姐妹项目集成 spike（`docs/spikes/`） |

**Core 边界规则**：`packages/core` 必须保持平台中立，不得出现 Cloudflare 专有导入或 D1 专用调用。`node scripts/check-core-boundary.mjs`（或根脚本 `pnpm check:core-boundary`）递归扫描 `packages/core/src`，命中 `@cloudflare/*`、`cloudflare:workers`、`drizzle-orm/d1`、`db.batch(`、`.run(sql`、`.all(sql` 时以 `file:line` 报错并 exit 1；CI 同时运行 fixture 测试（`pnpm test:core-boundary`）。宿主差异只能通过 `packages/core/src/ports.ts` 的端口与各包适配器实现。

## 快速开始

前置：Node.js ≥ 22.12（见 `.nvmrc`）、pnpm 10、[wrangler](https://developers.cloudflare.com/workers/wrangler/) CLI 与 Cloudflare 账号。本地开发使用 Miniflare 模拟的 D1 / KV / Queue，不需要联网。

```bash
# 1. 安装依赖
pnpm install

# 2. 创建 Cloudflare 资源（一次性；仅部署到自己的账号时需要，本地 Miniflare 会模拟 D1/KV/Queue）
pnpm --filter worker exec wrangler d1 create trafficlab                 # → database_id
pnpm --filter worker exec wrangler kv namespace create SESSIONS        # → id
pnpm --filter worker exec wrangler queues create event-ingest          # 事件管线队列
```

把上一步输出的 id 回填到 `packages/worker/wrangler.toml`（`database_name` 保持与远程资源名一致）：

```toml
[[d1_databases]]
binding = "DB"
database_name = "trafficlab"
database_id = "<d1 database_id>"

[[kv_namespaces]]
binding = "SESSIONS"
id = "<kv namespace id>"
```

```bash
# 3. 应用本地迁移（D1 schema）
pnpm --filter worker exec wrangler d1 migrations apply DB --local

# 4. 构建一次前端静态资源（wrangler 的 ASSETS 目录必须存在）
pnpm --filter web build

# 5. 启动 Worker API（本地 D1/KV）→ http://localhost:8787
pnpm --filter worker dev
```

此时打开 <http://localhost:8787> 即可使用构建好的 UI。若要前端热更新，另开一个终端：

```bash
pnpm --filter web dev   # http://localhost:5173，/v1（及冻结别名 /api）代理到 8787
```

首次打开会跳转到 `/setup`：**首个注册用户自动成为该租户的 `tenant_admin`**，此后公开注册关闭，新成员由管理员在「成员」页邀请。

### 首页与入口

- **匿名 `/`**：公开 landing，说明产品定位、三种接入方式（Assignment API / SDK / 配置导出）、demo 入口与登录 / 初始化入口；不会暴露任何租户数据。
- **已登录 `/`**：自动重定向到 `/overview` 仪表盘，复用 `ops.summary` 展示实验状态计数、当日事件量、活跃告警、最近结论与快捷入口；侧边栏不再重复「概览」。
- **demo 部署**：landing 读取公开的 `GET /v1/demo/status`，显示 demo 提示与演示账号入口；非 demo 部署返回 `{ "demo": false }`，页面保持普通登录 / 初始化流程。

M5 起姐妹项目连接器需要加密主密钥：只使用 M1–M4 功能时可以跳过；要保存 QueryJudge / CaseLoop 的 token，先复制 `packages/worker/.dev.vars.example` 为 `packages/worker/.dev.vars` 并填入 `CREDENTIAL_KEY`（`openssl rand -hex 32`，或用 32 字节 base64）。未配置时带 token 的写入返回 `503 encryption_not_configured`（fail-closed），不带 token 的连接仍可使用。生产环境用下文的 `wrangler secret put CREDENTIAL_KEY`，不要把 `.dev.vars` 提交到仓库。

## 部署

默认环境（自己的 Cloudflare 账号自托管）按「先迁移、再构建、最后发布」的顺序执行，保证代码与 schema 一起上线。CI 的 tag 部署只走 demo（见「[demo 模式](#demo-模式)」），默认环境需要手动执行下面的步骤。首次部署还需一次性创建事件管线队列（`wrangler.toml` 已声明 producer/consumer，队列不存在时部署会失败；`deploy.sh` 不会自动创建）：

```bash
# 一次性：创建事件管线队列
pnpm --filter worker exec wrangler queues create event-ingest

# 迁移 → 构建前端 → 发布 Worker
bash packages/worker/scripts/deploy.sh
```

`packages/worker/scripts/deploy.sh` 依次执行：

1. `wrangler d1 migrations apply DB --remote` —— 远程 D1 迁移必须先于新代码；
2. `pnpm --filter web build` —— 构建前端，产物由 `ASSETS` binding 一并上传；
3. `wrangler deploy` —— 发布 Worker 与静态资源。

不要单独运行 `wrangler deploy`（或根 `pnpm deploy`）：那样会跳过远程迁移与前端构建。部署前请确认 `packages/worker/wrangler.toml` 中已填入真实的 D1 / KV id，并已 `wrangler login`（在 CI 里手动执行时使用 API token）。

### 凭据加密密钥（CREDENTIAL_KEY）

M5 的姐妹项目连接器把 QueryJudge / CaseLoop 的 API token 加密后存入 D1，主密钥通过 Worker secret 提供：

```bash
# 生产：生成 32 字节密钥并交互式写入 Worker secret（每个环境各自一份）
openssl rand -hex 32                                    # 64 位 hex，也接受 32 字节 base64
pnpm --filter worker exec wrangler secret put CREDENTIAL_KEY

# 本地：复制示例文件后填入密钥（.dev.vars 已被 .gitignore 忽略）
cp packages/worker/.dev.vars.example packages/worker/.dev.vars
```

- **未配置时 fail-closed**：`link.create` / `link.update` 携带 token 返回 `503 encryption_not_configured`；不带 token 的连接仍可创建，但 `link.test` 会返回 `no_token`，QJ 发起测评也会被守卫以 `409 qj_not_configured` 拦下，不会静默降级。
- 已加密的 token 只能用写入时的同一密钥解密。**更换密钥会让既有密文全部无法解密**，需要在 `/links` 重新录入 token；token 是单向门（已存值不能清除，只能覆盖）。
- `CREDENTIAL_KEY` 不是 `wrangler.toml` binding，文件里只留注释；`deploy.sh` 不会代为写入 secret。首次部署后手动执行一次即可，之后随 Worker 版本保留；CI 部署需要单独通过 `wrangler secret put` 或 Cloudflare API 注入。
- `.dev.vars` 仅用于本地 `wrangler dev`，不要提交；`.dev.vars.example` 只有占位。

### 资源清单

| 资源 | 绑定 / 名称 | 用途 | 创建方式 |
| --- | --- | --- | --- |
| D1 数据库 | `DB` / `trafficlab` | 业务数据（Drizzle ORM，迁移在 `packages/core/drizzle`） | `wrangler d1 create trafficlab` |
| KV namespace | `SESSIONS` | 登录会话（7 天滑动过期） | `wrangler kv namespace create SESSIONS` |
| Queue | `EVENTS_QUEUE` / `event-ingest` | 事件上报缓冲；producer 与 consumer 同队列（`max_batch_size = 10`、`max_retries = 3`） | `wrangler queues create event-ingest` |
| Secret | `CREDENTIAL_KEY` | AES-256-GCM 主密钥，加密姐妹项目 link token（64 位 hex 或 32 字节 base64） | `wrangler secret put CREDENTIAL_KEY` |
| Cron Trigger（默认环境） | `37 3 * * *`、`13,43 * * * *`、`23,53 * * * *` | 每天 03:37 UTC 清理 7 天前的 `event_dedup` 行；每小时 :13 / :43 刷新 running 实验报告快照；每小时 :23 / :53 同步 QueryJudge 轮次并拉取完结指标 | `wrangler.toml` 的 `[triggers]`，部署后自动生效；`[env.demo]` 显式声明 `crons = []`，不跑任何 Cron |
| Workers Assets | `ASSETS` | `packages/web/dist` 静态资源 | `wrangler.toml` 已声明，部署时自动上传 |

> **demo 共享与隔离**：`[env.demo]` 与顶层指向同一套 `trafficlab` D1、`SESSIONS` KV 与 `event-ingest` Queue，不创建 `trafficlab-demo` D1 / `event-ingest-demo` Queue。因此该 D1 实际是 demo 专用库（CI 每次部署会清空并重建业务表）；如果要再部署默认环境，必须另建 D1 / KV，且使用另一个队列或停掉 demo 的 consumer——Cloudflare 每个队列只允许一个 consumer 配置生效，不要同时部署 demo 与默认环境 Worker。

> **Cron 去重清理**：`wrangler.toml` 声明 `crons = ["37 3 * * *"]`，Cloudflare 每天 03:37 UTC 触发 `packages/worker/src/cron/cleanup.ts`。它按 500 行一批删除 `created_at` 早于 7 天（`604800` 秒）的 `event_dedup` 记录，并在 `audit_logs` 写一条 `system.dedup_cleanup` 审计（`tenant_id = "system"`，记录删除行数）。该清理只影响去重窗口，不删除 rollup；Cron 无需额外资源或手动配置。
>
> **Cron 报告快照**：同一 `[triggers]` 还声明 `"13,43 * * * *"`，每小时 :13 / :43 UTC 触发 `packages/worker/src/cron/report-refresh.ts`，为所有租户的 running 实验重算并写入最新报告快照（详见「[刷新机制](#刷新机制)」）。它不写审计，也不影响 rollup 与事件管线。
>
> **Cron QueryJudge 同步**：`"23,53 * * * *"` 每 30 分钟触发 `packages/worker/src/cron/qj-sync.ts`，轮询所有非终态（`creating` / `rating`）的 QJ 轮次：QJ 报告完结时拉取 metrics 落追踪行并标记 `done`；轮次被删除（404）标记 `failed`；网络/临时错误保留原状态并把摘要写入 `error`，下轮重试；`creating` 超过 15 分钟仍无轮次 id 视为孤儿并标记 `failed`。连续 3 次网络错误会中止本轮剩余轮询，避免 QJ 宕机拖垮 Cron。该任务不写审计，也不影响事件管线与统计快照。

### 发布流程

发布分成两条独立路径：**tag `v*` 只触发 Cloudflare demo 部署**，**npm 包由维护者手动发布**。当前版本为 `v1.0.0`（历史版本 `v0.2.0`）；tag 与 npm 版本不再强制绑定，`check-release-versions.mjs` 保留为手动发布前的校验工具。

| 发布物 | 版本来源 | 发布方式 |
| --- | --- | --- |
| `@trafficlab/sdk` | `packages/sdk/package.json` | 维护者手动 `pnpm --filter @trafficlab/sdk publish`（按需） |
| `@trafficlab/mcp` | `packages/mcp/package.json` | 维护者手动 `pnpm --filter @trafficlab/mcp publish`（按需） |
| 根包 / `worker` / `web` | 各自 `package.json` | 私有包，仅记录版本；tag 触发的 Cloudflare `deploy` job 发布 demo 运行时 |
| `@trafficlab/core` / `@trafficlab/server` | 各自 `package.json` | 私有包（`0.0.0`），不发布 npm，随镜像 / Worker 构建产物交付 |

```bash
# 1. 更新 root / worker / web / sdk / mcp 的 version 与 CHANGELOG 对应小节（按需）
# 2. 可选：手动校验 tag 与发布包版本（不一致直接 exit 1；tag 不再自动校验）
node scripts/check-release-versions.mjs v1.0.0

# 3. 本地验证
pnpm -r --workspace-concurrency=1 test
pnpm --filter @trafficlab/sdk build
pnpm --filter @trafficlab/mcp build
pnpm --filter web build

# 4. 手动发布 npm 包（按需；推 tag 不会发布 npm）
pnpm --filter @trafficlab/sdk publish
pnpm --filter @trafficlab/mcp publish

# 5. 提交后打 tag 并推送（不要只推分支）；tag 只部署 Cloudflare demo
git tag v1.0.0
git push origin v1.0.0
```

tag 与 npm 版本解耦后，推 tag 只保证部署 demo，不会自动发布 npm；手动发布前建议先跑 `check-release-versions.mjs`，避免「tag 是 v1.0.0、npm 包却是 0.2.0」的漂移。

### CI 自动部署

`.github/workflows/ci.yml` 采用与 QueryJudge 相同的结构：tag run 先做 `preflight`，复用 `main` 的绿色构建，再把 demo 发布到 Cloudflare。

- **`preflight`（仅 tag）**：用 `gh run list` 查找同一 commit 在 `main` 的最近一次 CI run。绿色 → `mode=reuse` 并记录 `run_id`，复用其 `web-dist` artifact；红 / 失败 → 直接失败，拒绝部署；找不到（或已取消 / 跳过）→ `mode=local`，由 tag run 自己跑测试与构建。等待窗口约 11 分钟（每 15 秒轮询），超时失败并提示稍后重跑，不降级为 local（避免和可能变红的 main 赛跑）。
- **`test` / `build-web`**：普通 push / PR 正常运行；tag 且 `mode=reuse` 时跳过；tag 且 `mode=local` 时正常执行。`build-web` 在 main push 或 tag local 时上传 `web-dist` artifact（`if-no-files-found: error`）。
- **`deploy`（仅 `v*` tag）**：`needs: [preflight, test, build-web]`；`mode=reuse` 直接下载绿色 main run 的 `web-dist`，`mode=local` 要求 test / build-web 都成功；artifact 下载失败时回退执行 `pnpm --filter web build`。配置了 secrets `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` 时依次执行 `wrangler d1 migrations apply DB --remote --env demo --force` → `pnpm --filter @trafficlab/server demo:seed-sql` 生成 seed SQL 并 `wrangler d1 execute ... --env demo --file ... --yes` → `wrangler deploy --env demo`；缺失 secrets 时打印提示并跳过，不会让 CI 变红。job 使用 `concurrency: deploy-demo`（不取消），避免两个 tag 并发迁移 / seed / 部署同一套资源。部署后解析 `DEMO_URL` 或 workers.dev 子域，smoke `/v1/health`、`/`、`/v1/demo/status` 并用演示账号登录。
- **`docker`（仅非 tag）**：每次 push / PR 在 `test` 与 `build-web` 通过后构建镜像、起容器，等待 `/v1/health` 并 curl `/` 做冒烟，同时校验非 root 用户、SQLite 落到 `/data` 以及重启容器后仍健康；失败时 dump 容器日志，并始终清理容器与 volume。tag 不构建 Docker，也不推 registry。

tag 部署直接使用 `packages/worker/wrangler.toml` 中**已提交**的配置，因此真实的（非 secrets 的）D1 `database_id` 与 KV namespace `id` 必须回填并提交到该文件；secrets（`CREDENTIAL_KEY` / `DEMO_RESET_TOKEN`）仍只走 `wrangler secret`。CI 的 `deploy` job 只发布 `[env.demo]`，不会部署默认环境。`event-ingest` 队列是一次性共享资源，CI 只绑定、不会自动创建，首次 tag 部署前请先执行 `wrangler queues create event-ingest`，并确保只有 demo Worker 配置该队列的 consumer（详见「[demo 模式](#demo-模式)」）。

```bash
git tag v1.0.0
git push origin v1.0.0
```

### D1 备份

D1 的权威备份用 `wrangler d1 export`（导出 SQL）；租户级 tar.gz 导出是逻辑数据出口，不能替代数据库备份：

```bash
# 结构 + 数据（推荐用于恢复整库）
pnpm --filter worker exec wrangler d1 export trafficlab --remote \
  --output=backup-$(date +%Y-%m-%d).sql

# 仅数据（保留现有 schema 时使用）
pnpm --filter worker exec wrangler d1 export trafficlab --remote --no-schema \
  --output=backup-data-$(date +%Y-%m-%d).sql

# 恢复：先确认目标库与迁移版本，再导入
pnpm --filter worker exec wrangler d1 execute trafficlab --remote \
  --file=backup-2026-12-08.sql
```

- 迁移前后、发版前后各备份一次；备份文件按敏感数据保管，不要提交到仓库。
- 在 demo 部署中，`trafficlab` 是 demo 专用数据库（demo 与顶层配置指向同一个 D1）；`--env demo` 的备份 / 恢复操作的是同一个库。demo 每次部署都会被 CI seed 清空重建，不要把 demo 当持久数据；若要再部署默认环境，必须另建 D1 并在 `wrangler.toml` 中换成新 id，不能与 demo 共用。
- 恢复会覆盖 / 追加现有数据，执行前先停写并确认目标环境；恢复后重新应用 `wrangler d1 migrations list` 检查版本。
- `GET /v1/tenant/export` 只导出单个租户的业务数据，适合迁移与交付，不包含 D1 级 schema / 系统表，也不保证跨表事务一致性。

## Docker 自部署（Node + SQLite）

M9 起提供 Node 22 + SQLite 的单容器部署：镜像内已包含 server bundle、生产依赖、迁移与 Web 静态资源，不需要 Cloudflare，也不需要外部数据库。启动时自动建库并应用 `packages/core/drizzle` 中尚未执行的迁移。本交付只覆盖 Node server + SQLite；**Postgres 适配、`@trafficlab/api-client`、独立 CLI 与租户导入（tenant import）不在本次交付范围内**（R11），Cloudflare Worker 部署继续保留，二者共用 `@trafficlab/core`。

```bash
# 构建（在仓库根目录；目标机器架构与构建机不同时加 --platform）
docker build -t trafficlab:local .

# 一条命令启动：/data 保存 SQLite，删除容器不丢数据
docker run -d --name trafficlab --restart unless-stopped \
  -p 3000:3000 \
  -v trafficlab-data:/data \
  -e CREDENTIAL_KEY="$(openssl rand -hex 32)" \
  trafficlab:local

curl -fsS http://localhost:3000/v1/health   # {"ok":true}
```

打开 <http://localhost:3000>，首个注册用户自动成为该租户的 `tenant_admin`。容器以非 root 的 `node` 用户运行，只有 `/data` 可写；若改用 bind mount（如 `-v "$PWD/data:/data"`），需保证宿主目录对 UID 1000 可写。

### 环境变量

| 变量 | 镜像默认 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | 容器内必须绑 `0.0.0.0` 才能从宿主机访问；直接运行 Node 时 `HOST` 默认是 `127.0.0.1` |
| `DATABASE_PATH` | `/data/trafficlab.db` | SQLite 文件路径；启动时自动建库并应用迁移 |
| `MIGRATIONS_DIR` | `/app/drizzle` | `packages/core/drizzle` 的迁移目录 |
| `STATIC_DIR` | `/app/public` | Web 构建产物目录 |
| `CREDENTIAL_KEY` | 未设置 | 加密 QJ / CaseLoop token 的主密钥；`openssl rand -hex 32`，也接受 32 字节 base64。更换后既有密文无法解密，需要重新录入 token |
| `DEMO_MODE` | 关闭 | 严格等于 `"true"` 才启用 demo 守卫与手动重置；普通部署保持关闭 |
| `DEMO_RESET_TOKEN` | 未设置 | 开启 `POST /v1/demo/reset` 的 Bearer token 保护；仅用于 demo 环境，明文比较且无速率限制 |
| `COOKIE_SECURE` | `true` | 默认只通过 HTTPS 发送会话 cookie。仅在本机 / 受信内网走 HTTP 时设 `COOKIE_SECURE=false`；公网绝对不要关闭 |

### 单实例约束

SQLite、进程内事件队列与 Cron 调度器都假定**只有一个进程**在写：不要对同一 `/data` 起多个副本，也不要用共享 volume 做多实例水平扩容或滚动更新。需要高可用 / 多副本时应使用 Cloudflare Worker + D1 部署，而不是这个镜像。

升级时用同一 volume 启动新镜像即可（`docker rm -f trafficlab` 后重新 `docker run`，启动时自动应用未执行的迁移）；升级前先备份。

### SQLite 备份

先停容器再整目录复制（同时包含 `-wal` / `-shm`，最稳妥）：

```bash
docker stop trafficlab
docker run --rm -v trafficlab-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/trafficlab-data-$(date +%F).tar.gz -C /data .
docker start trafficlab
```

或用 `sqlite3 .backup` 生成一致的单文件备份（不要求停容器）：

```bash
docker run --rm --entrypoint sqlite3 \
  -v trafficlab-data:/data -v "$PWD":/backup keinos/sqlite3 \
  /data/trafficlab.db ".backup '/backup/trafficlab.db'"
```

恢复：停容器后清空 volume（`rm -rf /data/*`）再解包或放回备份文件，然后启动。备份含账号与会话数据，按敏感数据保管，不要提交到仓库。

### Node 直接运行

不用 Docker 时也可以直接运行同一份构建产物（需要 Node ≥ 22.12、pnpm 10；首次构建 `better-sqlite3` 需要 python3 / make / g++）：

```bash
pnpm install --frozen-lockfile
pnpm --filter web build
pnpm --filter @trafficlab/server build

PORT=3000 HOST=127.0.0.1 \
DATABASE_PATH=./data/trafficlab.db \
MIGRATIONS_DIR=packages/core/drizzle \
STATIC_DIR=packages/web/dist \
CREDENTIAL_KEY="$(openssl rand -hex 32)" \
node packages/server/dist/server.mjs
```

`/data` 持久化、`CREDENTIAL_KEY`、demo 变量、`COOKIE_SECURE`、单实例与备份约束与 Docker 部署相同；把上面的路径换成自己的可写目录即可。

## demo 模式

TrafficLab 自带一套**可选**的公开演示能力（沿用 QueryJudge demo 的取舍）：默认完全关闭，只有 `DEMO_MODE === "true"` 时 demo 守卫与手动重置才生效；普通自托管 / 生产部署不受影响。`packages/worker/wrangler.toml` 声明了 `[env.demo]` 命名环境（Worker 名 `trafficlab-demo`），与顶层共享 `trafficlab` D1、`SESSIONS` KV 和 `event-ingest` Queue；文件里仍是占位 id，需要按本节 runbook 在自己的 Cloudflare 账号 provisioning，之后由 tag `v*` 的 CI 部署。

### 开关与演示账号

- `DEMO_MODE` 只在 `[env.demo.vars]` 中设置为 `"true"`，不要写进 `.dev.vars` 或默认环境。判定是严格相等：未设置、`"false"`、`"1"` 等值都让 demo 特性保持惰性。
- 公开演示凭据（由种子写入，两个账号同一密码）：

  | 账号 | 密码 | 角色 |
  | --- | --- | --- |
  | `demo-admin@trafficlab.dev` | `demo2026` | `tenant_admin` |
  | `demo-experimenter@trafficlab.dev` | `demo2026` | `experimenter` |

  这是公开演示凭据，不要复用到任何真实租户。
- 种子会写入全局 `setup_state` 哨兵关闭公开注册：访客只能登录上述两个账号，不能在演示实例上自建租户。
- 演示账号可以完整走通实验核心流程（创建 / start / pause / resume / conclude / archive、指标挂载、事件上报与报告查看）；只有破坏性操作被拦截。

### 受限操作（17 项）

Demo 账号调用以下动作会返回 `403 { "error": "demo_guarded" }`。服务端判定才是强制；Web UI 只在部分入口同步置灰按钮，仅作提示：

`experiment.delete`、`layer.delete`、`link.delete`、`token.create`、`token.revoke`、`member.invite`、`member.disable`、`member.resetPassword`、`member.update`、`account.changePassword`、`trust.set`、`event.setWebhook`、`link.create`、`link.update`、`link.test`、`experiment.qj.configure`、`tenant.export`。

- 判定按**登录账号邮箱**解析，不依赖会话或 token 的具体载体，换 session / token 不能绕过。
- REST 命令层（`POST /v1/actions/:name`）与托管 MCP（`POST /v1/mcp` 的 `tools/call`）共用同一个判定函数；stdio MCP 最终也走 REST。租户导出 `GET /v1/tenant/export` 在路由内调用同一守卫。
- 实验生命周期动作（`experiment.start` / `pause` / `resume` / `conclude` 等）**不在**清单内——演示必须能走到结论；只有删除 / 凭据 / 成员 / 信任策略、改密、租户导出，以及 webhook、姐妹项目 endpoint/token、QJ CSV 这类出站请求配置（否则匿名访客可把 Worker 当请求代理）才拦截。

### 重置节奏与种子场景

- **demo 不跑 Cron**：`[env.demo.triggers]` 显式声明 `crons = []`，因此去重清理（`37 3 * * *`）、报告快照刷新（`13,43 * * * *`）、QJ 轮次同步（`23,53 * * * *`）与 demo 重置（`17 3 * * *`）在 demo 环境都不会执行。免费计划只有 10 ms CPU，每日 seed 可能中途超时并留下空库，所以数据刷新改由 **CI 在每次部署时导入 seed SQL**（`pnpm --filter @trafficlab/server demo:seed-sql`）。
- **手动重置是 best-effort**：`POST /v1/demo/reset` 仍保留，供运维在需要时立即重建 demo 数据；它同样可能因免费计划 CPU 超限失败，不是数据刷新主路径。
- 种子是确定性的电商搜索场景：
  - **2 个层**：`搜索排序`、`页面 UI`；
  - **3 个实验**：`搜索结果排序 v2`（running）、`搜索结果排序 v1`（concluded，记录了 `rollout treatment` 结论）、`新版筛选组件`（draft）；
  - **3 个指标**：CTR（`rate`）、人均点击（`count`）、退出率（`rate` + guardrail，`lower_better`）；
  - running / concluded 两个实验各有 **14 天**合成 rollup 历史，数值由确定性伪随机（mulberry32）生成，同一天重新 seed 可复现；曝光近似均分（带小幅日抖动），SRM 仍保持平衡。running 实验的 treatment CTR 约 10% vs 对照 8%、人均点击约 2.05 vs 1.7，主指标显著且护栏不恶化，打开报告即可看到 `rollout` 建议结论；
  - 种子走与报告刷新相同的 `refreshReportSnapshot` 写入报告快照，seed 时快照与实时报告一致；演示期间新增事件需手动刷新（`report.refresh`）或重新部署（CI 会重新导入 seed）。
- **注意**：CI 的 seed SQL 会先清空 `trafficlab` 的所有业务表再写入 demo 数据，因此这个 D1 是 demo 专用库；不要把它同时当作默认环境的生产库。

### Cloudflare demo 部署（免费计划）

demo 与顶层共享同一套资源，**不创建** `trafficlab-demo` D1 / `event-ingest-demo` Queue。命名环境不继承 bindings，`[env.demo]` 已重新声明 D1 / KV / Queue / Assets（id 是占位符）；`triggers` 可继承，但 demo 用 `crons = []` 显式覆盖顶层三个 Cron——不要删掉该块，否则会继承全部默认 cron。

**一次性 provisioning**（在仓库根目录执行）：

```bash
# 1. 创建共享资源（已存在则跳过）
pnpm --filter worker exec wrangler d1 create trafficlab                 # → database_id
pnpm --filter worker exec wrangler kv namespace create SESSIONS        # → id
pnpm --filter worker exec wrangler queues create event-ingest          # 免费计划支持
```

把输出的 D1 `database_id` 与 KV `id` **同时**回填到 `packages/worker/wrangler.toml` 的顶层 `[[d1_databases]]` / `[[kv_namespaces]]` 和 `[env.demo]` 的同名块（两处 `database_name` 都是 `trafficlab`，指向同一份资源）。Queue 名保持 `event-ingest`，demo 的 producer/consumer 直接复用顶层声明。

```bash
# 2. demo secrets
openssl rand -hex 32                                                     # CREDENTIAL_KEY
pnpm --filter worker exec wrangler secret put CREDENTIAL_KEY --env demo
pnpm --filter worker exec wrangler secret put DEMO_RESET_TOKEN --env demo  # 可选，仅手动 reset 用

# 3. 本地检查
pnpm -r --workspace-concurrency=1 test
pnpm --filter web build
pnpm --filter worker exec wrangler deploy --env demo --dry-run          # 确认 bindings 与 bundle；dry-run 不验证 Cron 是否触发
```

GitHub 仓库 secrets：`CLOUDFLARE_API_TOKEN`（需要 Workers / D1 / KV / Queues 编辑权限）与 `CLOUDFLARE_ACCOUNT_ID`。可选 repo variable `DEMO_URL` 指定 smoke 地址；未设置时 CI 通过 Cloudflare API 拼出 `https://trafficlab-demo.<subdomain>.workers.dev`，因此 token 还需具备账号级读取权限（至少能读 workers.dev subdomain）。

**发布**：推 `v*` tag（或在 Actions 里对已有 tag 重跑 workflow）：

```bash
git tag v1.0.0
git push origin v1.0.0
```

CI 会先跑 preflight（复用 main 的绿色构建）→ 远程迁移（`--force`）→ 生成并导入 seed SQL → `wrangler deploy --env demo` → smoke。demo 没有独立 `deploy.sh`；也不要同时部署默认环境去消费同一个 `event-ingest`（Cloudflare 每个队列只允许一个 consumer 配置生效）。`deploy` job 已有 `concurrency: deploy-demo`，但仍建议一次只推一个 tag：后一个 tag 会排队，再对同一套 D1 执行迁移 / seed / 部署。

**部署后 smoke / demo 登录**：

- `GET /v1/health` 返回 `{"ok":true}`；
- `GET /` 返回 SPA shell；
- `GET /v1/demo/status` 返回 `{ "demo": true, ... }`；
- 用 `demo-admin@trafficlab.dev` / `demo2026` 登录，检查 `/overview`、实验详情与报告页；可轻量调用 `event.ingest` 验证 Queue 管线（在免费额度内，失败不影响已 seed 的页面数据）。

**免费计划限制**：

- Workers Free 为 **10 ms CPU/请求**、100k 请求/天；demo 登录使用 PBKDF2-SHA256（1,000 次迭代）而非 Argon2，默认环境仍用 Argon2。
- Queues 免费额度约 **10k ops/天**；事件管线按 best-effort 设计，超限或失败不影响页面读取 seed 数据。
- demo **不跑 Cron**；`/v1/demo/status` 里的 `resetCron: "17 3 * * *"` 只是代码常量，不代表该部署启用了定时任务。
- 若登录出现 `1102 exceeded CPU`：先确认部署的是 demo 且 `DEMO_MODE=true`，没有误部署默认环境。

**手动重置（best-effort）**：配置 `DEMO_RESET_TOKEN` 后可在需要时立即重建 demo 数据（重复调用安全，会清空并重新 seed）：

```bash
curl -X POST https://trafficlab-demo.<subdomain>.workers.dev/v1/demo/reset \
  -H "Authorization: Bearer $DEMO_RESET_TOKEN"
```

未设置 `DEMO_RESET_TOKEN` 时该端点返回 `503 demo_reset_not_configured`，token 缺失 / 错误返回 `401 unauthorized`，非 demo 部署一律 `404`（端点完全惰性，不写入任何数据）。免费计划上重置可能超时失败，失败时重新部署或稍后重试即可。

- **状态探测**：`GET /v1/demo/status` 是公开端点，非 demo 部署返回 `{ "demo": false }`，demo 部署返回 `{ "demo": true, "resetCron": "17 3 * * *" }`（Web 落地页据此显示 demo 提示）。
- **本地演练**：应用本地迁移并导入同一份 seed SQL，再以 demo 模式启动（demo 不跑 Cron，无需 `--test-scheduled`）：

  ```bash
  pnpm --filter worker exec wrangler d1 migrations apply DB --local --env demo
  pnpm --filter @trafficlab/server demo:seed-sql -- --out /tmp/demo-seed.sql
  pnpm --filter worker exec wrangler d1 execute DB --local --env demo --file /tmp/demo-seed.sql --yes
  pnpm --filter worker exec wrangler dev --env demo
  ```

## 接入指南

### API 版本（`/v1`）

M8 起每个 API 都有两个等价前缀：

- **`/v1`（正式）**：新接入、Web、`@trafficlab/sdk` 与 `@trafficlab/mcp` 默认使用。
- **`/api`（冻结别名）**：路径、响应、状态码与鉴权语义与 `/v1` 完全一致，供 0.2.0 之前的旧客户端继续使用，不新增能力。

```bash
curl -sS https://trafficlab.example.com/v1/health
# 与 https://trafficlab.example.com/api/health 等价
```

- Worker 在 `createApiApp()` 中组装一次路由，再同时挂到 `/v1` 与 `/api`，不存在两套实现。
- SDK 的 `apiPrefix` 默认 `/v1`；连接 0.2.0 之前的旧服务时显式传 `apiPrefix: "/api"`。
- MCP 的 `TRAFFICLAB_API_PREFIX` 默认 `/v1`；仅连接旧服务时设为 `/api`。
- 本文示例统一使用 `/v1`；把前缀换成 `/api` 也能得到相同结果。

### 账号与会话

角色仍为 `tenant_admin` / `experimenter` / `viewer` 三档，M8 补齐成员生命周期与自助能力：

- `member.invite` / `member.list` / `member.update` / `member.resetPassword` / `member.disable`（均 `tenant_admin`；写操作 `trustDefault: confirm`）。`member.update` 可改 `name`、`role`、`status`（`active` / `disabled`），禁用或降级**最后一个 active `tenant_admin`** 返回 `409 last_admin`；不能通过禁用自己绕过该守卫（返回 `400 cannot_disable_self`）。
- `account.changePassword`（session-only，入参 `current_password` + `new_password`，新密码至少 8 位）成功后当前用户所有旧会话失效，需要用新密码重新登录；页面在 `/settings/account`。
- 成员管理页 `/admin/members` 支持邀请、改角色、禁用 / 重新启用；last-admin 冲突会显示明确错误文案。
- **Token 归属**：`token.list` 默认只返回当前用户创建的 token；`tenant_admin` 传 `all: true` 可查看全部成员。`token.revoke` 只能吊销自己的 token，管理员例外。Token 页在 `/settings/tokens`（所有角色可见），旧 `/admin/tokens` 自动重定向；`token.create` / `token.revoke` 是 session-only，不出现在 MCP 工具列表。
- **会话吊销**：用户记录带 `sessionVersion`。自助改密、管理员重置密码与禁用账号都会递增版本，之前签发的 cookie 会话立即 401，不等 7 天 TTL；API token 不检查会话版本，仍按 token 自身状态生效。重新启用账号不会恢复已吊销的会话。
- **demo 守卫**：`member.update` 与 `account.changePassword` 对 demo 账号返回 `403 demo_guarded`，避免访客改共享演示密码或降级演示账号。

### 分桶规范

分桶的全部语义钉死在 [docs/bucketing-spec.md](docs/bucketing-spec.md)：`bucket = uint32(SHA-256(unit_id + ":" + layer_id + ":" + salt)[0..4]) % 10000`。本仓库的 Worker、`@trafficlab/sdk` 与第三方自建分流器共用同一份 [bucketing-vectors/v1.json](bucketing-vectors/v1.json)（100 组），任何实现差异都必须修复实现，不能修改 v1 向量。

**两级分配语义：层 → 实验 → 分组**

1. **层（Layer）** 是独立桶空间。`salt` 在创建层时生成并由同层所有实验共享，因此一个 unit 在某一层内只有一个桶；不同层的 `salt` 相互独立，同一 unit 在各层拥有正交的分桶身份，可以叠加。
2. **实验（Experiment）** 在层内声明互不重叠的 `[rangeStart, rangeEnd)` 区间。只有 `status = "running"` 的实验参与解析，一个桶至多命中一个实验；未被任何实验覆盖的桶是正常流量。
3. **分组（Variant）** 在实验区间内切连续、不重叠的 `[subStart, subEnd)` 子区间。命中分组返回 `variantKey` / `payload` / `isControl`；实验内未被分组覆盖的桶按实验的 `unallocated` 配置归入对照组（`control`）或视为不在实验中（`none`）。

**三种用法，同一口径**

- **Assignment API**：`POST /v1/actions/assignment.assign`，请求体 `{ "layer_id": "<layer-id>", "unit_ids": ["user-42"] }`，单批最多 500 个 unit；响应包含每个 unit 的 `bucket`、`experiment_id`、`variant_key`、`payload`、`is_control` 与 `config_version`。`assignment.config` 返回层的 `salt` 与 running 实验的区间/变体，供本地解析使用。
- **TypeScript SDK**：用 `initTrafficLab` 拉取一次 `assignment.config`，之后在进程内完成哈希与归属解析，每个分配请求零网络调用。
- **自建分流器**：按 [docs/bucketing-spec.md](docs/bucketing-spec.md) 实现，并用 [bucketing-vectors/v1.json](bucketing-vectors/v1.json) 做 100/100 校验；`salt` 原样参与拼接，不要生成、解析或规范化它。

### 分桶配置包（`assignment.export`）

需要把配置带到自己的服务或离线校验时，调用 `assignment.export`（任意已认证角色，`trustDefault: auto`，审计 `summary`）。它返回**一份自包含 JSON**，格式为 `trafficlab.bucketing-config/v1`：

```bash
curl -sS https://trafficlab.example.com/v1/actions/assignment.export \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{"layer_id":"<layer-id>"}'
```

- `layer`：层 id、名称与 `salt`；
- `algorithm`：`hash: "sha256"`、`separator: ":"`、`bucket_count: 10000`、`spec_version: "v1"`；
- `experiments`：该层 running 实验的区间与变体（与 `assignment.config` 同口径）；
- `test_vectors`：冻结的 100 条跨语言测试向量，可直接拿来自测自建分流器；
- `generated_at`：本次导出的 ISO 时间戳（内容随配置实时生成，不是静态文件）。

配置包**不含任何凭证**，因此 demo 账号也可以下载；Playground 页提供「下载配置包」入口。区间或 `salt` 变化后需要重新导出，包内没有版本轮询能力。

```bash
curl -sS https://trafficlab.example.com/v1/actions/assignment.assign \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{"layer_id":"<layer-id>","unit_ids":["user-42","user-43"]}'
```

### SDK（TypeScript）

包位于 `packages/sdk`，包名 `@trafficlab/sdk`，`dependencies` 为空；构建后输出 ESM 与 `.d.ts`。包已为 npm 发布就绪（`private` 已移除、`publishConfig.access = "public"`、`files` 只声明 `dist` 与 `LICENSE`）；M9 起 npm 发布改为维护者手动执行（`pnpm --filter @trafficlab/sdk publish`），tag 不再触发发布，也可以从 workspace 引用或直接使用 `dist/` 产物。SDK 默认走 `/v1`，连接 0.2.0 之前的旧服务时传 `apiPrefix: "/api"`。发布细节见 [packages/sdk/README.md](packages/sdk/README.md)。

```bash
pnpm --filter @trafficlab/sdk build   # 输出 packages/sdk/dist/
```

```ts
import { initTrafficLab } from "@trafficlab/sdk";

const trafficlab = initTrafficLab({
  baseUrl: "https://trafficlab.example.com",
  token: process.env.TRAFFICLAB_TOKEN!, // tl_...
  layerId: "<layer-id>",
});

// 启动时拉取 salt + running 实验配置。
await trafficlab.refreshConfig();

// 本地哈希 + 本地解析，无网络请求；不在实验中返回 null。
const assignment = await trafficlab.getAssignment("user-42");
if (assignment !== null) {
  console.log(assignment.bucket);      // 0..9999
  console.log(assignment.experimentId);
  console.log(assignment.variantKey);
  console.log(assignment.payload);
  console.log(assignment.isControl);
}

// 批量解析，保持输入顺序，未命中项为 null。
const batch = await trafficlab.getAssignments(["user-1", "user-2", "user-3"]);

// 上报事件：track 按 unitId 自动补 variant_id / config_version。
const tracked = await trafficlab.track([
  { experimentId: "<experiment-id>", event: "exposure", unitId: "user-42" },
  {
    experimentId: "<experiment-id>",
    event: "purchase",
    unitId: "user-42",
    props: { value: 128 },
  },
]);
console.log(tracked.accepted, tracked.invalid);

// 每 30 秒自动刷新配置；调用返回的函数停止轮询。
const stopPolling = trafficlab.startPolling(30_000);
```

`getAssignment` / `getAssignments` 在桶未命中任何 running 实验、`unallocated = "none"` 且无分组覆盖、或 `unallocated = "control"` 但没有对照分组时返回 `null`，调用方统一按「不在实验中」处理。未成功执行 `refreshConfig()` 就读取分配会抛 `config_not_loaded`；刷新失败（网络、非 2xx、超时、响应非法）不会覆盖上一份成功配置。

**事件上报（`track`）**

```ts
const result: TrackResult = await trafficlab.track([
  { experimentId: "<experiment-id>", event: "exposure", unitId: "user-42" },
]);
// → { accepted, invalid, invalid_samples }
```

- `unitId` 必填且非空：任一条缺失或为空串时，在发出请求前抛 `invalid_unit_id`（`event.ingest` 会拒绝缺少 `unit_id` 的行）。
- 命中本 layer 的 running 实验且归属实验与 `experimentId` 一致时，自动填入变体 key（`variant_id`）与该实验的当前 `config_version`；未命中或不一致时归属字段缺省，不会借用其它实验的变体。
- 空数组直接返回 `{ accepted: 0, invalid: 0, invalid_samples: [] }`，不发请求。服务端逐行容错的结果原样返回，调用方应检查 `invalid` 与 `invalid_samples`。
- 错误：未成功 `refreshConfig()` → `config_not_loaded`；非 2xx → `track_failed: HTTP <status>`；网络/超时 → `network_error`。请求超时与配置刷新共用 `timeoutMs`。
- v1 的 `track` 不暴露 `event_id` 与逐事件时间戳：同一批事件共用发送时的 `ts = Date.now()`。需要自定义 `ts` 或端到端幂等对账时，请直接调用 `event.ingest`。

**配置轮询（`startPolling`）**

`startPolling(intervalMs)` 每隔 `intervalMs` 毫秒自动调用一次 `refreshConfig()`，并返回停止函数。某一轮刷新失败不会 reject，也不会清空配置；上一轮尚未完成时跳过本轮，不会并发堆叠；再次调用会替换旧定时器，旧停止函数不会误停新定时器。

轮询建议：进程/服务启动时调用一次 `refreshConfig()`，之后用 `startPolling(30_000)`–`startPolling(60_000)` 自动刷新；每个 layer 复用一个客户端实例；刷新失败保留旧配置并继续服务，下一轮重试即可，不要因此拒绝业务流量；`token` 只应存在于服务端环境变量，不要打包进浏览器代码。

**一致性承诺**：SDK 是独立实现（不 import Worker 代码），但哈希、区间、`unallocated` 与 `null` 语义逐条对齐 [docs/bucketing-spec.md](docs/bucketing-spec.md)，并在测试中逐行校验 [bucketing-vectors/v1.json](bucketing-vectors/v1.json) 的 100 条向量。更多细节见 [packages/sdk/README.md](packages/sdk/README.md)。

### 事件上报

曝光（`exposure`）与业务指标事件都经同一入口上报。端点有两个等价写法：

- `POST /v1/events`（薄别名，`/api/events` 为冻结别名）
- `POST /v1/actions/event.ingest`（动作名）

两者走同一套认证、校验、权限与审计：Bearer API token 或浏览器会话均可，`tenant_admin` / `experimenter` / `viewer` 都可上报。单请求 1–500 个事件，有效行合并成一条 Queue 消息投递，**原始事件不落 D1**；Queue consumer 按 UTC 日聚合成 rollup，若需要原始流请配置 [Webhook 转发](#事件-webhook-转发)。

**事件字段**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `unit_id` | string | 是 | 分桶单元 id，例如 `user-42` |
| `experiment_id` | string | 是 | 实验 id；必须属于当前租户，否则该行记为 `unknown_experiment` |
| `variant_id` | string | 否 | **变体 key**（不是变体名称或数据库 id），即 assignment API 返回的 `variant_key` / SDK 返回的 `variantKey`。SDK 的 `track` 会自动填入；直接使用 assignment API 的接入方需自行把 camelCase 映射为事件负载的 snake_case 字段。缺省或与本实验变体不匹配时，消费端按分桶规范现算归属 |
| `config_version` | integer ≥ 0 | 否 | 上报时使用的配置版本；随事件透传，v1 的 rollup 不按版本切片 |
| `event_id` | string | 否 | 幂等键；携带时在 7 天去重窗口内同一 id 只计一次 |
| `event_name` | string | 是 | 事件名，例如 `exposure`、`click`、`purchase` |
| `ts` | integer > 0 | 是 | Unix **毫秒**时间戳；聚合日按 UTC 切分 |
| `props` | object | 否 | 自定义负载；`mean` 指标从中读取数值（默认 `props.value`） |

**`variant_id` / 归属语义**：显式 `variant_id` 命中本实验的变体 key 时直接采信（即使实验不是 `running`，例如已 `paused`，只要该 key 仍存在）；缺省或不匹配时，consumer 用 `hash(unit_id + ":" + layer_id + ":" + salt)` 对**当前 live 配置**现算归属，且只有 `status = "running"` 的实验参与现算。现算基于当前配置而非上报时的 `config_version`，配置漂移会造成归属偏差，因此建议上报方始终携带 assignment 返回的归属信息：SDK 的 `track` 会自动填 `variant_id` / `config_version`；直接使用 assignment API 的接入方应把 `variant_key` / `configVersion` 映射为事件负载的 snake_case 字段。

**`event_id` 去重与 at-most-once after claim**：携带 `event_id` 时，consumer 先用 `INSERT OR IGNORE ... RETURNING` 在 `event_dedup` 中「先到先得」地认领 id（按 chunk 分批执行），重复投递的同 id 事件会被跳过而不重复计数。认领发生在聚合之前且不随失败回滚：**已 claim 的 id 在 7 天去重窗口内不再聚合；未 claim 的 id 与无 `event_id` 的事件在 retry 时仍会被处理。** 若失败发生在分批认领中途，尚未 claim 的 chunk 在 retry 时仍可认领；若某条消息的 id 已全部 claim 后聚合写入失败，这些 id 在去重窗口内不会被补算，retry 也不会重新聚合它们（同一消息中未带 `event_id` 的事件仍会重算）。因此链路在「认领之后」是 at-most-once，而不是 at-least-once。需要更强投递保证时，请在业务侧以 `event_id` 做端到端对账，并对确认缺失的聚合用 `event.backfill` 补齐。未携带 `event_id` 的事件在极端重试场景下可能被重复计数（at-least-once）；去重窗口为 7 天，由 Cron 清理。

**行级容错**：单行校验失败不会让整个请求失败，只会计入 `invalid` 并最多回显 3 条 `invalid_samples`（`index` 为提交数组中的零基下标）。有效行照常入队。

```bash
curl -sS https://trafficlab.example.com/v1/events \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{
    "events": [
      {
        "unit_id": "user-42",
        "experiment_id": "<experiment-id>",
        "variant_id": "control",
        "config_version": 3,
        "event_id": "exposure-user-42-2026-12-05",
        "event_name": "exposure",
        "ts": 1796428800000,
        "props": { "page": "search" }
      },
      {
        "unit_id": "user-43",
        "experiment_id": "<experiment-id>",
        "event_name": "click",
        "ts": 1796428801000
      },
      { "event_name": "click", "ts": 1796428802000 }
    ]
  }'
```

响应（第 3 行缺 `unit_id`，被行级拒绝）：

```json
{
  "accepted": 2,
  "invalid": 1,
  "invalid_samples": [{ "index": 2, "reason": "missing_unit_id" }]
}
```

行级错误码：`invalid_event`、`missing_unit_id`、`missing_experiment_id`、`missing_event_name`、`invalid_ts`、`invalid_variant_id`、`invalid_config_version`、`invalid_event_id`、`invalid_props`、`unknown_experiment`、`message_too_large`（整条 Queue 消息超过 128 KiB，该批有效行全部计入 invalid 且不投递）。批次信封本身（空数组、超过 500 条、缺 `events`）返回 `400 invalid_params`；全无效批次返回 200、`accepted = 0`，且不投递 Queue。

### 聚合回传

接入方若已在自己的日志里算好聚合值，可用 `event.backfill` 回传，而不必重放原始事件。仅 `tenant_admin` / `experimenter` 可调用。单批 1–1000 行，`batch_id` 长度 1–64。

**请求信封**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `batch_id` | string（1–64） | 是 | 本批次的幂等标识；相同 `batch_id` 落在同一个 `source = "backfill:<batch_id>"` |
| `rows` | array（1–1000） | 是 | 行数组；逐行校验，单行失败不会拒绝整批 |

**行字段**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `experiment_id` | string | 是 | 当前租户下的实验 id，否则 `unknown_experiment` |
| `variant_key` | string（1–32） | 是 | 变体 key；自由字符串，允许回传已删除的历史变体，但需与报告中使用的 key 一致 |
| `metric_id` | string | 是 | 当前租户下的指标 id，否则 `unknown_metric` |
| `day` | string | 是 | UTC 日期 `YYYY-MM-DD`（会校验真实日历日） |
| `numerator` | number | 是 | 有限数值 |
| `denominator` | number | 是 | 有限数值 |
| `sum_squares` | number | 否 | `mean` 指标的数值行平方和 Σx²，用于 Welch t 显著性；缺省为 `0`（该行 `mean` 显著性不可检验，不会伪造方差） |

**覆盖写与 `written` 口径**：

- 同一 `batch_id` 重发是**覆盖写**（`ON CONFLICT DO UPDATE`，用新值替换旧值），因此「重算 → 用同一 `batch_id` 重发」是幂等的，不会双计。**覆盖只作用于本批实际提交的键**：若重算后某些 `(experiment, variant, metric, day)` 键消失，旧批次遗留的对应行不会被自动删除。
- 不同 `batch_id` 是不同的 `source`，报告层会**跨 source 求和**；对同一份数据换一个 `batch_id` 重发会重复计数。`event.ingest` 的实时聚合单独存于 `source = "ingest"`，与回传数据相加。
- 响应中的 `written` 是**去重后的 rollup 键数**，不是提交行数：同一批次内 `(experiment_id, variant_key, metric_id, day)` 完全相同的多行会合并，最后一行生效（末值覆盖），只计一次。
- `invalid` / `invalid_samples` 与事件上报同构（最多回显 3 条）。回传错误码：`invalid_row`、`missing_experiment_id`、`invalid_variant_key`、`missing_metric_id`、`invalid_day`、`invalid_numerator`、`invalid_denominator`、`invalid_sum_squares`、`unknown_experiment`、`unknown_metric`。

```bash
curl -sS https://trafficlab.example.com/v1/actions/event.backfill \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{
    "batch_id": "warehouse-2026-12-05",
    "rows": [
      {
        "experiment_id": "<experiment-id>",
        "variant_key": "control",
        "metric_id": "<metric-id>",
        "day": "2026-12-05",
        "numerator": 120,
        "denominator": 4000
      },
      {
        "experiment_id": "<experiment-id>",
        "variant_key": "treatment",
        "metric_id": "<metric-id>",
        "day": "2026-12-05",
        "numerator": 156,
        "denominator": 3980
      }
    ]
  }'
```

```json
{ "written": 2, "invalid": 0, "invalid_samples": [] }
```

### 指标口径

指标（Metric）是租户级可复用的定义，挂载到实验后才参与聚合。Web 端在「指标库」（`/metrics`）维护定义，在实验详情页挂载；也可直接调用 `metric.*` 动作。三种聚合口径：

| `aggregation` | 分子 | 分母 | 典型用途 |
| --- | --- | --- | --- |
| `rate` | `event_name` 的事件计数 | `denominator_event` 的事件计数（默认 `exposure`） | 点击率、转化率等事件比例 |
| `count` | `event_name` 的事件计数 | `denominator_event` 的事件计数（默认 `exposure`） | 人均次数 = count / 曝光计数 |
| `mean` | `event_name` 且 `props[value_path]`（默认 `value`）为数值的取值之和 | 参与求和的数值事件行数 | 客单价、时长等连续值均值 |

> **count v1 近似声明**：`count` 的分母使用 `exposure` **事件计数**近似「曝光 unit 数」。同一 unit 在同一天多次曝光会重复进入分母，因此 `count / denominator` 是近似的「人均次数」；按 unit 去重的精确口径在 backlog，v1 不提供。`rate` 的分子分母都是事件计数，不受该近似影响。

补充语义：

- 聚合在 Queue consumer 内按事件时间写入 `rollups`，键为 `(experiment, variant_key, metric, day, source)`，日边界固定 UTC；`ingest` 行累加，`backfill` 行覆盖，报告层跨 source 求和。
- `rate` / `count` 对每个事件检查 `event_name` 与 `denominator_event`，分别给分子、分母加 1（同一事件可以同时命中两者）；`mean` 只累计数值行，缺失或非数值（含字符串数字）的行被忽略。
- **方差累加（M4 起）**：`mean` 在 `rollups.sum_squares` 中与分子同步累加 `x²`，报告层据此用**无偏样本方差** `s² = (Σx² − n·mean²) / (n − 1)` 做 Welch t 检验；M4 之前写入的旧 rollup 行该列为 `0`。只要某变体的 `mean` 数据中混有这类旧行（`sum_squares = 0` 且分子非 0），该变体参与的比较就一律报告为 `null`（不可检验）——混合新旧行会低估方差、伪造显著性；需重新聚合，或用 `event.backfill` 补录 `sum_squares` 后才可用。
- `denominator_event` 与 `value_path` 建指标时可覆盖，分别默认 `exposure` 与 `props.value`；事件映射字段（`event_name` / `aggregation` / `denominator_event` / `value_path`）创建后不可修改——`metric.update` 只允许改名称、方向与 guardrail，避免静默改变已有 rollup 的含义。
- 实验一旦挂载指标就恰好有一个主指标：首个挂载自动成为主指标，之后 `metric.attach` 可显式提升并原子降级旧主指标；直接 detach 主指标返回 `409 primary_detach_blocked`。指标被实验挂载或已有历史 rollup 时不可删除（`409 metric_in_use`）。
- `direction` 为 `higher_better` / `lower_better`，`is_guardrail` 标记护栏指标；从 M4 起两者参与报告中的 guardrail 判定与建议结论（见「[统计报告](#统计报告)」）。
- 指标值写入 rollup 后即可被报告消费：`report.get` 实时读取，`report.refresh` / Cron 写入快照；数据从接入当天起持续累积，没有单独的「开启报告」步骤。

### 统计报告

M4 起，实验详情页的「统计报告」区由 `report.get` **实时**计算并展示；实验列表页的告警徽标读取最近一次报告快照。实时报告与快照刷新共用唯一的计算入口 `computeReport`，不存在两套口径。

#### 报告口径

| `aggregation` | 显著性方法 | 说明 |
| --- | --- | --- |
| `rate` | 双侧两比例 z 检验（pooled SE） | 比例型指标，合法值在 `[0, 1]`；以 `is_control` 变体为基准，`p < 0.05` 记为显著。值 > 1 或 pooled SE ≤ 0（如两端都在 0% / 100%）时不可检验 → `p = null` |
| `count` | 双侧 Poisson 率检验：`z = (v1 − v2) / sqrt(v1/n1 + v2/n2)` | 次数 / 曝光（人均次数）**可以大于 1**，按 Poisson 方差 `v/n` 比较；以对照组为基准，`p < 0.05` 记为显著 |
| `mean` | Welch t 检验（Welch–Satterthwaite 自由度） | 方差用**无偏样本方差** `s² = (Σx² − n·mean²) / (n − 1)`；`n < 2`、方差非正，或任一变体混有存量 `sum_squares = 0` 且分子非 0 的行时 p 值为 `null`（不可检验），**不会**伪造统计量 |

- 显著阈值统一为双侧 `p < 0.05`。任一分母为 0 → `value = null`、显著性 `null`；对照组是基准，不与自身比较，`uplift_abs` / `uplift_rel` / `p_value` 均为 `null`、`significant = false`。
- `mean` 的 `sum_squares` 从 M4 起由 Queue consumer 在聚合时同步累加（见「指标口径」）；M4 之前写入的旧 rollup 行该列为 `0`。若某变体的 `mean` 数据混有这类旧行，该指标一律视为不可检验（`p = null`），不会用被低估的方差伪造显著性；需重新聚合或用 `event.backfill` 补录 `sum_squares` 后才可检验。
- `rate` 的分子与分母都应是事件计数，合法比例在 `[0, 1]`；出现 > 1（或 pooled SE ≤ 0）说明口径不一致，报告将其视为不可检验（`p = null`），不输出误导性的“不显著”。`count` 不受此限：它按 Poisson 率比较，值可以大于 1。
- `count` 的分母仍是 `exposure` **事件计数**的 v1 近似（见「指标口径」的 count v1 近似声明），报告中的 uplift 与显著性也继承该近似，不是按 unit 去重的精确人均值。
- rollup 键不含 `config_version`，**v1 不按配置版本切片**。报告只标注当前 `config_version`（该实验最大的配置版本），跨版本的数据合并计算；需要逐版本对比时请按版本拆分实验，或参考版本历史时间戳人工解读。

**SRM（Sample Ratio Mismatch）**

- **观测值** = 各变体的曝光计数，取自**单个规范的 exposure 指标**：实验挂载的指标中第一个（按挂载时间，`metric_id` 破同秒并列）`aggregation` 为 `rate` / `count` 且 `denominator_event` 为 `exposure`（省略该字段或显式写 `"exposure"` 等价）的指标分母。挂载多个 exposure 指标时只计一次，不会按挂载数重复累加。
- **期望份额** = 变体子区间长度在实验区间内归一化。`unallocated = "control"` 时未覆盖段并入对照组；`unallocated = "none"` 时未覆盖段不计入，只对已覆盖变体归一。零宽变体不参与 SRM。
- 卡方检验，`df = 参与变体数 − 1`；`p < 0.05` → `breached: true`。没有满足条件的 exposure 指标（或没有任何曝光观测）时 `available: false`，不产生 SRM 告警。

**Guardrail 判定**

`is_guardrail` 指标在某非对照变体上**同时**满足以下条件才记为 `breached: true`：

1. p 值存在且 `< 0.05`（两侧检验）；
2. 方向违背：`higher_better` 显著下降，或 `lower_better` 显著上升。

值相等、分母为 0、或不可检验时都不算 breach。v1 的 guardrail 只产生告警与报告结论，**不会自动暂停实验**。

**建议结论（固定优先级）**

| 优先级 | 条件 | `type` | 文案 |
| --- | --- | --- | --- |
| 1 | SRM breached | `investigate` | 数据异常：分流比例与期望不符，建议排查分流与埋点 |
| 2 | 任一 guardrail breached | `rollback` | 护栏指标 `<name>` 显著恶化，建议回滚 |
| 3 | 存在非对照变体主指标显著更优（p<0.05 且方向 better），且无 guardrail breach | `rollout` | 变体 `<key>` 主指标显著优于对照（uplift rel x%），建议放量；`variant_key` 取相对 uplift 最大者 |
| 4 | 主指标所有非对照变体都显著更差 | `rollback` | 主指标显著恶化，建议回滚 |
| 5 | 其余 | `extend` | 证据不足，建议延长实验/继续观察 |

建议结论只是「建议」，不会自动执行状态变更；最终的 `rollout` / `rollback` / `extend` 决策仍由 `experiment.conclude` 记录。

#### report.get 响应示例

`report.get` 对所有已认证角色开放，入参 `{ experiment_id }`。实验不存在或跨租户返回 `404 not_found`，未挂载指标返回 `400 no_metrics`。

```bash
curl -sS https://trafficlab.example.com/v1/actions/report.get \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{"experiment_id":"<experiment-id>"}'
```

```json
{
  "experiment_id": "exp_checkout_20261201",
  "status": "running",
  "config_version": 3,
  "day_range": { "start": "2026-12-01", "end": "2026-12-05" },
  "primary_metric_id": "metric_checkout_rate",
  "variants": [
    {
      "key": "control",
      "name": "对照",
      "is_control": true,
      "metrics": [
        {
          "metric_id": "metric_checkout_rate",
          "name": "下单转化率",
          "aggregation": "rate",
          "direction": "higher_better",
          "is_guardrail": false,
          "is_primary": true,
          "value": 0.1,
          "numerator": 100,
          "denominator": 1000,
          "uplift_abs": null,
          "uplift_rel": null,
          "p_value": null,
          "significant": false
        }
      ]
    },
    {
      "key": "treatment",
      "name": "实验组",
      "is_control": false,
      "metrics": [
        {
          "metric_id": "metric_checkout_rate",
          "name": "下单转化率",
          "aggregation": "rate",
          "direction": "higher_better",
          "is_guardrail": false,
          "is_primary": true,
          "value": 0.12,
          "numerator": 120,
          "denominator": 1000,
          "uplift_abs": 0.02,
          "uplift_rel": 0.2,
          "p_value": 0.1529,
          "significant": false
        }
      ]
    }
  ],
  "srm": {
    "available": true,
    "chi2": 0,
    "df": 1,
    "p": 1,
    "breached": false,
    "expected": [
      { "variant_key": "control", "share": 0.5 },
      { "variant_key": "treatment", "share": 0.5 }
    ],
    "observed": [
      { "variant_key": "control", "count": 1000 },
      { "variant_key": "treatment", "count": 1000 }
    ]
  },
  "guardrails": [],
  "alerts": [],
  "suggested_conclusion": {
    "type": "extend",
    "text": "证据不足，建议延长实验/继续观察"
  },
  "computed_at": "2026-12-05T08:00:00.000Z"
}
```

- `variants[].metrics[]` 覆盖实验挂载的**全部**指标（主指标与 guardrail 都在内）；零流量变体也会以 `denominator = 0`、`value = null` 出现。
- `guardrails[]` 每个元素对应「一个 guardrail 指标 × 一个非对照变体」，字段为 `metric_id`、`name`、`variant_key`、`direction`、`control_value`、`variant_value`、`p_value`、`breached`。
- `alerts[]` 是紧凑告警列表：SRM 异常为 `{ "type": "srm_breached", "text": "分流比例与期望不符" }`；guardrail 为 `{ "type": "guardrail_breached", "text": "...", "metric_id": "...", "variant_key": "..." }`。同一份 `alerts` 会写入快照，供列表页徽标使用。
- `computed_at` 是本次实时计算的 ISO 时间戳。

#### 维度切片（Phase 1 起）

Phase 1 新增**增量**测量表 `dimension_sets` 与 `rollup_facts`，由事件入库与回填双写维度事实；**整体报告仍只读 `rollups`**，`report.get` 口径不变。`report.slices` 按四个启用维度计算逐切片报告：`device`、`market`、`category_l1`、`intent_type`；实验详情页的 Slice explorer 以维度切换展示。

- 每个切片独立计算各变体的 `n`、指标 uplift 与 95% 置信区间，并单独做切片级 SRM；`status` 为 `ok` / `insufficient_data` / `srm_breached`。
- 数据质量徽标展示**缺失维度率**与**覆盖率**；Phase 1 内 `coverage` 恒为 `unknown`（原因 `context_sampling_not_configured`），**不会**写成 `0`。
- 明确限制：切片 `n` 与 SRM 依赖一个已挂载、以 `exposure` 为分母的 rate/count 曝光指标；只有 mean 指标而没有曝光观测的实验，在 Phase 3 的 unit facts 到位前会显示 `no_data`。回填（backfill）数据只有整体 `__all__` 口径，**不进入切片**，也不计入缺失率（以 `backfill_facts_excluded` 计数呈现）；切片 `n` 基于曝光**观测次数**，不是去重 unit 数（R6）。`query_set` / `frequency` 维度属于 Phase 2；unit 级 SRM、CUPED 与 cluster-robust 标准误属于 Phase 3。

#### 刷新机制

报告采用「实时 + 快照」双轨：

- **实时（权威）**：`report.get` 每次请求都直接读 rollup 现算，不读快照，因此打开/刷新页面就能看到最新数据；也没有「必须先刷新」的前置条件。
- **快照（列表徽标）**：`report.refresh` 与 Cron 共用 `refreshReportSnapshot`，把完整 `ReportPayload` 和紧凑 `alerts` 写入 `report_snapshots`。`experiment.list` 的告警徽标只读快照，所以两次刷新之间最多滞后一个 Cron 周期（约 30 分钟）；需要最新结论时以 `report.get` 为准。
- **Cron**：`wrangler.toml` 的 `"13,43 * * * *"` 每 30 分钟触发 `packages/worker/src/cron/report-refresh.ts`，为**所有租户**的 `running` 实验刷新快照；单个实验失败只记录日志、不影响其余实验。`paused` / `concluded` / `archived` 实验不会被 Cron 刷新，其快照停留在最后一次 running 状态，除非手动刷新。
- **手动刷新**：实验详情页报告区的「刷新报告」按钮先调用 `report.refresh`（带 `experiment_id`），成功后重新拉取 `report.get`。仅 `tenant_admin` / `experimenter` 可调用；无挂载指标时按钮禁用。
- **刷新范围**：`report.refresh` 带 `experiment_id` 时只刷新该实验（允许任意状态，便于手动补算），返回 `{ "refreshed": 1, "failed": 0 }`；不带 `experiment_id` 时刷新本租户全部 running 实验，返回批量计数 `{ "refreshed": N, "failed": M }`。未知/跨租户 id 返回 `404 not_found`。
- **快照保留（v1）**：每个实验只保留**最新一条**快照（同一 D1 batch 内先删后插），没有历史快照列表；历史留存进 backlog。

#### 信任策略

信任策略按动作配置 `auto` / `confirm`：`auto` 可直接执行，`confirm` 表示必须由人类在已登录的浏览器会话中执行。每个动作注册时声明内建 `trustDefault`；租户可在 `/trust` 页（`trust.get` / `trust.set`）覆盖，覆盖优先于内建默认。**M6 起全量强制执行，不再只是元数据。**

**执行语义**

- `dispatchAction` 在权限检查之后、handler 之前执行信任门禁。只有 **Bearer API token** 身份会命中：token 调用的生效模式为 `confirm` 时返回 `403 trust_requires_human`；cookie 会话（人类）不受信任门禁影响，仍只受角色权限约束。
- 判定规则：租户覆盖优先，否则动作内建默认。写入后立即对未来请求生效；`trust.set` 的 `mode` 只能是 `auto` / `confirm`，`action` 必须是动作目录中已注册的动作名，未知动作返回 `400 invalid_params`，不会写入无效策略。
- `trust.set` 自身默认 `confirm`：token 不能放宽约束自己的门禁。若租户确实要允许 Agent/自动化管理信任策略，需先由 `tenant_admin` 在浏览器会话中把 `trust.set` 设为 `auto`，之后 token 才能修改其他动作。
- `report.refresh` 的 `confirm` 同时影响 Cron：Cron 会跳过该租户的定时快照刷新。实时 `report.get` 不受影响，界面中的手动刷新由人类会话执行。

**默认值**

| 模式 | 动作 |
| --- | --- |
| `auto` | `assignment.config`、`assignment.assign`、`event.ingest`、`event.backfill`、`event.getWebhook`、`layer.list` / `layer.get`、`experiment.list` / `experiment.get`、`metric.list` / `metric.get`、`link.list` / `link.get` / `link.test`、`member.list`、`report.get` / `report.refresh` / `report.export`、`ops.summary`、`trust.get`、`token.list` |
| `confirm` | `layer.create` / `layer.delete`、`experiment.create` / `experiment.update` / `experiment.delete` / `experiment.start` / `experiment.pause` / `experiment.resume` / `experiment.conclude` / `experiment.archive`、`metric.create` / `metric.update` / `metric.delete` / `metric.attach` / `metric.detach`、`event.setWebhook`、`link.create` / `link.update` / `link.delete`、`experiment.qj.configure` / `experiment.sb.configure`、`link.qjLaunch` / `link.qjFail`、`member.invite` / `member.resetPassword` / `member.disable`、`token.create` / `token.revoke`、`trust.set` |

```bash
# 任意已认证成员读取信任映射（auto，token 也可调用）
curl -sS https://trafficlab.example.com/v1/actions/trust.get \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" -d '{}'
# → { "policies": { "report.refresh": "auto", "assignment.assign": "auto", "experiment.conclude": "confirm", ... } }

# 仅 tenant_admin；trust.set 默认 confirm，浏览器会话可直接执行
curl -sS https://trafficlab.example.com/v1/actions/trust.set \
  -H "Cookie: tl_session=<session>" \
  -H "Content-Type: application/json" \
  -d '{"action":"report.refresh","mode":"confirm"}'
# → { "ok": true }

# 未放宽 trust.set 时，token 身份会被门禁拒绝：
# → 403 { "error": "trust_requires_human" }
```

`trust.get` 返回固定的公共默认集合（`report.refresh`、`assignment.assign`、`experiment.conclude` / `experiment.start` / `experiment.pause` / `experiment.resume` / `experiment.archive`）与租户覆盖的合并结果，不展开目录中的全部动作。要查看任意动作在当前租户的最终模式，读取 `GET /v1/actions-catalog` 的 `trustDefault` 与 `requiresHuman`（`/trust` 页即同时读取两者）；`trust.set` 可为任意已注册动作写入覆盖。

### 报告导出

`report.export` 把实验的**实时**报告导出为 CSV 或 JSON，数据与实验详情页 / `report.get` 完全同源（共用同一 `loadLiveReport` → `computeReport` 路径，不读快照），因此导出数字不会与页面漂移。任意已认证角色（`tenant_admin` / `experimenter` / `viewer`）可调用；`trustDefault = "auto"`，审计记录 `report.export`（`summary`）。

**入参**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `experiment_id` | string | 是 | 当前租户下的实验 id |
| `format` | `"csv"` \| `"json"` | 是 | 输出格式；其他值返回 `400 invalid_params` |

**响应形状**

- `format: "json"`：原样返回 `report.get` 载荷，包括 `qj` / `sb` 姐妹项目联动区块。
- `format: "csv"`：返回 `{ "csv": "<CSV 文本>" }`。
- 未知或跨租户实验 → `404 not_found`；未挂载任何指标 → `400 no_metrics`（均与 `report.get` 相同）。

```bash
curl -sS https://trafficlab.example.com/v1/actions/report.export \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{"experiment_id":"<experiment-id>","format":"csv"}'
# → { "csv": "<CSV 文本>" }
```

**CSV 约定**

- 列头钉死为：

  `experiment_id,variant_key,is_control,metric_id,metric_name,aggregation,value,numerator,denominator,uplift_abs,uplift_rel,p_value,significant`

- 每行一个 `variant × metric`，顺序与报告一致；`null` 输出空单元格，布尔输出 `true` / `false`，数值原样输出（包括负的 uplift / p 值）。
- 数据行之后追加两条以 `#` 开头的注释行，分别记录 SRM 与建议结论：

  ```text
  # srm: available=true breached=false chi2=0 df=1 p=1
  # conclusion: type=rollout variant_key=treatment text=变体 treatment 主指标显著优于对照（uplift rel 20%），建议放量
  ```

  `extend` 等没有变体的结论不输出 `variant_key` 字段。CSV **不包含** `qj` / `sb` 列；需要这些区块时请导出 JSON。
- **CSV 注入安全**：文本单元格若以 `=`、`+`、`-`、`@` 开头，会先加 `'` 前缀（例如指标名 `=SUM(A1)` 导出为 `'=SUM(A1)`），避免被电子表格当公式执行；数值单元格不会加前缀，保证与 JSON 数值一致。RFC 4180 引号只完整作用于**数据行单元格**；`#` 元行是注释而非逐字段记录，只对 `key=value` 中的值加引号。
- **换行与编码**：CSV 使用 LF（`\n`）换行并以一个换行结尾，**不写 UTF-8 BOM**。Excel 直接双击可能把中文显示为乱码，请用「数据 → 从文本 / CSV 导入」并选择 UTF-8，或直接使用 JSON。
- Web UI 的「下载 CSV / 下载 JSON」分别保存为 `report-<experiment-id>.csv` / `report-<experiment-id>.json`（`text/csv;charset=utf-8` / `application/json;charset=utf-8`）；实验没有挂载指标时按钮禁用。

### 租户数据导出

需要整租户备份或迁出 D1 时，`tenant_admin` 可下载一个 tar.gz 全量快照（M8 新增）：

```bash
curl -sS https://trafficlab.example.com/v1/tenant/export \
  -H "Authorization: Bearer tl_..." \
  -o trafficlab-export.tar.gz
```

- **权限**：仅 `tenant_admin`；浏览器会话或 admin Bearer token 均可。非管理员 `403`，跨租户无入口；demo 账号返回 `403 demo_guarded`，避免公开演示被批量拖库。运营概览页提供「导出全部数据」按钮（只对 admin 显示）。
- **内容**：`manifest.json` + 每个实体一个 `jsonl/<entity>.jsonl`。实体覆盖 tenants、users、memberships、api_tokens、audit_logs、layers、experiments、variants、config_versions、metric_definitions、experiment_metrics、rollups、report_snapshots、trust_policies、experiment_links、variant_qj_data、qj_rounds、link_configs 与 event_webhooks。
- **凭证永不出包**：不包含 `users.password_hash`、`api_tokens.token_hash`、`link_configs.token_ciphertext`、`event_webhooks.url`；`link_configs.endpoint` 只保留 `scheme://host/path`（去掉 userinfo、query、fragment），`event_webhooks` 只输出 `{ tenant_id, has_webhook: true }`。`manifest.credentials` 固定为 `"excluded"`，`manifest.redactions` 列出被移除的字段。
- **上限与审计**：按未压缩 tar 计算 20MB 上限（gzip 之前），超限返回 `413 export_too_large`；成功写 `tenant.export` 审计（`summary`，含各实体行数）。审计行在归档构建之后写入，因此不在本次包内，manifest 计数也不含它。
- `manifest.format` 为 `trafficlab.tenant-export/v1`，包含导出时间、租户 id / 名称、实体计数与 `notes`；JSONL 使用 snake_case 字段，时间戳为 ISO 字符串。导出包按敏感数据保管，不要提交到仓库或公开渠道。

### 运营概览

`/overview`（侧边栏「运营概览」）与 `ops.summary` 提供租户级只读总览。任意已认证角色可调用，入参 `{}`，`trustDefault = "auto"`，审计 `ops.summary`（`summary`）：

```bash
curl -sS https://trafficlab.example.com/v1/actions/ops.summary \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" -d '{}'
```

```json
{
  "experiments": {
    "total": 3,
    "by_status": {
      "draft": 1,
      "running": 1,
      "paused": 0,
      "concluded": 1,
      "archived": 0
    }
  },
  "layers": { "total": 2 },
  "events_today": { "accepted": 18200 },
  "alerts": { "active": 0 },
  "recent_conclusions": [
    {
      "experiment_id": "exp_checkout_20261201",
      "name": "结算页改版",
      "concluded_at": "2026-12-05T08:00:00.000Z",
      "decision": {
        "type": "rollout",
        "variant_key": "treatment",
        "reason": "主指标显著提升，护栏无恶化"
      }
    }
  ]
}
```

- `by_status` 固定包含全部 5 个状态（`draft` / `running` / `paused` / `concluded` / `archived`），无数据补 `0`。
- `events_today.accepted` 是**近似口径**：当前 UTC 日所有 rollup 的 `numerator + denominator` 之和，不是唯一原始事件数（原始事件不落 D1），也不是只统计 exposure。
- `alerts.active` 统计最新报告快照中 `alerts` 非空的实验数，因此与列表徽标一样受快照刷新节奏影响。
- `recent_conclusions` 取 `concluded` / `archived` 且带结论的实验，最多 10 条，按结论时间倒序；时间取记录 `concluded` 的 config version 的 `createdAt`，决策载荷来自该 version 的快照。`extend` 决策没有 `variant_key`。

### QueryJudge 联动

M5 起可以把实验各变体送进 QueryJudge 做逐变体相关性测评：TrafficLab 负责建轮次、导入数据、启动与追踪，QueryJudge 负责评分；轮次完结后 `report.get` 返回该实验最新一批的 NDCG@10，实验详情页联动区按变体展示。全流程的 API 可用性已由 [spike A](docs/spikes/2026-12-06-spike-a-queryjudge-driveability.md) 实测验证。

#### 1. 连接配置

在「连接设置」页（`/links`）新建 `queryjudge` 连接，或调用 `link.create`（仅 `tenant_admin` 可写）：

```bash
curl -sS https://trafficlab.example.com/v1/actions/link.create \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{"type":"queryjudge","name":"QJ 生产","endpoint":"https://queryjudge.example.com","token":"<qj-token>"}'
# → { "id": "...", "type": "queryjudge", "name": "QJ 生产", "endpoint": "https://queryjudge.example.com", "has_token": true }
```

- `endpoint` 是 QueryJudge 实例根地址；`link.test` 会请求 `GET {endpoint}/api/auth/me` 验证 token。
- `token` 写入后只以密文落库：`link.list` / `link.get` / `link.create` 只返回 `has_token`，不会回显 token 或密文。可先省略 token 创建连接，之后用 `link.update` 覆盖（省略或置空 token 会保留旧密文，已存 token 不能清除，只能覆盖）。
- 对存在的连接，`link.test` 的探测结果以 HTTP 200 返回：`{ "ok": true, "status": 200 }` 或 `{ "ok": false, "error": { "code", "message" } }`；`code` 为 `no_token` / `unauthorized` / `http_error` / `network_error`，消息已脱敏，不含 token。无 token 的连接固定返回 HTTP 200 的 `{ "ok": false, "error": { "code": "no_token" } }`；**带 token 的连接**在缺少 `CREDENTIAL_KEY` 时返回 `503 encryption_not_configured`。连接 id 不存在返回 `404 not_found`，密钥与密文不匹配等内部错误返回不含明文的通用 `500`。
- **信任边界**：`link.test` 与发起测评都会把 token 发往连接配置的 `endpoint`；该 endpoint 就是信任边界，只应配置可信的 QueryJudge / CaseLoop 实例。
- 读取（`link.list` / `link.get`）对 `tenant_admin` 与 `experimenter` 开放；创建、修改、删除、测试仅 `tenant_admin`。QJ 连接被实验绑定引用时删除返回 `409 link_in_use`。

#### 2. 数据契约

一次测评由**一份共享查询集 + 每个变体一份结果集**组成，两者都以 CSV 文本提交，TrafficLab 原样转给 QueryJudge 的导入端点：

| 数据 | 固定表头 | 说明 |
| --- | --- | --- |
| 共享查询集 `queries_csv` | `text,category,query_type,frequency` | 所有变体共用同一份查询，每次发起测评只导入一次到项目查询库（QJ 对库内已有内容去重） |
| 变体结果集 `results_csv` | `query,product_id,title,category,image_url,price,rank,attrs` | 每个变体一份带名次的商品结果；`query` 对应共享查询集的 `text` |

在实验详情页「姐妹项目联动」区填写并启用，或调用 `experiment.qj.configure`（`tenant_admin` / `experimenter`）：

```bash
curl -sS https://trafficlab.example.com/v1/actions/experiment.qj.configure \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{
    "experiment_id": "<experiment-id>",
    "enabled": true,
    "queries_csv": "text,category,query_type,frequency\n蓝牙耳机,数码,head,100",
    "variant_data": [
      { "variant_key": "control",   "results_csv": "query,product_id,title,category,image_url,price,rank,attrs\n蓝牙耳机,p1,..." },
      { "variant_key": "treatment", "results_csv": "query,product_id,title,category,image_url,price,rank,attrs\n蓝牙耳机,p2,..." }
    ]
  }'
# → { "ok": true }
```

- 启用时 `queries_csv` 必填，`variant_data` 必须覆盖实验的**每一个**变体；`variant_key` 必须属于本实验且不可重复，否则整次调用 `400 invalid_params`（不会部分写入）。
- 停用时可省略 `queries_csv` / `variant_data`；停用只在数据库中保留已存 CSV，但 v1 没有读取回填（见下条），再次启用仍需重新提交 `queries_csv` 与全部变体的 `variant_data`。
- **不回读**：v1 没有读取已存 CSV 的动作。再次启用并保存时需要重新填写查询集与全部变体结果，UI 会明确提示。
- **link 绑定语义**：启用时若实验尚未绑定 QJ 连接，自动绑定本租户**最早创建**（按 `created_at`、`id` 排序）的 `queryjudge` 连接；没有 QJ 连接时保存仍成功但 `linkId = null`，由发起测评的守卫兜底（`409 qj_not_configured`）。停用会释放绑定，再次启用重新按最早连接绑定；已绑定的实验会保留当前连接，不会因为租户新增连接而改绑。多连接场景 v1 没有选择器。

#### 3. 发起测评（`link.qjLaunch`）

点击实验详情页的「发起测评」，或调用 `link.qjLaunch`（`tenant_admin` / `experimenter`），入参只有 `experiment_id`：

```bash
curl -sS https://trafficlab.example.com/v1/actions/link.qjLaunch \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{"experiment_id":"<experiment-id>"}'
```

```json
{
  "batch": 1,
  "rounds": [
    { "variant_key": "control",   "round_id": "round-...", "status": "rating" },
    { "variant_key": "treatment", "round_id": "round-...", "status": "rating" }
  ]
}
```

守卫与编排语义：

- 实验必须是 `running` 或 `paused`，否则 `409 invalid_status`。
- 必须已启用 QJ 联动、已绑定有 token 的连接、且每个变体都有非空结果集，否则 `409 qj_not_configured`。
- 已有非终态追踪行（`creating` / `rating`）时返回 `409 launch_in_progress`，不会重复建轮次。
- **强制失败逃生口（`link.qjFail`）**：QJ 长停机、凭据丢失等导致追踪行长期卡在非终态时，`tenant_admin` / `experimenter` 可调用 `link.qjFail`（入参 `{ "experiment_id": "..." }`）把该实验全部 `creating` / `rating` 行置为 `failed`（`error = operator_force_fail`），恢复后续 launch。终态行（`done` / `failed`）不受影响，重复调用返回 `{ "failed": 0 }`。**仅在确认没有 `link.qjLaunch` 在途时使用**：它与正在执行的 launch 存在窄竞态，可能把刚写入的 `rating` 行判为失败。
- `batch = 该实验历史最大 batch + 1`。共享查询集在循环前导入一次，随后每个变体建一个 QJ 轮次（名称形如 `<实验名> · <variant_key> · batch <n>`）、导入该变体的结果集并启动轮次。
- **共享查询集每次发起只导入一次**（建任何轮次之前）。只有导入数为 0 且无重复命中（`imported=0` 且 `duplicates=0`），或 `skipped` / `invalid` 非零时才视为失败，返回 `502 qj_error`，不会留下半截批次；QJ 对库内已有内容去重，重复发起返回 `{imported:0, duplicates:N}` 属正常。
- **单个变体失败不会中止整批**：该变体的追踪行标记为 `failed` 并记录错误摘要，其余变体继续。结果集导入返回的 `pairs_created=0`、`queries_unmatched` 非零或 `invalid_rows`（兼容旧键 `queries_invalid` / `invalid`）非零会视为该变体失败并把计数写进摘要，避免静默跑出残缺轮次。
- 在建任何追踪行之前失败（例如 QJ 没有可用项目或 enabled LLM config）返回 `502 qj_error`，不会留下半截批次。
- QueryJudge 没有删除轮次的 API，因此 TrafficLab 只标记不删除：失败的远端轮次会留在 QJ，重新发起会产生新的 batch。

> **llm_panel 前置条件（spike A 结论）**：轮次以 `llm_panel` 模式创建，QJ 实例必须配置**真实可用的 LLM provider**。若 LLM config 指向不可用的装饰端点，LLM 任务会全部失败，轮次停在 `rating` 无法完结；此时可在 QJ 侧调用 `POST /api/rounds/:id/annotate/fallback` 把失败 pair 降级为人工双盲评分后完结。TrafficLab v1 自动使用 QJ 的第一个项目与最多两个 enabled LLM config，不提供项目/config 选择器。

#### 4. 轮次完结与指标拉取

TrafficLab 不在请求线程里等待评分，而是由 Cron `23,53 * * * *` 每 30 分钟同步（见「部署 · [资源清单](#资源清单)」中的 Cron 说明）：

- `GET /api/rounds/:id/progress` 返回 `done` → 再拉 `GET /api/rounds/:id/metrics`，把完整 metrics 落到追踪行并把状态改为 `done`。
- 仍为 `rating` → 确认追踪行为 `rating`（覆盖 `creating`）并清除临时错误。
- 轮次被删除（404）→ 追踪行标记 `failed`，不会楔死后续发起。
- 网络错误或返回非法 JSON → 追踪行保持原状态，错误摘要写入 `error`（连续失败会保留上一次摘要），下个周期重试；连续 3 次网络错误视为 QJ 整体不可达，中止本轮剩余轮询。
- `creating` 超过 15 分钟仍没有 `qjRoundId` 的孤儿行标记 `failed`。
- **凭据与停用语义**：解析 token 失败（例如轮换 `CREDENTIAL_KEY` 后旧密文无法解密）不会把追踪行判死——行保持非终态并写入 `sync_error` 摘要，密钥恢复后下一轮自动续跑（`launch_in_progress` 守卫在此期间保持拦截是预期的 fail-safe）。用户主动停用 QJ（实验的 `linkId` 置空）则把在途行标记 `failed`，作为明确的终态意图。

`report.get` 会附带 `qj` 区块（未启用或没有联动行时为 `null`），只展示**最新 batch**：

```json
"qj": {
  "enabled": true,
  "batch": 1,
  "variants": [
    { "variant_key": "control",   "round_status": "done",   "ndcg": { "10": 0.4821 }, "error": null },
    { "variant_key": "treatment", "round_status": "rating", "ndcg": { "10": null },   "error": null }
  ]
}
```

`round_status` 为 `creating` / `rating` / `done` / `failed`；`ndcg` v1 只暴露 `"10"`（NDCG@10，缺失或未完结为 `null`）；`error` 是该轮次最近一次失败或同步错误摘要。已启用但尚未发起过测评时，区块为 `{ "enabled": true, "variants": [] }`（没有 `batch`）。该区块实时读取追踪表，**不写入报告快照**；列表页徽标仍只读统计快照。

### CaseLoop 联动

连接配置与 QueryJudge 同构：在 `/links` 新建 `caseloop` 连接，或调用 `link.create`（`type: "caseloop"`），同样支持 `link.test`、token 加密与恒脱敏输出。实验侧用 `experiment.sb.configure`（`tenant_admin` / `experimenter`）开关联动；该开关只记录实验级启用状态，不绑定具体连接（连接目前用于租户级配置与连通性测试）：

```bash
curl -sS https://trafficlab.example.com/v1/actions/experiment.sb.configure \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{"experiment_id":"<experiment-id>","enabled":true}'
# → { "ok": true }
```

**当前是合同降级状态（M5）**。CaseLoop 的 case 模型没有 `variant_id` / `variant_key` 标签，`case.list` 也没有 variant 过滤或按 variant 的聚合端点，无法把 badcase 真实关联到实验变体。因此 TrafficLab **不伪造**逐版本对比：启用后 `report.get` 返回

```json
"sb": { "enabled": false, "reason": "caseloop_pending_variant_tag" }
```

实验详情页显示「合同降级」并隐藏对比区块；未启用时 `sb` 为 `null`。连接本身（endpoint + token + 连通性测试）仍然完整可用。结论与证据见 [spike B](docs/spikes/2026-12-06-spike-b-caseloop-integration.md)。

**启用逐变体对比的条件**：CaseLoop 补齐以下三项后，TrafficLab 才会移除降级分支并消费其数据：

1. `cases` 增加 `variant_id` / `variant_key` 标签字段（上报 / webhook 可携带）；
2. `case.list` 增加 variant 过滤；
3. 增加按 variant 的 badcase 计数 / 严重度聚合端点。

缺口已记录在 CaseLoop 仓库的 `docs/backlog.md`，随对方实现推进再更新本节。

### 事件 Webhook 转发

需要原始事件流（例如落到自己的数仓）时，管理员可配置租户级 webhook：

- `event.setWebhook`，入参 `{ "url": "https://..." }` 设置；`{ "url": null }` 停用并删除配置。仅 `tenant_admin`。
- `event.getWebhook` 返回 `{ "url": string | null }`，仅 `tenant_admin`。
- Queue consumer 在去重与 rollup 写入之后，把本次消费中**成功去重、且实验属于该租户**的原始事件按租户分批 `POST` 为 JSON 数组（即事件对象数组，与上报字段一致）；重复事件与未知实验不会转发。
- 投递是 **best-effort**：10 秒超时，网络错误、超时、非 2xx 只记日志，不重试，也不影响 rollup。**接收方必须按 `event_id` 自行幂等**，并对缺失 `event_id` 的事件容忍重复。

### MCP

`packages/mcp` 提供 stdio MCP server（包名 `@trafficlab/mcp`），把 TrafficLab 命令层暴露给 Claude Code、Cursor、Codex 等 Agent；Worker 另提供同一工具集的托管 HTTP 端点 `POST /v1/mcp`。它不重写业务逻辑、不绕过权限：所有请求带 API token 转发/派发到命令层，角色检查、租户隔离、zod 校验、信任门禁、demo 守卫与审计仍在 Worker 执行。

**三步接入**

1. **建 token**：登录后进入 **API Token** 页（`/settings/tokens`；旧 `/admin/tokens` 会自动重定向）→「创建 API Token」→ 复制明文（`tl_` + 64 位 hex，只显示一次）。任何已认证角色都可以创建自己的 token（viewer 得到只读 token）；默认只能看到自己的 token，`tenant_admin` 可切换「查看全部成员」。token 完全继承所属用户的角色；建议给 Agent 使用专用账号并限制到实际需要的最小角色，不要在无人值守任务里使用 `tenant_admin` 的 token。
2. **配置 Agent**：设置两个必需环境变量与两个可选变量——`TRAFFICLAB_BASE_URL`（实例根地址，必须是绝对 `http(s)` URL）、`TRAFFICLAB_API_TOKEN`（上一步的明文）、`TRAFFICLAB_TIMEOUT_MS`（每请求超时毫秒数，默认 `10000`）、`TRAFFICLAB_API_PREFIX`（默认 `/v1`；仅连接 0.2.0 之前的旧服务时设为 `/api`）。三种客户端示例见下。
3. **对话驱动**：例如「列出我的层和实验」→「在 checkout 层给 `user-42` 分配一个变体」→「读取 checkout 层的分桶配置」。工具描述写明了动作权限，Agent 会按需调用。

**Claude Code**（CLI；也可在 `~/.claude.json` 的 `mcpServers` 下写等价的 `command` / `args` / `env`）：

```bash
claude mcp add trafficlab \
  -e TRAFFICLAB_BASE_URL=https://trafficlab.example.com \
  -e "TRAFFICLAB_API_TOKEN=<your-token>" \
  -- npx -y @trafficlab/mcp
```

**Cursor**（`~/.cursor/mcp.json`；项目级 `.cursor/mcp.json` 同构）：

```json
{
  "mcpServers": {
    "trafficlab": {
      "command": "npx",
      "args": ["-y", "@trafficlab/mcp"],
      "env": {
        "TRAFFICLAB_BASE_URL": "https://trafficlab.example.com",
        "TRAFFICLAB_API_TOKEN": "<your-token>",
        "TRAFFICLAB_TIMEOUT_MS": "10000"
      }
    }
  }
}
```

**Codex**（`~/.codex/config.toml`）：

```toml
[mcp_servers.trafficlab]
command = "npx"
args = ["-y", "@trafficlab/mcp"]
env = { TRAFFICLAB_BASE_URL = "https://trafficlab.example.com", TRAFFICLAB_API_TOKEN = "<your-token>", TRAFFICLAB_TIMEOUT_MS = "10000" }
```

> `@trafficlab/mcp` 已为 npm 发布就绪（`private` 已移除、`publishConfig.access = "public"`、`files` 只声明 `dist` 与 `LICENSE`）。M9 起 npm 发布改为维护者手动执行（`pnpm --filter @trafficlab/mcp publish`），tag 不再触发发布；已发布版本可直接用 `npx`，本地联调先执行 `pnpm --filter @trafficlab/mcp build`，再把上面的 `npx -y @trafficlab/mcp` 换成 `node /path/to/TrafficLab/packages/mcp/dist/index.js`。

**托管 HTTP 端点（M6）**

除 stdio 外，Worker 在 `POST /v1/mcp` 暴露同一套工具，适合支持远程 HTTP MCP 的客户端，无需本地进程：

- 使用 `Authorization: Bearer <API token>` 与 `Content-Type: application/json`；鉴权、租户隔离、信任门禁与 demo 守卫同 `/v1/actions/:name`。
- 实现 MCP 需要的 JSON-RPC 2.0 子集：`initialize`、`notifications/initialized`（`202`）、`tools/list`、`tools/call`；仅接受 `POST`，其他方法返回 `405`，没有 SSE 流。
- 与 stdio 读取同一动作目录：工具名、描述、JSON Schema 与 `confirm` 注记完全一致；session-only 的 `token.*` 同样不暴露。工具执行失败以 `isError: true` 的 tool result 返回（不是 JSON-RPC 协议错误），连接保持可用。

```bash
curl -sS https://trafficlab.example.com/v1/mcp \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'

curl -sS https://trafficlab.example.com/v1/mcp \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"layer_list","arguments":{}}}'
```

**工具从 catalog 动态生成**：server 启动时调用 `GET /v1/actions-catalog`，读取当前 Worker 的动作目录；每个非 session-only 动作注册为一个工具，工具名为动作名把 `.` 换成 `_`（如 `assignment.assign` → `assignment_assign`），参数 schema 直接来自动作的 zod 定义。新增动作无需改 MCP 包；token 管理（`token.*`）只允许浏览器 session，因此不会出现在工具列表。M4 可直接使用 `layer_list`、`experiment_create`、`experiment_start`、`assignment_config`、`assignment_assign`、`metric_create`、`metric_attach`、`event_ingest`、`event_backfill`、`report_get`、`report_refresh`、`trust_get`、`trust_set` 等工具；M5 增加 `link_list`、`link_get`、`link_create`、`link_update`、`link_delete`、`link_test`、`experiment_qj_configure`、`experiment_sb_configure` 与 `link_qjLaunch`；M6 增加 `link_qjFail`；M7 增加 `ops_summary`、`report_export`；M8 增加 `member_update` 与 `assignment_export`（`account.changePassword` 为 session-only，不暴露为工具）。工具描述会按当前租户的生效信任模式，为 `confirm` 动作追加「Requires human confirmation」注记（来自 catalog 的 `requiresHuman`）；token 调用这些工具会得到 `403 trust_requires_human` 的 `isError` 结果。完整工具、错误码与排障见 [packages/mcp/README.md](packages/mcp/README.md)。

## 开发与验证

```bash
pnpm -r --workspace-concurrency=1 test             # core + worker + server + web + sdk + mcp 全量测试（CI 同款）
pnpm --filter web build                              # 前端产物
pnpm --filter worker exec wrangler deploy --dry-run  # 检查默认环境 worker 打包与 bindings
pnpm --filter worker exec wrangler deploy --dry-run --env demo  # 检查 [env.demo]（DEMO_MODE / 共享 event-ingest / crons=[]）
pnpm --filter @trafficlab/server demo:seed-sql -- --out /tmp/demo-seed.sql  # 生成 CI 同款 demo seed SQL
pnpm --filter @trafficlab/sdk build                  # SDK 产物（dist/）
pnpm --filter @trafficlab/mcp build                  # MCP server 产物（dist/）
node scripts/check-release-versions.mjs v1.0.0       # 手动发布 npm 前的 tag 与包版本校验
```

## 已知限制（M9）

**M9 新增限制**

- **Node 部署是单实例**：SQLite、进程内事件队列与 Cron 调度器假定只有一个进程写同一个 `/data`；不支持多副本、共享 volume 水平扩容或滚动更新。需要高可用 / 多副本请使用 Cloudflare Worker + D1。
- **Node 部署没有 Postgres**：1.0 只交付 SQLite；`@trafficlab/api-client`、独立 CLI 与租户导入（tenant import）也未交付（R11），跨库迁移仍需按逻辑导出 / 导入处理。
- **Docker 镜像按构建架构运行**：在 Apple Silicon 上构建的镜像默认是 arm64；部署到 amd64 主机时请用 `docker build --platform linux/amd64` 或 buildx 构建对应架构。

**M8 已关闭**

- **旧会话残留**：M8 之前密码重置 / 改密 / 禁用后旧会话仍可存活到 7 天 TTL；现在通过 `sessionVersion` 立即失效。API token 不受影响（按 token 自身状态管理）。
- **首页占位**：根 `/` 已替换为公开 landing；登录后跳转 `/overview` 仪表盘。
- **token 越权吊销**：非管理员不能再查看或吊销他人的 token；管理员保留 `all` 视图与例外吊销能力。

**M7 已关闭的竞态**

- `experiment.update` 的 update↔update 配置版本竞态：并发写同一实验的同一版本槽时只有一个成功，败者返回干净的 `409 experiment_locked`，不再撞 `config_versions` 唯一索引返回 500；串行 update 语义不变（仍读 `max(version)` 并占用 `max + 1`）。
- `link.qjFail` 与在途 launch 的写回方向：launch 的 `rating` 写回带 `status = "creating"` 谓词，操作者已置为 `failed / operator_force_fail` 的行不会被复活为 `rating`。

**其余已知限制**

- 报告 v1 每个实验只保留**最新一条**快照，没有历史快照列表；列表页徽标读快照，最多滞后约一个 Cron 周期（30 分钟）。需要最新结论时请以实时 `report.get` 为准。
- Cron 只刷新 `running` 实验；`paused` / `concluded` / `archived` 实验的快照停留在最后一次运行态，除非手动调用 `report.refresh`。
- `mean` 显著性依赖 `rollups.sum_squares`：M4 之前写入的存量 rollup 该列为 `0`。任一变体混有这类旧行（`sum_squares = 0` 且分子非 0）时，该 `mean` 指标的 p 值为 `null`（不可检验），不会因低估方差而伪造成显著；需重新聚合或用 `event.backfill` 补录 `sum_squares` 后才可用。
- 报告不按配置版本切片：rollup 键不含 `config_version`，跨版本数据合并计算，报告只标注当前版本号。
- SRM 的观测值取自单个规范 exposure 指标（首个挂载、`aggregation` 为 `rate`/`count` 且 `denominator_event` 为 `exposure`）；没有这类指标或没有任何曝光观测时 `available: false`，需先挂载一个以 `exposure` 为分母的指标。
- guardrail 在 v1 只产生告警与建议结论，不会自动暂停/回滚实验。
- 信任策略由 `tenant_admin` 的浏览器会话管理（`trust.set` 默认 `confirm`）；token 默认不能修改信任策略，需先由人类把 `trust.set` 放宽为 `auto`。`trust.get` 只返回固定公共默认与租户覆盖，完整动作的生效值以 catalog 的 `requiresHuman` 为准。
- 事件链路在 dedup 认领之后是 **at-most-once**：已认领的 `event_id` 在 7 天去重窗口内不会被重新聚合（即使本次投递后续失败），因此认领后任何失败都会永久花掉该事件；`event_id` 未认领到的事件（包括认领中途失败后的分片）以及未携带 `event_id` 的事件仍会在重试时处理，后者可能 at-least-once 重复计数。需要强对账时请用 `event_id` 在接收侧兜底。
- `count` 的分母用 `exposure` 事件计数近似曝光 unit 数，同一 unit 多次曝光会重复计数；按 unit 去重的精确口径在 backlog。
- 原始事件不落 D1；webhook 是 best-effort（10 秒超时、失败仅日志、不重试），接收方需按 `event_id` 幂等。
- assignment API 与 Playground 是纯读、无副作用；是否重新记录曝光由接入方通过事件上报自行决定，assignment 本身不会自动写曝光。
- 只有 `status = "running"` 的实验参与分配（assignment / SDK / Playground）；事件归属在缺少显式 `variant_id` 时也只对 running 实验现算，显式且命中变体 key 的 `variant_id` 不受此限。`experiment.archive` 会释放区间并保留历史，只有 `experiment.delete` 才会真正删除实验及其变体/配置版本。
- SDK 目前仅提供 TypeScript，且一个 `TrafficLabClient` 对应一个 layer；配置通过拉取 + `startPolling` 更新，没有 server push。`track` 不暴露 `event_id` 与逐事件 `ts`（同批事件共用发送时刻），需要自定义时间戳或端到端幂等对账时请直接调用 `event.ingest`。
- 托管 MCP 是 POST-only JSON-RPC 子集（`initialize` / `notifications/initialized` / `tools/list` / `tools/call`），没有 SSE、GET、OAuth 或 MCP 会话状态（服务端无状态）；工具集合等于动作目录减去 session-only 动作，stdio 与 HTTP 同源。
- QueryJudge 编排 v1 自动使用 QJ 的第一个项目与最多两个 enabled LLM config，TrafficLab 内没有项目 / LLM config 选择器。
- QJ 轮次完结依赖 QJ 实例真实可用的 LLM provider：LLM 任务失败时轮次会停在 `rating`，TrafficLab 不会替你判定完结；可在 QJ 侧用 `annotate/fallback` 降级为人工双评后完结（见 [spike A](docs/spikes/2026-12-06-spike-a-queryjudge-driveability.md)）。
- QueryJudge 没有 delete-round API；TrafficLab 对失败轮次只标记 `failed`、不删除远端数据。每次重新发起都会产生新 batch，旧批次留在 QJ，报告只展示最新 batch。
- `link.qjFail` 只应在没有 `link.qjLaunch` 在途时使用：它会把在途的 `creating` / `rating` 行一并判为失败（这是预期语义）。反向竞态也已关闭——在途 launch 的 `rating` 与失败 `catch` 写回都只更新仍处于 `creating` 的行，不会复活或改写 `operator_force_fail`。
- `report.get` 的 QJ 对比 v1 只展示 NDCG@10；更丰富的 k 值与逐类别指标已在追踪行完整保存，但尚未在报告中展示。`qj` / `sb` 区块实时计算，不进入报告快照。
- 实验联动 CSVs 没有读取接口：再次启用并保存 QJ 配置时必须重新填写查询集与全部变体结果。
- 每个租户可以有多个 QJ 连接，但实验自动绑定最早创建的一个，v1 没有连接选择器；已绑定实验不会自动改绑。被实验绑定引用的 QJ 连接不能删除（`409 link_in_use`）。
- link token 是单向门：已存 token 不能清除，只能覆盖；更换 `CREDENTIAL_KEY` 会使既有密文无法解密，需要重新录入全部 token。
- CaseLoop 逐变体 badcase 对比按合同降级（`caseloop_pending_variant_tag`），仅连接与连通性测试可用；待 CaseLoop 补齐 variant 标签、列表过滤与聚合端点后启用（见 [spike B](docs/spikes/2026-12-06-spike-b-caseloop-integration.md)）。
- `member.resetPassword` / `account.changePassword` / 禁用账号会递增 `sessionVersion`，旧 cookie 会话立即失效；**API token 不随会话版本失效**，需要单独在 `/settings/tokens` 或管理视图吊销。`member.update` 只改显示名不会吊销会话。
- **租户导出在内存中构建**：tar 在 Worker 内存里生成并做 20MB（gzip 前）上限检查，超大租户可能返回 `413 export_too_large`；没有分页 / 流式导出，也不保证跨表事务一致性。它是逻辑数据出口，不能替代 `wrangler d1 export` 的整库备份。
- **分桶配置包是快照**：`assignment.export` 只包含调用时该层的 running 实验与变体，不包含 `assignment.config` 的轮询能力；区间或 `salt` 变化后需重新下载。
- **`/api` 是冻结别名**：新能力同时挂到 `/v1` 与 `/api`，但不应再依赖 `/api` 作为新接入的长期契约；M9 会保持当前行为不变。
- **demo reset 的防护**：`POST /v1/demo/reset` 用 Bearer token 明文比较，没有速率限制；仅供 demo 环境使用，token 泄露时应立即轮换。重置失败返回通用 500，需结合 Worker 日志排查。
- **last-admin 语义**：只保护 active `tenant_admin` 的数量。禁用自己始终 `400 cannot_disable_self`；存在另一个 active admin 时，管理员可以降级自己，也可以禁用或降级其他管理员（两个 admin 并发互相禁用时最终只保留一个）。
- 运营概览的 `events_today.accepted` 是近似曝光量（当前 UTC 日所有 rollup 的 `numerator + denominator` 求和），不是唯一原始事件数；`alerts.active` 读最新报告快照，受快照刷新节奏影响。
- `report.export` 的 CSV 不含 `qj` / `sb` 区块（需要时导出 JSON），且固定 LF 换行、无 UTF-8 BOM；Excel 中文请用导入而非双击打开。

**M8 收尾后仍开放的限制**

- **托管 MCP 仍无 SSE / GET / OAuth / 服务端会话状态**：当前是 POST-only JSON-RPC 子集；需要流式传输或 OAuth 的客户端请使用 stdio，或等待后续里程碑。
- **CSV 字段含换行**：指标名包含换行时会生成 RFC 4180 多行字段（合法 CSV，但不是每行一条记录）；公式前缀防护已覆盖前导空格与 tab。

## 与 QueryJudge / CaseLoop 的三姐妹关系

三个项目拼成搜索质量工作流的完整闭环——**分发 → 评估 → 归因修复**：

- **QueryJudge**（工作区中的 `../RelevanceEvaluation`）回答「整体好不好」：组织双盲双评、专家仲裁、LLM 评分员与 NDCG 指标回归，面向离线相关性测评轮次。
- **CaseLoop**（原 SearchBadcase，工作区中的 `../CaseLoop`）回答「具体 case 修没修好」：把 badcase 收进结构化台账，跟踪上报 → 归因 → 修复 → 验证 → 复发检测。
- **TrafficLab**（本项目）回答「流量怎么分、哪个版本更好」：确定性分桶 + A/B 实验 + 内置轻量统计层，让「分流 → 出结论」留在同一个系统里。

三者相互独立、松耦合，不做彼此的功能替代；共享同一套技术选型与安全模式（pnpm monorepo、Cloudflare Workers + Hono、D1 + Drizzle、KV 会话、多租户行级隔离、AGPL v3）。M5 已交付可选连接器：对实验各变体触发 QueryJudge 测评并把 NDCG 对比进报告；CaseLoop 连接与测试可用，但逐变体 badcase 对比因对方尚无 variant 标签按合同降级，待其 backlog 补齐后启用。未配置时对应区块优雅降级。

## 许可证

本项目采用 **GNU Affero General Public License v3.0（AGPL v3）** 发布，完整许可证文本见 [LICENSE](LICENSE)。

Copyright (c) 2026 TrafficLab contributors。

AGPL v3 要求：如果你修改本程序并通过网络向用户提供服务，必须向这些用户提供对应的完整源代码。详见许可证第 13 节。
