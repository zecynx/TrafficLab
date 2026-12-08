# TrafficLab × QueryJudge 架构对齐设计（M8 快速层 + M9 平台层）

- 日期：2026-12-08
- 项目：TrafficLab
- 状态：已批准（2026-12-08）
- 参照：QueryJudge（`../RelevanceEvaluation`）
- 范围：M8 账号/数据/API/发布体系快速拉齐 + M9 core/server 平台解耦

## 1. 意图与 Why

TrafficLab 已完成 M1–M7：动作层、分桶、事件管线、统计报告、姐妹项目联动、MCP/SDK、运营概览、demo 模式都已闭环。但上一轮只把 QueryJudge（QJ）的 UI token 与 security 源码本地化，**QJ 真正成熟的平台层还没有搬过来**：

- QJ 是 `core + worker + server` 双 runtime，同一套领域逻辑跑 Cloudflare 和 Docker/SQLite；
- TrafficLab 是 worker-only，领域代码直接依赖 D1 / KV / Queue，无法脱离 Cloudflare 自部署；
- QJ 有成员 PATCH / last-admin 守卫 / token 归属 / 项目全量导出 / `/v1` 版本化 API / Docker / CLI；
- TrafficLab 的账号治理、数据出口、版本化 API、测试基线与发布流水线都停在 M7。

同时，v1.0 对外之前还有几个真实缺口：`pnpm -r test` 在资源紧张时 25 个测试因 5s 超时失败；根 `/` 仍是占位页；用户不能自助改密；密码重置不会吊销旧会话；token 可以被同租户其他成员吊销；没有租户级数据导出；没有 tag/npm 发布流程。

本设计把工作拆成两个可独立交付的阶段：

- **M8（快速层）**：不重构 core，先把 QJ 已验证的账号、数据、API、入口、发布体系本地化，约 2–3 周。
- **M9（平台层）**：按 QJ 的 `core / worker / server` 架构解耦，交付 Node + SQLite + Docker 自部署，约 3–5 周；Postgres 与 CLI 为可选延伸。

## 2. 现状与差距

### 2.1 量化现状

| 维度 | QueryJudge | TrafficLab |
| --- | --- | --- |
| 运行时 | Cloudflare Worker + Node/SQLite（可选 PG） | Cloudflare Worker only |
| 领域代码 | `packages/core` 约 19.2k 行，平台无关 | `packages/worker/src` 约 11.8k 行，直连 D1/KV/Queue |
| Node 运行时 | `packages/server` 约 1.3k 行 + Docker | 无 |
| 客户端 | `api-client` 约 1.1k 行 + `cli` 约 2.4k 行 | SDK + MCP，无 api-client/CLI |
| API | `/v1` 正式 + `/api` 冻结别名 | 仅 `/api` |
| 账号 | 成员 PATCH、last-admin 守卫、token 归属、session 适配 | invite/list/reset/disable；无 PATCH、无 token 归属 |
| 数据出口 | 项目 tar.gz 全量导出（manifest + JSONL + 20MB 上限） | 仅 `report.export`（单实验 CSV/JSON） |
| 测试 | 20s/30s 预算，CI 串行 workspace | 5s 默认，CI 并行；实测 25 个超时 |
| 发布 | tag → npm + GHCR + Docker smoke；CHANGELOG/CONTRIBUTING | tag → Cloudflare deploy；无 npm 发布、无 CHANGELOG |
| 入口 | Landing + Dashboard + demo status/reset | 根 `/` 占位；demo 只能等 cron 首次种子 |

### 2.2 实测证据

