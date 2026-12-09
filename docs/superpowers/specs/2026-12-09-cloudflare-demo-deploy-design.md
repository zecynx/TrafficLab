# TrafficLab Cloudflare Demo 部署设计（免费计划 / 仅 demo / tag 触发）

日期：2026-12-09
状态：已确认（实现计划：`docs/superpowers/plans/2026-12-09-cloudflare-demo-deploy.md`）
范围：把当前 `main`（`7a98609`）部署成一个公开的 demo Worker，用于展示 Landing Page 与工作台页面；不进入真实生产，不购买 Cloudflare 付费计划，只使用 Cloudflare 免费额度（含 Queues 免费额度）。

## 1. 背景与意图

M8/M9 已完成并合并，`main` 尚未部署到 Cloudflare。现有 CI 的 tag 语义是：

- `v*` tag 同时触发 `publish-npm` 与 `deploy`；
- `deploy` 对任意 tag 生效，默认部署非 demo 环境；
- tag 上仍会重跑 `test`、`build-web`、`docker`。

用户希望反过来：**tag 只作为 Cloudflare demo 部署的触发器**，CI 参考 QueryJudge（QJ）的成熟做法。demo 只展示 Landing Page 和工作台页面，不接真实事件管线，不投入生产，也不产生 Cloudflare 费用。

## 2. 目标

1. 推送 `v*` tag 后，GitHub Actions 自动把 Web 静态资源与 Worker API 发布为 `trafficlab-demo`，无需手动 `wrangler deploy`。
2. demo 在 **Workers Free** 计划上可用：D1 + KV + Queues 免费额度，不依赖付费 CPU 配额。
3. 部署复用 QJ 的 `preflight` + `web-dist` artifact 模式：tag 优先复用同一 commit 在 `main` 上已通过的 CI；`main` 红了拒绝部署；找不到绿色 run 才在 tag 上回退跑检查。
4. 首次部署有一条可执行的一次性 provisioning runbook，包含资源创建、ID 回填、secrets、首次 seed 与 smoke。
5. 默认环境、自托管 Worker、Node/SQLite 服务器的现有行为不被改变；仅 `DEMO_MODE=true` 的 demo 走新分支。

## 3. 非目标

- 不部署默认（非 demo）Cloudflare 环境。
- 不购买 Cloudflare 付费计划或 Queues 超额操作；demo 只使用免费额度，不接真实生产流量。
- 不购买 Workers Paid、不申请提高 CPU 限制。
- 不在 tag 上发布 npm；npm 发布从 tag 流程中移除，改为按需手动执行（本次不新增 npm 发布 workflow）。
- 不配置自定义域名；demo 使用 `trafficlab-demo.<account>.workers.dev`。
- 不做多实例、HA、真实流量压测或 SLA。
- 不改变 Node + SQLite 自托管路径，也不改变默认环境的 Argon2 密码哈希。

## 4. 反目标

- demo 不应因为免费计划 CPU 限制而无法登录或完全空白。
- 不应静默丢弃事件后让用户以为事件管线可用。
- 不应把 demo 的弱哈希泄漏到非 demo 部署；Queue 使用与默认环境相同的适配，不引入 demo 专用队列逻辑。
- 不应让 tag 再承担 npm 发布语义。
- 不应让首次部署依赖“先推 main 再推 tag”的顺序记忆；tag push 本身必须能工作。

## 5. 约束与事实

- Workers Free：**10 ms CPU/请求**、100k 请求/天、5 个 Cron Trigger/账户；Cron 同为 10 ms CPU。
- 本机实测：Argon2 哈希 166 ms、校验 144 ms；`seedDemo` 约 20 ms CPU（含本地 SQLite 开销）。
- Cloudflare Queues 自 2026-02 起在 Free 计划提供 10k ops/天；demo 使用一个 `event-ingest` queue，轻量事件上报在免费额度内。
- D1/KV 免费额度足够 demo；demo 资源与默认环境共用一套 D1/KV。
- `packages/worker/wrangler.toml` 中的 D1 `database_id` 与 KV `id` 仍是占位值，Cloudflare 资源尚未创建。
- QJ 的 CI 已实现 `preflight`、artifact 复用、tag 拒绝红灯 main、`wrangler d1 migrations apply` → `wrangler deploy --env demo` 的顺序，可直接借鉴。
- 当前 demo 登录由 Landing Page 的固定账号按钮调用 `POST /v1/auth/login`，走 `PasswordHasher.verify`；这是 10 ms CPU 下最先失败的路径。

