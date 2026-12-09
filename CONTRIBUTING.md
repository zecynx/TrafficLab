# Contributing to TrafficLab

感谢参与 TrafficLab。本文覆盖本地环境、测试、数据库迁移、提交规范、发布、demo
重置与安全约定；产品与架构说明见 [README](README.md)，设计文档见 [docs](docs/)。

## 环境

- Node.js **≥ 22.12**（仓库 `.nvmrc` 为 `22`）
- pnpm **10**（`packageManager` 固定为 `pnpm@10.30.3`；建议 `corepack enable`）
- 本地开发使用 Miniflare 模拟的 D1 / KV / Queue，不需要 Cloudflare 账号或联网
- 部署与远程迁移需要 [wrangler](https://developers.cloudflare.com/workers/wrangler/) CLI
  与 Cloudflare 凭据
- Node + SQLite 自部署需要 Node **≥ 22.12**；`better-sqlite3` 首次构建还需要
  `python3` / `make` / `g++`。Docker 构建已包含这些工具链

```bash
pnpm install
pnpm --filter worker exec wrangler d1 migrations apply DB --local
pnpm --filter web build          # wrangler 的 ASSETS 目录必须存在
pnpm --filter worker dev         # http://localhost:8787
```

前端热更新另开一个终端：`pnpm --filter web dev`（`http://localhost:5173`，`/v1` 及冻结别名 `/api` 代理到 8787）。
首次打开会进入 `/setup`，首个注册用户成为该租户的 `tenant_admin`。

姐妹项目连接器与 demo 手动重置使用本地 secret：复制
`packages/worker/.dev.vars.example` 为 `packages/worker/.dev.vars`（已被忽略），按需填入
`CREDENTIAL_KEY` / `DEMO_RESET_TOKEN`。**不要把 `.dev.vars` 提交到仓库。**

## 测试

提交前至少跑与改动相关的测试；合并前跑全量串行测试（CI 同款）：

```bash
pnpm -r --workspace-concurrency=1 test          # core + worker + server + web + sdk + mcp
pnpm --filter worker test test/<file>.test.ts   # 单个 worker 测试文件
pnpm --filter @trafficlab/core test             # core 领域 / 契约测试
pnpm --filter @trafficlab/server test           # Node + SQLite server 测试
pnpm check:core-boundary                        # core 平台中立门禁
pnpm test:core-boundary                         # 门禁自身的 fixture 测试
pnpm --filter worker exec tsc --noEmit
pnpm --filter @trafficlab/core exec tsc --noEmit
pnpm --filter @trafficlab/server exec tsc --noEmit
pnpm --filter @trafficlab/sdk exec tsc --noEmit
pnpm --filter @trafficlab/mcp exec tsc --noEmit
pnpm --filter web build
```

约定：

- **core 边界**：`packages/core` 必须平台中立，不能导入 `@cloudflare/*` /
  `cloudflare:workers` / `drizzle-orm/d1`，也不能调用 `db.batch(`、`.run(sql`、
  `.all(sql`。新增宿主能力时通过 `packages/core/src/ports.ts` 的端口（`Database` /
  `SessionStore` / `PasswordHasher` / `JobQueue`）注入，并在 worker / server 各自实现适配器；
  `pnpm check:core-boundary` 必须在提交前通过。

- worker 测试预算为 `testTimeout: 20s` / `hookTimeout: 30s`；新增重型用例不要绕过该预算，
  也不要为了抢时间在 CI 里并行 workspace。
- 分桶实现改动后必须同步测试向量并确认无漂移：
  `node scripts/sync-bucketing-vectors.mjs && git diff --exit-code packages/worker/src/bucketing/vectors.ts`。
  任何实现差异都应修实现，**不能修改已冻结的 `bucketing-vectors/v1.json`**。
- 修复 bug 时先写能复现的失败测试，再改实现；不要只改断言让测试变绿。
- Web 测试默认在 happy-dom 下运行（`vitest run --passWithNoTests`）。

## 数据库迁移

Schema 定义在 `packages/core/src/db/schema.ts`，迁移文件在
`packages/core/drizzle/`（Drizzle SQLite）。

```bash
# 生成新迁移（改完 schema 后）
pnpm --filter @trafficlab/core exec drizzle-kit generate

# 本地应用
pnpm --filter worker exec wrangler d1 migrations apply DB --local

# 检查迁移清单（CI 同款）
pnpm --filter worker exec wrangler d1 migrations list trafficlab --local
```

- 迁移必须向前兼容已部署代码：先加列 / 加表，再在新版本代码里使用；删除或重命名列
  需要跨版本的两步发布。
- 不要手改已发布的迁移文件；修正用新迁移。
- 生产部署顺序固定为「远程迁移 → 构建 web → `wrangler deploy`」，统一走
  `bash packages/worker/scripts/deploy.sh`，不要单独 `wrangler deploy`。
- Node + SQLite server 启动时自动建库并应用 `packages/core/drizzle` 中尚未执行的迁移
  （`DATABASE_PATH` + `MIGRATIONS_DIR`）；同一份迁移既服务 D1 也服务 SQLite，新增迁移
  必须同时保持两种宿主可用。升级前先备份，单实例不要共享 `/data`。

## Docker / Node 自部署

```bash
# 构建并运行 Node 22 + SQLite 单容器（SQLite 持久化到 /data）
docker build -t trafficlab:local .
docker run -d --name trafficlab --restart unless-stopped \
  -p 3000:3000 -v trafficlab-data:/data \
  -e CREDENTIAL_KEY="$(openssl rand -hex 32)" trafficlab:local
curl -fsS http://localhost:3000/v1/health

# 不用 Docker 时直接运行同一份构建产物
pnpm --filter web build
pnpm --filter @trafficlab/server build
PORT=3000 HOST=127.0.0.1 DATABASE_PATH=./data/trafficlab.db \
  MIGRATIONS_DIR=packages/core/drizzle STATIC_DIR=packages/web/dist \
  node packages/server/dist/server.mjs
```

- 单实例约束：SQLite、进程内事件队列与 Cron 都假定只有一个进程在写；不要对同一
  `/data` 起多个副本。需要多副本 / 高可用请使用 Cloudflare Worker + D1。
- 容器以非 root 用户运行，只有 `/data` 可写；bind mount 时需保证宿主目录对 UID 1000 可写。
- 镜像部署到不同 CPU 架构时用 `docker build --platform linux/amd64`（或 buildx）构建；
  CI 的 `docker` job 会构建镜像、等待 `/v1/health`、校验非 root / SQLite 落盘 / 重启后数据保留。
- 更完整的变量、备份与恢复说明见 README 的「Docker 自部署（Node + SQLite）」。

## 提交规范

使用 Conventional Commits 风格，主题行英文、祈使句、不超过约 72 字符：

```text
feat(web): add public landing and logged-in dashboard
fix(worker): revoke sessions on password reset
docs: document v0.2.0 release flow
test: add worker timeout budget and serialize CI tests
chore(release): prepare v0.2.0 with npm publish workflow
```

- 常用类型：`feat` / `fix` / `docs` / `test` / `chore` / `refactor` / `perf`。
- 作用域可用包名或领域：`worker`、`web`、`sdk`、`mcp`、`api`、`auth`、`export`、
  `assignment`、`demo`、`release`。
- 一个提交只做一件事；格式化 / 重排等无行为变更尽量单独提交。
- 不要提交生成物（`dist/`、`.wrangler/`）、`.dev.vars*`（示例除外）、日志或真实凭据。
- 修改行为时同步更新 README / CHANGELOG 的相关条目。

## 发布

发布以 tag 为唯一契约：当前发布为 `v1.0.0`（历史版本 `v0.2.0`）。tag 去掉 `v` 后必须等于
`@trafficlab/sdk` 与 `@trafficlab/mcp` 的 `package.json.version`；私有包
（root / `worker` / `web` / `@trafficlab/core` / `@trafficlab/server`）版本只作记录，
不参与 npm 发布，其中 core / server 保持 `0.0.0`。

```bash
# 1. 更新版本与 CHANGELOG
#    root / worker / web / sdk / mcp 的 version 均为 1.0.0
#    CHANGELOG 增加对应版本小节

# 2. 校验 tag 与发布包版本
node scripts/check-release-versions.mjs v1.0.0

# 3. 本地验证
pnpm -r --workspace-concurrency=1 test
pnpm check:core-boundary
pnpm --filter @trafficlab/core exec tsc --noEmit
pnpm --filter @trafficlab/server exec tsc --noEmit
pnpm --filter @trafficlab/sdk build
pnpm --filter @trafficlab/mcp build
pnpm --filter web build

# 4. 提交后打 tag 并推送
git tag v1.0.0
git push origin v1.0.0
```

tag push 触发 `.github/workflows/ci.yml`：

1. `test` 与 `build-web` 必须通过；
2. `publish-npm` 校验版本、构建 SDK / MCP，并在配置了 `NPM_TOKEN` 时发布；
   - secrets 缺失时打印 `::notice::` 并以 0 退出，不会让 CI 变红；
   - 该版本已存在于 npm 时跳过，重复推送 tag 是安全的；
3. `deploy` 在配置了 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` 时执行
   `deploy.sh`（远程迁移 → 构建 web → 发布 Worker）；缺失时同样打印提示并跳过。

发布后：

- 在 GitHub Releases 粘贴 CHANGELOG 对应小节；
- 确认 `npm view @trafficlab/sdk version` / `npm view @trafficlab/mcp version` 与 tag 一致；
- 需要时按 [README 的「D1 备份」](README.md#d1-备份) 在变更前后各导出一份数据库。

## demo reset

demo 模式是可选能力，只有 `DEMO_MODE === "true"`（`[env.demo.vars]`）时生效。日常
重置由 `[env.demo.triggers]` 的 `17 3 * * *`（每天 03:17 UTC）执行；新实例或本地演练
可用 token 保护的手动端点立即播种：

```bash
# 本地演练
pnpm --filter worker exec wrangler d1 migrations apply DB --local --env demo
pnpm --filter worker exec wrangler dev --env demo --test-scheduled
curl "http://localhost:8787/__scheduled?cron=17+3+*+*+*"

# 配置 DEMO_RESET_TOKEN 后（本地 .dev.vars.demo 或生产 secret）
curl -X POST http://localhost:8787/v1/demo/reset \
  -H "Authorization: Bearer $DEMO_RESET_TOKEN"
```

- `GET /v1/demo/status` 公开，非 demo 部署返回 `{ "demo": false }`。
- `POST /v1/demo/reset` 仅在 demo 模式可用；未配置 token 返回
  `503 demo_reset_not_configured`，token 错误返回 `401 unauthorized`，非 demo 返回 `404`。
- 重复调用是安全的：先清空 demo 租户范围的数据，再按确定性种子重建；其他租户不受影响。
- demo 账号是公开凭据（`demo-admin@trafficlab.dev` / `demo-experimenter@trafficlab.dev`，
  密码 `demo2026`），不要复用到真实租户；破坏性操作由 `DEMO_GUARDED_ACTIONS` 拦截。

## 安全

- **不要提交凭据**：`CREDENTIAL_KEY`、`NPM_TOKEN`、Cloudflare token、API token、
  `.dev.vars`、真实 webhook URL 都不进仓库、日志、测试快照或导出包。
- 生产 secret 通过 `wrangler secret put <NAME>` 注入（默认环境与 `[env.demo]` 各自一份）；
  CI 只从 GitHub Actions secrets 读取。
- `CREDENTIAL_KEY` 是 AES-256-GCM 主密钥，用于加密姐妹项目 link token。更换密钥会让既有
  密文全部无法解密，需要重新录入 token；轮换前先评估影响。
- API token 只存哈希、明文仅创建时返回一次；泄露后立即在 `/settings/tokens` 吊销。
  token 继承所属用户角色，Agent 应使用最小权限的专用账号。
- 漏洞报告流程见 [SECURITY.md](SECURITY.md)；不要在公开 issue 中贴出利用细节或凭据。