- `pnpm -r test`：worker 25 failed / 407 passed；web 14、sdk 30、mcp 13 通过。
- `pnpm --filter worker test`：47 files / 432 tests 全过（42.8s）。
- 用 `--testTimeout=20000 --hookTimeout=30000` 重跑：47 files / 432 tests 全过（49.8s），25 个超时全部消失。
- 失败全部是 `Test timed out in 5000ms`，集中在 argon2 + D1 + Miniflare 较重的用例；根因是 monorepo 并行 CPU 争抢 + 默认 5s 预算。
- `pnpm --filter web build` 与 `worker tsc --noEmit` 通过。
- **迁移兼容性预检**：现有 11 个 Drizzle SQL 迁移用 sqlite3 3.51 CLI 原样跑通，生成 21 张表；`unixepoch()` / partial unique index / `ON CONFLICT` 均可用。M9 的 SQLite 路径没有方言级阻塞。
- 代码耦合点：`drizzle-orm/d1`、`D1Database`、`KVNamespace`、`Queue` 共 11 处引用；`db.batch` 9 处；raw `db.run(sql)` + `meta.changes` 8 处；`returning` 3 处；`actions/link.ts` 还有 1 处 `cloudflare:workers` 的 `env` 直接引用。

## 3. 目标

### 3.1 M8 目标（快速层）

1. **测试/CI 可信**：worker 20s / hook 30s；CI workspace 串行；增加 `tsc --noEmit` 与迁移清单检查。
2. **账号治理完整**：成员改名/角色调整/禁用/重新启用；last-admin 原子守卫；token 归属（默认只看自己的，admin 可看全部）；自助改密；密码重置/改密/禁用立即吊销旧会话。
3. **数据可带走**：租户级 tar.gz 全量导出（manifest + JSONL + 20MB 上限 + 审计，**凭证不出包**，连密文/哈希也不出）；layer 配置包（salt + 区间 + 变体 + 算法常量 + 测试向量）。
4. **API 可演进**：`/v1` 正式，`/api` 冻结别名；Web / SDK / MCP 默认 `/v1`；旧客户端不回归。
5. **入口与 demo 可用**：匿名 `/` 落地页；登录后 `/` 仪表盘；`/api/demo/status`；`POST /api/demo/reset`（token 保护）解决首次种子。
6. **发布可重复**：`CHANGELOG.md`、`CONTRIBUTING.md`；tag 触发 npm 发布（sdk/mcp）与 Cloudflare 部署检查；demo seed runbook。
7. **backlog 清尾**：`metric.delete` demo 守卫、`link.qjLaunch` catch 谓词化、CSV 前导空白。

### 3.2 M9 目标（平台层）

1. 抽出平台中立的 `packages/core`：领域、Hono 路由、Drizzle schema/迁移、动作层；不依赖 `@cloudflare/*`。
2. `packages/worker` 收敛为 Cloudflare 适配器：D1 / KV / Queue / Cron / Assets。
3. 新增 `packages/server`：Node 22 + better-sqlite3 + 进程内队列/调度器 + 静态托管；`docker run` 一条命令自部署。
4. 行为冻结：现有 HTTP 契约、错误码、权限、审计、demo 行为不变；432+ 测试全部迁移/保留。
5. 可选：Postgres 方言、`@trafficlab/api-client`、`trafficlab` CLI、边界门禁。
6. 数据可迁移：M8 的租户导出包可作为从 D1 迁移到 SQLite 的数据源（导入工具可选）。

## 4. 非目标

- 不搬 QJ 的 query / round / judging / LLM / search-source 领域。
- 不引入 QJ 的项目级多角色模型；TrafficLab 继续使用 `tenant_admin` / `experimenter` / `viewer` 三档。
- 不引入 Element Plus；UI 继续使用本地 plain CSS + 已对齐的 tokens。
- 不整页复制 QJ 的 845 行 landing；只搬结构与交互模式。
- 不把 Postgres 作为 M9 的硬验收；SQLite + Docker 是必须，PG 是 stretch。
- 不在本轮做 running 放量/调比、受众定向、guardrail 自动暂停；这些是 M10。

## 5. 反目标

- **双实现漂移**：Node 端另写一套领域逻辑，HTTP 行为与 Worker 不一致。
- **导出泄密**：token / password hash / 明文凭证进入导出包。
- **破坏旧客户端**：`/api` 别名行为变化，导致已发布 SDK/MCP 失败。
- **测试靠运气**：继续依赖 5s 默认超时或并行争抢，CI 时红时绿。
- **M9 改变可观察行为**：重构期间状态码、错误码、审计、demo 守卫发生变化。
- **跨仓库共享包**：继续坚持本地源码副本，不引入共享 monorepo/包依赖。

