# Changelog

TrafficLab 的所有重要变更记录在此文件。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循
[语义化版本](https://semver.org/lang/zh-CN/)。对外发布的 npm 包为
`@trafficlab/sdk` 与 `@trafficlab/mcp`；根包、`worker`、`web` 为私有包，版本仅作记录。

## [Unreleased]

### Changed

- **发布**：tag `v*` 只触发 Cloudflare demo 部署，不再运行 `publish-npm`；`@trafficlab/sdk`
  与 `@trafficlab/mcp` 改为维护者手动发布，`check-release-versions.mjs` 仅用于发布前校验。
- **demo 环境**：`[env.demo]` 复用顶层 `trafficlab` D1、`SESSIONS` KV 与 `event-ingest`
  Queue，不再创建 `trafficlab-demo` D1 / `event-ingest-demo` Queue；
  `[env.demo.triggers].crons = []`，关闭每日重置，改由 CI 在每次部署时导入
  `demo:seed-sql` 生成的 seed SQL。
- **demo 登录与事件管线**：demo 使用 PBKDF2-SHA256 轻量密码哈希（默认环境仍为 Argon2），
  适配 Workers Free 10 ms CPU；事件管线使用 Queues 免费额度（约 10k ops/天），按
  best-effort 运行，手动 `POST /v1/demo/reset` 仅作运维兜底。

## [1.0.0] - 2026-12-09

M9「平台解耦与 Node 自部署」：把平台中立的核心、Cloudflare Worker 适配器与
Node + SQLite server 拆开，交付首个可同时部署到 Cloudflare 与自有服务器的 1.0 版本。

### Added

- **核心抽取**：`@trafficlab/core` 承载平台中立的领域动作、路由契约、schema、分桶规范、
  统计报告、导出与 MCP 动作目录；宿主能力通过 `Services` 端口注入：`Database`、
  `SessionStore`、`PasswordHasher` 与 `JobQueue`。
- **Worker 适配器**：`packages/worker` 保留 D1 / KV / Queue / Cron / Workers Assets 绑定，
  只负责把 Cloudflare 资源适配到 core 端口与部署配置。
- **Node + SQLite server**：新增私有包 `@trafficlab/server`，以单进程 Node 22 + SQLite
  运行同一套动作、鉴权、事件管线（进程内队列）、Cron 与 Web 静态资源；启动时自动建库
  并应用 `packages/core/drizzle` 迁移。
- **Docker 自部署**：多阶段 Dockerfile 产出非 root 运行、SQLite 落在 `/data` 的单容器镜像，
  内含 server bundle、生产依赖、迁移与 Web 构建产物；CI 增加 docker 构建 / 健康检查 /
  重启持久化 smoke job。
- **Core 边界门禁**：新增 `scripts/check-core-boundary.mjs` 及 fixture 测试，递归扫描
  `packages/core/src`，禁止 `@cloudflare/*`、`cloudflare:workers`、`drizzle-orm/d1`、
  `db.batch(`、`.run(sql` 与 `.all(sql`；以 `file:line` 报错并 exit 1。
- **根脚本**：新增 `pnpm check:core-boundary` 与 `pnpm test:core-boundary`。
- **CI 类型检查**：test job 增加 core 边界脚本、门禁测试与 server 的 `tsc --noEmit`（core 的 `tsc --noEmit` 自 M8 起已存在）。

### Changed

- **版本**：root、`worker`、`web`、`@trafficlab/sdk`、`@trafficlab/mcp` 统一升到 `1.0.0`；
  `@trafficlab/core` 与 `@trafficlab/server` 保持私有 `0.0.0`。MCP `serverInfo.version`
  同步为 `1.0.0`，与实际发布包一致。
- **文档**：README 增加 M9 进度、Node 自部署、Docker、单实例 SQLite、迁移与边界规则；
  CONTRIBUTING 增加 core/server 测试命令、Docker 与边界约定。

### Not included

- **R11 未交付范围**：Postgres 适配、`@trafficlab/api-client`、独立 CLI 与租户导入
  （tenant import）不在本次 1.0 交付内；Node 部署使用单实例 SQLite，Cloudflare Worker
  部署继续保留，两者共用 `@trafficlab/core`。

## [0.2.0] - 2026-12-08

M8「QJ 账号 / 数据 / API / 发布对齐」：把 QueryJudge 已验证的账号治理、数据出口、
版本化 API、入口与发布流水线本地化，不重构领域层。

### Added

- **版本化 API**：新增 `/v1` 正式挂载，与 `/api` 冻结别名同源；health、setup、auth、
  动作、catalog、审计、事件、租户导出、demo 与 MCP 均同时可用。Web 默认走 `/v1`，
  SDK 新增 `apiPrefix`（默认 `/v1`），MCP 新增 `TRAFFICLAB_API_PREFIX`（默认 `/v1`）；
  `@trafficlab/sdk` / `@trafficlab/mcp` 发布 0.2.0。
- **成员治理**：新增 `member.update`（改名 / 角色调整 / 禁用 / 重新启用，`tenant_admin`，
  `trustDefault: confirm`），带 last-admin 原子守卫，禁用或降级最后一个 active
  `tenant_admin` 返回 `409 last_admin`。
- **Token 归属**：`token.list` 默认只返回当前用户的 token，`all: true` 仅
  `tenant_admin` 可放宽；`token.revoke` 只能吊销自己的 token，管理员例外。
  Token 页从 `/admin/tokens` 移到 `/settings/tokens`（旧路径保留重定向），所有角色可见。
- **自助改密**：新增 `account.changePassword`（session-only，校验当前密码）；
  Web 新增 `/settings/account` 改密页。
- **数据导出**：新增 `GET /v1/tenant/export`（`tenant_admin`）租户级 tar.gz 全量导出，
  包含 `manifest.json` 与逐实体 JSONL；导出包排除密码哈希、token 哈希、link token
  密文与 webhook URL，姐妹项目 endpoint 只保留 scheme/host/path；预 gzip 20MB 上限，
  超限返回 `413 export_too_large`，成功写 `tenant.export` 审计。
- **分桶配置包**：新增 `assignment.export`（任意已认证角色，`trustDefault: auto`），
  返回 `trafficlab.bucketing-config/v1` JSON，含 salt、running 实验区间、变体、
  算法常量与 100 条冻结测试向量；Playground 页可直接下载。
- **入口与 demo**：匿名 `/` 改为公开 landing（产品定位、三种接入方式、demo / 登录入口）；
  登录后 `/` 跳转到复用 `ops.summary` 的仪表盘 `/overview`，侧边栏去掉重复入口。
  新增公开 `GET /v1/demo/status` 与 token 保护的 `POST /v1/demo/reset`，新 demo 实例
  无需等待 03:17 UTC 即可播种。
- **发布工程**：新增 `CHANGELOG.md`、`CONTRIBUTING.md`、`SECURITY.md`；
  `scripts/check-release-versions.mjs` 校验 tag 与发布包版本；CI 新增 `publish-npm`
  job（tag 触发，`NPM_TOKEN` 缺失时打印提示并成功退出，已发布版本自动跳过）。

### Changed

- **测试 / CI 基线**：worker 测试预算调整为 `testTimeout: 20s` / `hookTimeout: 30s`，
  CI 以 `--workspace-concurrency=1` 串行运行；新增 worker / SDK / MCP 的 `tsc --noEmit`
  与本地 D1 迁移清单检查。
- **会话语义**：登录会话携带 `sessionVersion`；自助改密、管理员重置密码与禁用账号会
  递增版本，旧 cookie 会话立即 401。API token 不受会话版本影响，仍按 token 自身状态生效。
- **私有包版本**：根包、`worker`、`web`、`@trafficlab/sdk`、`@trafficlab/mcp`
  统一为 `0.2.0`。
- **README**：补充 M8 进度、`/v1`、账号治理、租户导出、landing / dashboard、
  demo reset、发版流程与 D1 备份说明。

### Fixed

- **旧会话吊销**：密码重置、自助改密与禁用账号后，目标用户已签发的会话不再存活到
  TTL 上限，而是立即失效（M8 之前最多残留 7 天）。
- **last-admin 提示**：Web 端补齐 `error.last_admin` 文案，成员编辑冲突不再显示未知错误。

### Security

- **导出不泄密**：租户导出包固定 `credentials: "excluded"`，不出现
  `password_hash`、`token_hash`、`token_ciphertext` 与 webhook URL；manifest 记录
  `redactions` 清单。
- **demo 守卫扩展**：`member.update`、`account.changePassword` 与 `tenant.export`
  对 demo 账号生效，防止公开演示被改密、降级 admin 或批量拖库。
- **Token 最小权限**：非管理员默认只能查看与吊销自己的 token；`token.create` 对所有
  已认证角色开放（session-only），viewer 得到只读 token。

## [0.1.0] - 2026-12-07

M1–M7 的首个可自部署版本：确定性分桶、A/B 实验、事件与统计、姐妹项目联动、MCP/SDK
与 demo 模式闭环。

### Added

- **M1 地基**：pnpm monorepo、以命令层为中心的领域结构、多租户认证、Bearer API token、
  成员管理、append-only 审计日志与最小 Web UI。
- **M2 分桶与实验**：分层 / 实验 / 变体 CRUD 与
  `draft → running → paused → concluded → archived` 状态机；确定性分桶规范
  （`hash(unit_id + ":" + layer_id + ":" + salt) mod 10000`）与 100 条冻结测试向量；
  assignment API、TypeScript SDK、分配 Playground，以及从动作目录动态生成工具的
  MCP server。
- **M3 事件管线**：`event.ingest`（`POST /api/events` 别名）→ Queue 去重 / 归属 /
  按 UTC 日聚合；rate / count / mean 指标定义与实验挂载；`event.backfill` 覆盖写回传；
  原始事件 webhook 转发；Cron 去重清理与 Web 指标库。
- **M4 统计报告**：主指标 uplift 与显著性（z 检验 / Welch t）、SRM、guardrail 判定与
  建议结论（`report.get` 实时计算）；报告快照刷新（`report.refresh` + Cron 每 30 分钟）；
  按动作的信任策略（`trust.get` / `trust.set`）；实验详情报告区与列表告警徽标。
- **M5 姐妹项目联动**：QueryJudge / CaseLoop 连接器（token AES-256-GCM 加密落库、
  输出恒脱敏、`CREDENTIAL_KEY` 缺失时 fail-closed）；QueryJudge 逐变体测评编排
  （`link.qjLaunch`）与 Cron 轮次同步；`report.get` 的 `qj` 区块与 `sb` 合同降级区块；
  `/links` 设置页与实验详情联动区。
- **M6 发布打磨**：信任策略全量强制执行（token 调 `confirm` 动作返回
  `403 trust_requires_human`）；托管 MCP HTTP 传输（`POST /api/mcp`，JSON-RPC 子集）；
  SDK `track` 事件上报与 `startPolling` 配置轮询；SDK / MCP npm 发布就绪。
- **M7 运营收尾**：租户级运营概览（`ops.summary` + `/overview`）；实验报告导出
  （`report.export`，CSV / JSON 同源于 `report.get`）；可选 demo 模式
  （`[env.demo]`、演示账号破坏性操作 `403 demo_guarded`、每日 03:17 UTC 重置与
  电商搜索种子场景）。

### Fixed

- 关闭 `experiment.update` 的 update↔update 配置版本竞态。
- 补齐事件入队 128 KiB 守卫、`link.qjFail` 逃生口与 QJ 配置原子写入。

[Unreleased]: https://github.com/zecynx/TrafficLab/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/zecynx/TrafficLab/compare/v0.2.0...v1.0.0
[0.2.0]: https://github.com/zecynx/TrafficLab/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/zecynx/TrafficLab/releases/tag/v0.1.0