## 6. 方案比较与选择

### 6.1 CI 结构

- **A（选定）单 workflow，QJ 同构**：在现有 `ci.yml` 内增加 `preflight`、条件化 `test/build-web`、tag-only `deploy`。复用 main 的 `web-dist`；tag 不跑 Docker、不跑 npm。
- B 拆分 `ci.yml` + `deploy-cloudflare.yml`：tag 语义更干净，但多一个 workflow、跨 workflow 查询和重复 setup。
- C 最小改动：只把 deploy 改成 demo、把 npm 摘掉；tag 仍重跑整套测试与 Docker，慢且与 QJ 不一致。

理由：用户明确要求参考 QJ；A 是 QJ 已验证的路径，改动集中在一个文件。

### 6.2 demo 资源

- **A（选定）复用一套 D1/KV/Queue**：只创建 `trafficlab` D1、`SESSIONS` KV 与 `event-ingest` queue；顶层与 `[env.demo]` 指向同一组资源。只部署 demo，不产生第二套空资源。
- B 独立 demo 资源：`trafficlab-demo` D1/KV/`event-ingest-demo`；为未来默认环境并存留空间，但首次 provisioning 和迁移维护翻倍。

理由：Cloudflare 上只会有 demo 实例；QJ 的 demo 环境也复用同一套底层资源。

### 6.3 demo 登录在免费计划下

- **A（选定）demo 专用轻量 PasswordHasher**：`DEMO_MODE=true` 时使用 PBKDF2-SHA256（1,000 次迭代），默认环境继续 Argon2。演示密码本来就是公开的 `demo2026`，这不是安全边界。
- B 新增 demo-only 一键登录端点：跳过密码校验直接建 session；体验更好，但要改 core 路由、Landing Page 和测试，范围更大。
- C 继续 Argon2，指望免费计划的偶发超限宽容：登录会稳定超过 10 ms，不可靠。

### 6.4 首次 demo 数据

- **A（选定）CI 生成 seed SQL 并导入 D1**：在 GitHub runner 上用 SQLite + `seedDemo` 生成只含数据的 SQL，经 `wrangler d1 execute --file` 写入远程 D1。绕开 Worker 10 ms CPU，首次部署即可看到完整工作台。
- B 只依赖 `POST /v1/demo/reset` 或每日 Cron：seed 约 20 ms CPU，免费计划上有失败风险，首次打开可能空白。
- C 手工在本地 seed 后导出/导入：可行但不可重复，不适合 CI。

保留 A 的同时，`POST /v1/demo/reset` 仍然存在，作为手动/运维 best-effort；每日 Cron 在 demo 环境关闭，CI seed 是唯一权威的 demo 数据来源。

### 6.5 npm 发布

选定：从 tag 触发器中移除 `publish-npm`。tag 只部署 Cloudflare demo；npm 发布改为按需手动（保留 `scripts/check-release-versions.mjs` 供手动发布前校验），本次不新增自动 npm workflow。

## 7. 详细设计

### 7.1 Cloudflare 资源与 `wrangler.toml`

一次性创建：

```bash
pnpm --filter worker exec wrangler d1 create trafficlab
pnpm --filter worker exec wrangler kv namespace create SESSIONS
pnpm --filter worker exec wrangler queues create event-ingest
```

将输出的 `database_id` / `id` 同时填入：