## 6. 方案取舍

### 6.1 M9 的平台解耦方案

| 方案 | 内容 | 取舍 | 结论 |
| --- | --- | --- | --- |
| A. core 抽取 + 双 runtime | 领域/路由/schema 进 `packages/core`；worker/server 只做适配 | 与 QJ 同构，行为一致；前期重构量大 | **选定** |
| B. Node 端模拟 Cloudflare bindings | 用 better-sqlite3 实现 `D1Database`/`KVNamespace`/`Queue` shim | 看似省事，但 D1 语义（batch/returning/meta.changes/queue ack）难完全模拟，长期更脆 | 排除 |
| C. 只做导出，不做自部署 | 保留 Worker-only，用 tar.gz 提供数据出口 | 满足数据可带走，但满足不了“非 Cloudflare 自部署” | 排除（M9 目标） |
| D. Node 端重写一套 | 复制领域逻辑到 server | 必然漂移，违背反目标 | 排除 |

### 6.2 M8 的落地方式

| 方案 | 内容 | 取舍 | 结论 |
| --- | --- | --- | --- |
| A. 增量补动作/路由/页面 | 在现有 worker/web 上直接补 QJ 已验证的外围能力 | 快、风险低；M9 时一并搬进 core | **选定** |
| B. 等 M9 完成再做 | 先在 core/server 里一次性实现 | 周期长，v1.0 缺口继续存在 | 排除 |

## 7. 目标架构

```
packages/core        平台中立：领域模型 + Hono 路由 + Drizzle schema/迁移 + 动作层 + 报告 + 导出
packages/worker      Cloudflare 适配：D1 / KV / Queue / Cron / Assets + 入口
packages/server      Node 22 适配：better-sqlite3 / SQLite session / 进程内队列 / 调度器 / 静态托管
packages/web         Vue 3 SPA（现有）
packages/sdk         @trafficlab/sdk（现有，改走 /v1）
packages/mcp         @trafficlab/mcp（现有，改走 /v1）
packages/api-client  可选：类型化 HTTP 客户端（M9.6）
packages/cli         可选：trafficlab CLI（M9.6）
```

### 7.0 运行时与工具链

- Cloudflare Worker：保持现有 `wrangler` 4.168 / workerd；CI 与 `.nvmrc` 升到 Node 22.12（wrangler 4.168 的实际要求），SDK/MCP 的 `engines` 继续保持 `>=20`。
- Node server：Node 22.12+，better-sqlite3 原生模块；Docker 基础镜像 `node:22-bookworm-slim`，构建阶段装 python3/make/g++；根 `package.json` 的 `pnpm.onlyBuiltDependencies` 必须加入 `better-sqlite3`。
- 本地测试：worker 继续用 Miniflare；core/server 用普通 Node + better-sqlite3；所有套件统一 20s/30s 预算。

### 7.1 平台端口（M9）

```ts
interface Database {
  // Drizzle query builder surface + 三个端口方法
  unitOfWork(build: (tx: DrizzleDb) => readonly DatabaseBatch[]): Promise<{ changes: number }[]>;
  runSql(query: SQLWrapper): Promise<{ changes: number }>;
  allSql<T>(query: SQLWrapper): Promise<T[]>;
}

interface SessionStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

interface JobQueue<T> {
  send(body: T, options?: { delaySeconds?: number }): Promise<void>;
  sendBatch(messages: { body: T }[]): Promise<void>;
}

interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, password: string): Promise<boolean>;
}
```

- Worker：D1 batch → `unitOfWork`；`db.run(sql).meta.changes` → `runSql(...).changes`；KVNamespace 结构上满足 `SessionStore`；`env.EVENTS_QUEUE` 满足 `JobQueue`。
- Server：better-sqlite3 事务 → `unitOfWork`；`db.run` → `runSql`；SQLite `sessions` 表 → `SessionStore`；进程内队列 → `JobQueue`。
- `ActionContext` 增加 `passwords: PasswordHasher` 与 `config: CoreConfig`（至少含 `credentialKey` / `demoMode` / `demoResetToken` / `secureCookies`）。当前 `actions/link.ts` 直接 `import { env } from "cloudflare:workers"`，M9 必须改为 `ctx.config.credentialKey`，否则 core 无法平台中立。
- `dispatchAction` 的 base 从 `{ db, kv, eventsQueue }` 收敛为 `{ db, sessions, eventsQueue, passwords, config }`；worker/server 各自注入。
- 领域代码只依赖端口，不 import `@cloudflare/*`、`cloudflare:workers`、`drizzle-orm/d1`。

### 7.2 API 版本化（M8 先做，M9 保持不变）

- `createApiApp()` 组装全部路由（health/setup/auth/actions/catalog/audit/events/mcp）。
- 外层 `app.route("/v1", api)` 与 `app.route("/api", api)` 双挂载；同一实现，不复制。
- `/api` 冻结：路径、响应、状态码、认证语义不变；新代码、SDK、MCP、Web 默认 `/v1`。
- MCP 托管端点同时支持 `/api/mcp` 与 `/v1/mcp`。

## 8. M8 范围与验收

### 8.1 测试 / CI 基线

- `packages/worker/vitest.config.ts`：`testTimeout: 20_000`、`hookTimeout: 30_000`（QJ 2.2.1 同款）。
- CI：Node 22；`pnpm -r --workspace-concurrency=1 test`；增加 worker/sdk/mcp 的 `tsc --noEmit`；web 继续用 `vite build`（可选项：引入 `vue-tsc` 做模板类型检查）；增加 `wrangler d1 migrations list --local`。
- 验收：冷启动 CI 无 5s 超时；全量 489 个测试绿。

### 8.2 账号治理

- 新增 `member.update`：`{ id, name?, role?, status? }`；`tenant_admin`；`trustDefault: confirm`；审计。
- last-admin 原子守卫：禁用/降级最后一个 active `tenant_admin` 返回 `409 last_admin`；并发两个禁用只有一个成功。
- 重新启用：`status: "active"`。
- 角色调整：`tenant_admin` / `experimenter` / `viewer`；不能把最后一个 admin 降级。
- Token 归属：`token.list` 默认只返回自己的；`all: true` 仅 `tenant_admin`；`token.revoke` 只能吊销自己的，admin 例外；`token.create` 对所有已认证角色开放（session-only），viewer 得到只读 token。
- Token 页面从 `/admin/tokens` 移到 `/settings/tokens`（保留旧路由重定向），所有角色可见；admin 多一个「查看全部成员」开关。
- 自助改密：`account.changePassword`（session-only，校验当前密码）；成功后要求重新登录。
- 会话吊销：`users.session_version` 迁移；session 数据携带版本；改密/重置/禁用时 +1；旧会话立即 401。
- **M8.2 包含 Web UI**：MembersPage 的编辑/角色/启用禁用、TokensPage 的 own/all 切换、`/settings/account` 改密页都随动作一起交付；不是 API-only。
- 验收：成员生命周期完整；last-admin 不可被禁用/降级；旧会话在改密/重置/禁用后立即失效；experimenter 不能吊销他人 token；三个页面可用。

### 8.3 数据出口

- `GET /v1/tenant/export`（`/api` 别名同源）：同步生成 tar.gz，`Content-Disposition: attachment`。
- **权限**：仅 `tenant_admin`；session 或 admin Bearer token 均可；demo 账号返回 `403 demo_guarded`（防止公开演示被批量拖库）。UI 按钮只对 admin 显示。
- 实体：tenants、users（不含 password_hash）、memberships、api_tokens（不含 token_hash）、audit_logs、layers、experiments、variants、config_versions、metric_definitions、experiment_metrics、rollups、report_snapshots、trust_policies、experiment_links、variant_qj_data、qj_rounds。
- **凭证策略（钉死）**：导出包不出现 `password_hash`、`token_hash`、`token_ciphertext`；`link_configs` 只导出 `id/type/name/endpoint/has_token/created_at`，`endpoint` 只保留 scheme + host + path（去 userinfo/query/fragment）；`event_webhooks` 不导出 URL，只导出 `{ tenant_id, has_webhook: true }`。`manifest.credentials = "excluded"` 并列出 `redactions`。
- 每个实体一个 `jsonl/<entity>.jsonl`；`manifest.json` 记录格式版本、导出时间、租户、实体计数、`credentials: "excluded"`、`redactions`。
- 预 gzip 20MB 上限；超过返回 `413 export_too_large`；成功写 `tenant.export` 审计。
- 新增 `assignment.export` 动作（read-only、任意已认证角色、`trustDefault: auto`）：输入 `{ layer_id }`，返回 `trafficlab.bucketing-config/v1` JSON，含 salt、running 实验区间、变体、算法常量、100 条测试向量；MCP 自动获得同名工具。配置包不含任何凭证，因此 demo 账号可用。
- UI：运营概览页「导出全部数据」；Playground/Layers 页「下载配置包」。
- 验收：导出包可解压、manifest 计数与实际行数一致；无 password hash / token hash / token 密文 / webhook URL；跨租户 404；非 admin 403；demo 403；超限 413。