- 顶层 `[[d1_databases]]` / `[[kv_namespaces]]`（本地 dev 与默认配置仍可用）；
- `[env.demo]` 的 `[[env.demo.d1_databases]]` / `[[env.demo.kv_namespaces]]`（同一组 id）。

Queue 使用同一个 `event-ingest` 名称；demo 的 producer/consumer 直接复用顶层声明，不创建 `event-ingest-demo`。

两处 `database_name` 都写 `trafficlab`，`[env.demo]` 不再保留 `trafficlab-demo` 这个独立数据库名；实际资源只有一份 `trafficlab`。

`[env.demo]` 的最终形态：

- `name = "trafficlab-demo"`；
- `[env.demo.vars] DEMO_MODE = "true"`；
- `[[env.demo.queues.producers]]` / `[[env.demo.queues.consumers]]` 指向共享的 `event-ingest`（与顶层相同参数）；
- `[env.demo.triggers] crons = []`（demo 不跑任何 Cron；每日 reseed 在免费计划上有中途超时清空数据的风险，改由 CI 部署时重置）；
- `[env.demo.assets]` 指向 `../web/dist`，SPA fallback 不变。

顶层 queue 声明同时服务本地 Miniflare、worker 测试与 demo；`event-ingest` 需要在首次部署前创建一次（免费计划支持）。

已用临时配置执行 `wrangler deploy --env demo --dry-run` 验证：`crons = []` 被 Wrangler 接受、demo 正确映射 `EVENTS_QUEUE`（`event-ingest`）、bundle 约 252 KiB gzip（免费计划 3 MiB 压缩限制内），资源为 D1 / KV / Queue / Assets / DEMO_MODE。

Secrets（demo 环境）：

```bash
pnpm --filter worker exec wrangler secret put CREDENTIAL_KEY --env demo
pnpm --filter worker exec wrangler secret put DEMO_RESET_TOKEN --env demo  # 可选
```

`CREDENTIAL_KEY` 用于 M5 连接器；未配置时保持既有 fail-closed 行为。`DEMO_RESET_TOKEN` 只影响手动 reset，CI seed 不依赖它。

### 7.2 Worker demo 运行时

**Queue**

- `Env.EVENTS_QUEUE` 保持必填；`buildServices(env)` 继续把 `env.EVENTS_QUEUE` 映射为 `Services["eventsQueue"]`。
- demo 与默认环境共用 `event-ingest`，事件上报、Queue consumer 的 claim→aggregate 逻辑不变。
- 免费计划下 Queue consumer 同样受 10 ms CPU 限制；demo 只做轻量展示，事件管线属于 best-effort，失败不影响 Landing/工作台读取 seed 数据。

**demo 密码哈希**

- 新增 core 模块 `packages/core/src/auth/demo-password.ts`，导出 `createDemoPasswordHasher(): PasswordHasher`。
- 算法：PBKDF2-SHA256，1,000 次迭代，16 字节随机 salt，32 字节输出；编码格式 `pbkdf2-sha256$1000$<base64url salt>$<base64url hash>`；`verify` 解析格式并做常数时间比较，格式错误返回 `false`。
- 该模块只使用 WebCrypto（Worker 与 Node 22 都可用），不引入 Cloudflare 专有 API。
- `packages/worker/src/adapters/cloudflare/services.ts`：先计算 `config`；`config.demoMode ? createDemoPasswordHasher() : { hash: hashPassword, verify: verifyPassword }`。
- 默认环境、worker 测试、Node server 继续使用 Argon2；demo D1 与默认环境不混用（Cloudflare 上只有 demo）。

**保留的 demo 行为**

- `/v1/demo/status` 仍返回 `{demo:true, resetCron:"17 3 * * *"}`（这是代码常量，不代表本部署实际启用了 Cron；README 说明 demo 不跑 Cron）；
- `/v1/demo/reset` 仍受 `DEMO_RESET_TOKEN` 保护，但免费计划上可能因 CPU 超限失败；CI seed 不依赖它。

### 7.3 首次 seed：CI 生成 SQL