### 8.4 API 版本化

- Worker 路由按 7.2 双挂载；`GET /v1/health` 与 `/api/health` 等价。
- Web API client 默认 `/v1`；SDK 增加 `apiPrefix`（默认 `/v1`）；MCP 增加 `TRAFFICLAB_API_PREFIX`（默认 `/v1`）。
- 验收：同一请求在 `/v1` 与 `/api` 返回一致；已发布旧 SDK/MCP 继续走 `/api` 可用。

### 8.5 入口与 demo

- 匿名 `/`：紧凑 landing（产品定位、三种接入方式、demo CTA、登录/初始化入口、GitHub）；不整页复制 QJ。
- 登录后 `/`：仪表盘（复用 `ops.summary`：状态计数、当日事件量、活跃告警、最近结论、快捷入口）；侧边栏去掉重复「概览」。
- `GET /api/demo/status`：公开 `{ demo: boolean }`；`DEMO_MODE !== "true"` 时 `false`。
- `POST /api/demo/reset`：`Authorization: Bearer <DEMO_RESET_TOKEN>`；仅 demo 模式；调用 `seedDemo`；返回 `{ ok: true }`。
- 验收：匿名首页可理解产品并进入 demo/登录；登录后首页是可用仪表盘；demo 首次种子无需等 03:17。

### 8.6 发布工程

- `CHANGELOG.md`（Keep a Changelog）与 `CONTRIBUTING.md`。
- GitHub Actions：`v*` tag → 先跑测试/构建；`NPM_TOKEN` 存在时发布 `@trafficlab/sdk` / `@trafficlab/mcp`；Cloudflare secrets 存在时部署默认环境；缺失时打印跳过，不失败。
- **版本口径（钉死）**：M8 tag `v0.2.0`，M9 tag `v1.0.0`；tag 去掉 `v` 后必须等于 `@trafficlab/sdk` / `@trafficlab/mcp` 的 `package.json.version`，CI 用脚本校验，不一致直接失败。私有包（root/worker/web）版本只作记录，不参与发布。
- README：发布流程、demo seed、D1 备份（`wrangler d1 export`）。
- 验收：tag 触发完整流水线；无 token 时优雅跳过；版本号与 CHANGELOG、tag 一致。

### 8.7 backlog 清尾

- `metric.delete` 加入 demo 守卫。
- **新增 M8 动作的 demo 守卫**：`member.update`、`account.changePassword` 加入 `DEMO_GUARDED_ACTIONS`；`tenant.export` 路由对 demo 账号返回 `403 demo_guarded`。否则访客可改共享 demo 密码或降级 demo 账号，锁死其他访客直到次日重置。
- `link.qjLaunch` 失败 catch 写回带 `status = 'creating'` 谓词，不覆盖 `operator_force_fail`。
- CSV 注入防护覆盖前导空白（空格/tab 后的 `= + - @`）。
- 验收：对应回归测试；demo 实例在改密/成员编辑/导出被拦截后仍可正常走实验流程。

## 9. M9 范围与验收

### 9.1 端口与 core 抽取（行为冻结）

- 引入 7.1 端口；把 domain / actions / routes / schema / audit / reports / links / queue consumer / cron handler / security 移入 `packages/core`。
- Worker 行为不变；432+ 测试继续通过（先保持 miniflare 测试，逐步迁移）。
- 边界门禁：core 不得 import `@cloudflare/*`、`drizzle-orm/d1`、`db.batch`、`.run(sql`。
- 验收：`pnpm --filter worker test` 全绿；HTTP 契约快照不变。

### 9.2 Worker 收敛为适配器

- `packages/worker`：`Env`、D1 `Database` 适配、KV `SessionStore`、Queue `JobQueue`、Cron 分发、Assets。
- `src/index.ts` 只做 `createApp(buildServices)` + `queue`/`scheduled` 导出。
- 验收：worker 包体积不增；D1/KV/Queue/Cron 集成测试通过。

### 9.3 Node server + SQLite

- `packages/server`：better-sqlite3、Drizzle migrator、SQLite session store、进程内队列（重试/退避）、调度器（4 个 cron）、`@hono/node-server`、静态 `web/dist`。
- **cron 兼容性**：TL 的触发器包含 `13,43 * * * *` / `23,53 * * * *` 这种逗号分钟列表，QJ 的单分钟 parser 不能直接照搬；server scheduler 必须支持逗号分钟列表 + `*` 小时 + 每日 `M H * * *`，并为 `nextRun` 写单测。
- `DATABASE_PATH`、`PORT`、`CREDENTIAL_KEY`、`DEMO_MODE`、`DEMO_RESET_TOKEN`、`COOKIE_SECURE` 等环境变量与 QJ 对齐。
- 验收：本地 `node packages/server/dist/server.mjs` 可注册/登录/建实验/分配/上报/报告/导出；SQLite 持久化；重启不丢数据。

### 9.4 Docker + CI

- 根 `Dockerfile` 多阶段：install → build web → build server → 运行；`/data` 持久卷；非 root 用户。
- CI `docker` job：构建镜像、起容器、探 `/v1/health` 与 `/`；可选跑一条 API smoke。
- 验收：`docker run -v trafficlab-data:/data -p 3000:3000 ...` 一条命令可用。

### 9.5 可选 Postgres

- 方言覆盖层 + `drizzle-pg` 迁移 + `DATABASE_URL` 入口；QJ 2.6 同构。
- 明确：无 SQLite→PG 自动迁移；PG 从空库开始；单进程部署。
- 验收（若做）：PG 适配器/HTTP/漂移门禁测试。

### 9.6 可选 api-client + CLI

- `@trafficlab/api-client`：类型化 `/v1` 客户端，零运行时依赖；MCP 迁移到它。
- `trafficlab` CLI：`layer list`、`experiment create/start/conclude`、`assign`、`event track`、`report get/export`、`export tenant`、可选 `import tenant`（把 M8 导出包导入 SQLite 实例）。
- 许可证：QJ 的 api-client/cli 是 MIT；若复用源码，保留 MIT notice；优先按 TL 契约重写。
- 验收（若做）：CLI 在 Docker 实例上跑通一条完整实验链路。

### 9.7 测试策略

- **保留 worker 现有 432 个测试**作为行为回归网；它们通过 Miniflare 跑同一套 core HTTP 契约，不要求整体搬到 core。
- `packages/core/test`：Node + better-sqlite3（或 D1 测试 shim），覆盖纯函数、端口、导出、报告、安全；不重复 worker 的端到端用例。
- `packages/worker/test`：继续覆盖 D1/KV/Queue/Cron/Assets 适配与 HTTP 端到端；新增 `/v1` 与 `/api` 平价测试。
- `packages/server/test`：SQLite/会话/队列/调度/HTTP/Docker smoke；至少覆盖 auth、layer/experiment CRUD、assignment、event ingest、report、tenant export。
- 契约测试：同一组关键请求分别打 worker 与 server，响应形状/状态码/错误码一致；至少覆盖 auth/actions/events/report/export。
- 迁移测试：同一份 drizzle 迁移同时应用到 D1 与 SQLite；PG 若做，加漂移门禁。

## 10. 数据与迁移

### 10.1 M8 schema 变更