新增 server 侧脚本（例如 `packages/server/scripts/demo-seed-sql.ts`，通过 `tsx` 执行）：

1. 在临时目录创建 SQLite 文件，调用 `openDatabase` + `migrateDatabase` 应用 core 迁移；
2. 用 `createDemoPasswordHasher()` 调用 `seedDemo(db, hasher)`；
3. 用 `better-sqlite3` 逐表 `SELECT *` 序列化为 SQL（等价于 `.dump --data-only`，避免依赖外部 `sqlite3` CLI）；
4. 跳过 `__drizzle_migrations` 与 `sqlite_*` 表；
5. 在文件头加 `PRAGMA defer_foreign_keys=ON;`；
6. 生成“先清空、再插入”的 SQL：按依赖逆序 `DELETE FROM` 所有应用表，再按正序插入；这样每次部署都会刷新 demo 数据，旧的 Argon2 hash、过期 rollup 不会残留；
7. 输出到参数指定路径。

因为 Cloudflare 上只部署 demo，`trafficlab` D1 是**专用 demo 库**；整库清空是可接受的。若未来要部署默认环境，必须另建数据库，不能复用 demo 库。CI 在远程迁移之后执行：

```bash
pnpm --filter @trafficlab/server demo:seed-sql -- --out /tmp/demo-seed.sql
pnpm --filter worker exec wrangler d1 execute DB --remote --env demo --file /tmp/demo-seed.sql --yes
```

这样每次部署都会刷新数据，且不依赖 Worker CPU 完成 seed。脚本的 SQL 生成与导入在本地/CI 验证；D1 的 `defer_foreign_keys` 已确认支持。

本地原型已验证：`seedDemo` 生成 217 条 `INSERT`（含需过滤的 `__drizzle_migrations` 行），导出并应用到全新 SQLite 后得到 demo tenant 1 条、users 2 条、rollups 168 条，外键与删/插流程均可工作。

### 7.4 CI 设计（QJ 同构）

`on`：`push`（所有 branch + `v*` tag）、`pull_request`。

`concurrency`：workflow 级按 repository + ref 分组，tag run 不取消（`cancel-in-progress: ${{ !startsWith(github.ref, 'refs/tags/') }}`）；`deploy` job 另加 `concurrency: { group: deploy-demo, cancel-in-progress: false }`，保证两个不同 tag 不会并发迁移/seed/部署同一套 D1 与 Worker。

新增 `preflight`（仅 tag）：

- `permissions: actions: read, contents: read`；
- 用 `gh run list --workflow ci.yml --commit "$GITHUB_SHA" --branch main --limit 1 --json databaseId,status,conclusion` 查找同 commit 的 main run；
- 绿色 → `mode=reuse` + `run_id`；
- 红/失败 → 直接失败，拒绝部署；
- 未找到 → `mode=local`，tag 自己跑检查；
- 等待窗口约 10 分钟，每 15 秒轮询；窗口结束时仍未完成 → 失败并提示稍后重跑，不降级为 local（避免和可能变红的 main 赛跑）。

`test` / `build-web`：

- 非 tag 正常跑；
- tag 且 `mode=reuse` → 跳过；
- tag 且 `mode=local` → 正常跑；
- `build-web` 在 main push 或 tag local 时上传 `web-dist` artifact（`if-no-files-found: error`）。

`docker`：只在非 tag 运行，保留现有 smoke 校验；tag 不构建镜像、不推 GHCR。

`deploy`（仅 `v*` tag）：

- `needs: [preflight, test, build-web]`，`if: always() && !cancelled() && startsWith(github.ref, 'refs/tags/v') && needs.preflight.result == 'success' && (needs.preflight.outputs.mode == 'reuse' || (needs.preflight.outputs.mode == 'local' && needs.test.result == 'success' && needs.build-web.result == 'success'))`；local 模式下任何检查失败都不得部署；
- `permissions: contents: read, actions: read`（跨 run 下载 artifact 需要）；
- secrets gate：`CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` 缺失时打印 notice 并跳过，不失败；
- 下载 artifact：`mode=reuse` 用 `run-id` 下载 main 的 `web-dist`；`mode=local` 下载本 run 的 artifact；
- artifact 下载失败（如过期）时回退执行 `pnpm --filter web build`，不重新跑测试；
- `pnpm install --frozen-lockfile`；
- `pnpm --filter worker exec wrangler d1 migrations apply DB --remote --env demo --force`；
- 生成并导入 seed SQL（7.3）；
- `pnpm --filter worker exec wrangler deploy --env demo`；
- 解析部署 URL：优先用仓库变量 `DEMO_URL`；未设置时调用 Cloudflare API
  `GET /accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain`，拼出
  `https://trafficlab-demo.<subdomain>.workers.dev`；
- smoke：`curl` 上述 URL 的 `/v1/health`、`/`（HTML）、`/v1/demo/status`（`demo:true`）；
  再用 `demo-admin@trafficlab.dev` / `demo2026` 调 `POST /v1/auth/login`，断言 200 且返回 session cookie（同时验证 demo hasher 与 CI seed 一致）；失败 dump 输出并退出非零。

`publish-npm`：从 `ci.yml` 删除。`check-release-versions.mjs` 保留，README/CONTRIBUTING 说明 npm 发布改为手动。

### 7.5 首次 provisioning runbook

1. 确认 Cloudflare 账号为 Workers Free（无需付费）；安装/登录 wrangler。
2. `wrangler d1 create trafficlab` → 回填 `database_id`（顶层 + demo）。
3. `wrangler kv namespace create SESSIONS` → 回填 `id`（顶层 + demo）。
4. `wrangler queues create event-ingest`（免费计划支持；demo 与默认共用）；确认 `[env.demo]` 的 producer/consumer 指向该队列，且 `[env.demo.triggers] crons = []`。
5. `wrangler secret put CREDENTIAL_KEY --env demo`（`openssl rand -hex 32`）；可选 `DEMO_RESET_TOKEN`。
6. GitHub repo secrets：`CLOUDFLARE_API_TOKEN`（Workers/D1/KV/Queues 编辑权限）、`CLOUDFLARE_ACCOUNT_ID`。
7. 本地验证：`pnpm test`、`pnpm --filter worker exec wrangler deploy --env demo --dry-run`（确认 demo 映射 `event-ingest`、无 cron、bundle 可构建）。
8. 推 tag：`git tag v1.0.0 && git push origin v1.0.0`；或对已存在的 tag 重跑 workflow。
9. 部署后 smoke：`/v1/health`、`/`、`/v1/demo/status`；用 Landing Page 的 demo 按钮登录 `demo-admin@trafficlab.dev` / `demo2026`，检查 `/overview`、实验详情、报告页；可轻量调用 event ingest 验证 Queue 管线（失败不影响页面展示）。
10. 若登录出现 `1102 exceeded CPU`：优先检查 `DEMO_MODE` 是否生效、是否误部署了默认环境；seed 已由 CI SQL 绕过 Worker CPU，demo 也不跑每日 Cron。

### 7.6 文档

- `README.md`：
  - 更新「当前进度」为 M9 已合并、Cloudflare 上只提供 demo（未部署默认环境）；
  - 新增/改写「Cloudflare demo 部署」：tag 语义、免费计划限制、Queues 免费额度与共享 `event-ingest`、共享 D1/KV、workers.dev、首次 provisioning、seed、smoke；
  - 说明 npm 发布不再由 tag 触发；
  - 保留 Node/Docker 自托管章节。
- `CONTRIBUTING.md`：CI 结构、tag 部署、手动 npm 发布、免费计划注意事项。
- `CHANGELOG.md`：新增 demo 部署与 CI 变更条目（版本号是否需要 bump 由实施者按现有发布口径决定；本次不强制新版本）。

### 7.7 测试与验证