- `users.session_version INTEGER NOT NULL DEFAULT 0`。
- 迁移编号顺延（当前 0010；新增 `0011_user_session_version.sql`）。
- 兼容：旧 session 无版本字段时按 0 处理；部署后旧会话仍可用，直到改密/重置/禁用。

### 10.1.1 M9 迁移目录变更

- `packages/worker/drizzle` 整体迁到 `packages/core/drizzle`；`wrangler.toml` 的 `migrations_dir` 改为 `../core/drizzle`，worker 的 `vitest.config.ts` 的 `readD1Migrations` 指向同一目录。
- server 的 `MIGRATIONS_DIR` 默认 `../core/drizzle`；Docker 内为 `/app/drizzle`。
- 迁移文件名与内容保持不变；D1 与 SQLite 共用同一份 SQL。

### 10.2 导出格式

- `trafficlab.tenant-export/v1`：
  - `manifest.json`：`format`、`exported_at`、`tenant`、`counts`、`credentials: "excluded"`、`redactions`、`notes`。
  - `redactions` 固定列出：`users.password_hash`、`api_tokens.token_hash`、`link_configs.token_ciphertext`、`event_webhooks.url`。
  - `jsonl/<entity>.jsonl`：每行一个实体，snake_case 字段，Date → ISO。
  - 不导出 `event_dedup`、`setup_state`；`password_hash`、`token_hash`、`token_ciphertext` 恒不出现；`link_configs` 只给 `has_token`，`endpoint` 只保留 scheme + host + path；`event_webhooks` 只给 `has_webhook`，不给 URL。
- `trafficlab.bucketing-config/v1`：`layer`、`algorithm`、`experiments`、`test_vectors`；不含任何凭证。

## 11. 安全

- Token 归属：默认只读自己的；admin 可读全部；吊销限本人或 admin；管理端点 session-only。
- 会话吊销：`session_version` 立即失效旧 cookie/token 会话；API token 不受密码修改影响（保持独立凭证），文档明示。
- 租户导出：仅 `tenant_admin`（session 或 admin token）；demo 账号 403；`password_hash` / `token_hash` / `token_ciphertext` / webhook URL 不落包；`link.endpoint` 只保留 scheme + host + path；审计记录导出动作与计数；20MB 上限防 DoS。`assignment.export` 配置包不含凭证，任意已认证角色可用。
- Demo reset：`DEMO_RESET_TOKEN` 为独立 secret；非 demo 模式 404/ inert；`member.update` / `account.changePassword` / `tenant.export` 与既有破坏性动作一起受 demo 守卫。
- 限流不在本轮范围；README 记录 Cloudflare WAF / 反向代理建议。

## 12. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| M9 重构引入行为漂移 | 行为冻结；契约测试；边界门禁；先端口后搬家 |
| D1 与 SQLite SQL 语义差异 | 所有方言 SQL 收口到 `dialect.ts`；同一迁移双跑；测试覆盖 batch/returning/meta.changes |
| Queue/Cron 语义差异 | 进程内队列保留 job 行 + 重试状态；消费者逻辑复用；单实例调度器 |
| 测试迁移成本 | 先保留 worker 测试，再逐步搬 core；两套测试可并存一个里程碑 |
| M8 token 权限变化影响现有用户 | 默认 own-only，admin 显式 `all`；文档与迁移说明；测试覆盖 |
| 导出包过大 | 20MB 预览上限；后续异步 R2/对象存储进 backlog |
| M9 周期超预期 | 分 9.1–9.4 四个可交付；Postgres/CLI 为可选；每阶段可停 |

## 12.5 估算与人力

| 阶段 | 内容 | 估算（单人） | 说明 |
| --- | --- | --- | --- |
| M8 | 测试/CI、账号、数据出口、`/v1`、入口/demo、发布 | 15–20 任务日 | 低风险，可并行 |
| M9.1–9.2 | 端口 + core 抽取 + worker 收敛 | 10–15 任务日 | 行为冻结，最大风险段 |
| M9.3–9.4 | server/SQLite + Docker + CI | 10–15 任务日 | 与 9.1–9.2 可部分并行 |
| M9.5–9.6 | 可选 Postgres / api-client / CLI | 5–10 任务日 | 不阻塞 M9 完成 |
| 合计 | M8 + M9 必做 | 35–50 任务日 | 单人 8–10 周；双人并行 5–7 周 |