- core：`demo-password.test.ts`（hash/verify、错误密码、格式错误、迭代参数）。
- worker：`adapter.test.ts` 增加
  - `DEMO_MODE=true` 时 `passwords.hash` 返回 `pbkdf2-sha256$` 前缀；
  - 默认环境仍映射 `EVENTS_QUEUE` 原 binding，且 demo 也映射同一 `event-ingest` 队列。
- server：`demo-seed-sql` 脚本测试（生成文件包含 demo tenant/users/rollups，应用到全新 SQLite 成功，重复应用后仍只有一份 demo 数据）。
- CI：YAML 解析、`wrangler deploy --env demo --dry-run`、`pnpm -r test`、core/worker/server tsc、boundary gate。
- 部署后：health / root / demo status / demo 登录 / overview / 实验详情 / 报告页。

## 8. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 10 ms CPU | 登录 1102 | demo-only PBKDF2（~1 ms）；默认环境不变 |
| seed CPU | 首次空白 | CI 生成 SQL 直接导入 D1，绕开 Worker CPU |
| 每日 Cron 中途超时 | demo 数据被清空 | demo 环境 `crons = []`；每次部署由 CI 重置 |
| 免费 Queues 额度 / consumer CPU | 事件上报在免费额度或 10 ms CPU 下失败 | demo 只做轻量演示；事件管线 best-effort；页面数据来自 seed，不受影响 |
| 免费 D1/KV 配额 | 高流量时失败 | demo 仅展示，无真实流量；文档标注限额 |
| tag 无 main CI | 未测试代码被部署 | preflight 未找到绿色 run 时回退在 tag 上跑全套检查；红灯拒绝 |
| main CI 超时/artifact 过期 | 部署卡住或失败 | preflight 超时直接失败并提示重跑；artifact 下载失败回退本地 web build |
| 并发 tag | 迁移/seed/部署竞态 | `deploy` job 使用全局 `deploy-demo` concurrency，串行执行 |
| 共享 D1/KV/Queue | 未来默认环境与 demo 数据/consumer 冲突 | 当前只部署 demo；Cloudflare 每个队列只允许一个 consumer；文档明确默认环境需另建资源且不要与 demo 同时部署 |
| 首次 provisioning 手工步骤多 | 漏填 ID/secret | runbook 清单 + dry-run + smoke |
| npm 发布被移除 | sdk/mcp 暂不能自动发版 | 保留手动脚本与文档；后续可另加 `workflow_dispatch` |

## 9. 交付物

1. `packages/worker/wrangler.toml` demo 环境调整（共享 `trafficlab` D1/KV 与 `event-ingest` queue、`crons = []`）。
2. `packages/core/src/auth/demo-password.ts` + 测试 + exports。
3. `packages/worker/src/adapters/cloudflare/services.ts` demo hasher 选择 + 测试（Queue 映射保持现状）。
4. `packages/server/scripts/demo-seed-sql.ts` + `package.json` script + 测试（清空 + 插入的 demo 数据集）。
5. `.github/workflows/ci.yml` QJ 式改造（preflight / artifact 复用与回退 / tag-only demo deploy / 全局 deploy 并发 / 移除 npm tag job）。
6. `README.md`、`CONTRIBUTING.md`、`CHANGELOG.md` 文档与 runbook。
7. 验证记录：本地套件、dry-run、首次真实部署的 smoke。

## 10. 留给实施者的细节

- `preflight` 的轮询次数/间隔、`gh run list` 的 JSON 解析方式，以及 artifact 下载失败时回退 web build 的具体步骤。
- artifact 名称与上传/下载路径（建议 `web-dist` / `packages/web/dist`）。
- seed SQL 脚本的 CLI 参数、临时目录清理、`__drizzle_migrations` 过滤、应用表清单与删/插顺序；需验证 `wrangler` 接受 `[env.demo.triggers] crons = []`（若不接受，改用一个不触发实际工作的低频表达式并记录）。
- `demo-password.ts` 的 base64url 编解码与常数时间比较实现。
- 是否在 `CHANGELOG` 为本次部署变更单独记一条、是否 bump 版本。