估算按“已有 QJ 参考实现、需要本地化与测试”计算，不含真实 Cloudflare/Docker 部署冒烟与等待评审的时间。

## 13. 交付顺序

1. **M8.1** 测试/CI（立即可做，解锁后续信心）。
2. **M8.2** `/v1` 双挂载 + 客户端切换（先做，后续新路由直接进双挂载）。
3. **M8.3** 账号/成员/token/session。
4. **M8.4** 数据出口 + 配置包。
5. **M8.5** landing/dashboard/demo status/reset。
6. **M8.6** 发布工程 + **M8.7** backlog。
7. **M9.1** 端口 + core 抽取（行为冻结）。
8. **M9.2** worker 收敛。
9. **M9.3** server/SQLite。
10. **M9.4** Docker + CI。
11. **M9.5–9.6** 可选 PG / api-client / CLI。
12. 每个里程碑结束都更新 README / CHANGELOG / 已知限制。

## 14. 我的决定（builder 可直接执行）

- Token 创建对所有已认证角色开放（session-only）；默认 own-only；admin `all: true` 可看全部并吊销任意 token；Tokens 页移到 `/settings/tokens`。
- 成员角色允许 `tenant_admin` / `experimenter` / `viewer` 三档调整；last-admin 原子守卫覆盖禁用与降级。
- 自助改密成功后强制重新登录；不自动轮换 API token。
- 租户导出仅 `tenant_admin`（session 或 admin token），demo 403；包含 audit_logs，不包含 `event_dedup` / `setup_state`；所有凭证材料（明文/密文/哈希）与 webhook URL 不出包；link endpoint 只保留 scheme + host + path；manifest `credentials: "excluded"`。
- `assignment.export` 配置包不含凭证，任意已认证角色可用，MCP 自动暴露。
- M8 的 demo 守卫新增 `member.update` / `account.changePassword` / `tenant.export`。
- M8 tag `v0.2.0`、M9 tag `v1.0.0`；发布包版本必须与 tag 一致。
- M9 的硬验收是 Node + SQLite + Docker；Postgres 与 CLI 为可选延伸，不阻塞 M9 完成。
- 继续不引入共享包；QJ AGPL 源码可本地化并保留 attribution；MIT 客户端源码若复用需保留 MIT notice。

## 15. 留给计划阶段细化

- 每个动作的精确输入/输出 schema 与错误码。
- 导出实体的 D1 100 参数分块策略与 20MB 测量点。
- `/v1` 切换时 Web/SDK/MCP 的兼容矩阵与测试用例。
- M9 端口方法的精确签名与 D1/SQLite 适配实现。
- 进程内队列的重试/退避/幂等语义。
- 调度器 cron 解析与部署单实例约束。
- Docker 镜像基础、非 root、健康检查。
- 契约测试的请求清单与响应归一化。

## 16. Builder check 记录（已并入正文）

| 问题 | 决议 |
| --- | --- |
| 导出是否包含凭证密文？ | 不包含任何凭证材料（明文/密文/哈希）；webhook URL 也不出包；link endpoint 去 userinfo；manifest `credentials: "excluded"`。导出用于数据迁移时需重新录入凭证/webhook。 |
| 谁能调用导出/配置包？ | 租户导出仅 `tenant_admin`（session 或 admin token），demo 403；`assignment.export` 任意已认证角色（不含凭证）。 |
| M8.2 是否含 UI？ | 含 MembersPage 编辑、TokensPage own/all、`/settings/account` 改密页；Tokens 页移出 admin-only。 |
| 新 M8 动作哪些受 demo 守卫？ | `member.update`、`account.changePassword`、`tenant.export`；`assignment.export` 允许。 |
| 发布版本口径？ | M8 `v0.2.0`、M9 `v1.0.0`；tag 必须等于 sdk/mcp 的 package.json version；CI 校验。 |
