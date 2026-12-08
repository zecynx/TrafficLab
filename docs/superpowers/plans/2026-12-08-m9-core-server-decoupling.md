# M9 Core/Server 平台解耦 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按 QueryJudge 的 `core / worker / server` 架构解耦 TrafficLab：领域与路由进入平台中立的 `packages/core`，worker 收敛为 Cloudflare 适配器，新增 Node 22 + SQLite + Docker 自部署运行时，行为冻结。

**Architecture:** `core` 只依赖端口（`Database` / `SessionStore` / `JobQueue` / `PasswordHasher` / `CoreConfig`），不 import Cloudflare；`worker` 注入 D1/KV/Queue/Cron 适配；`server` 注入 better-sqlite3/SQLite session/进程内队列/调度器；两端共用同一个 `createApp` 与 `/v1` + `/api` 路由。迁移文件迁到 `core/drizzle`，D1 与 SQLite 共用。

**Tech Stack:** TypeScript、Hono、Drizzle ORM、Cloudflare D1/KV/Queues、better-sqlite3、@hono/node-server、esbuild、Vitest、Docker、Node 22.12、pnpm 10。

**Spec:** `docs/2026-12-08-qj-architecture-parity-design.md`

## Global Constraints

- **行为冻结**：HTTP 路径、响应形状、状态码、错误码、权限、审计、trust、demo 守卫、`/v1` 与 `/api` 平价不得变化。
- `packages/core` 不得 import `@cloudflare/*`、`cloudflare:workers`、`drizzle-orm/d1`，不得出现 `db.batch(`、`.run(sql`；边界门禁与 fixture 测试必须拦截回退。
- 迁移文件从 `packages/worker/drizzle` 整体迁到 `packages/core/drizzle`；`wrangler.toml` 的 `migrations_dir` 与 worker 的 `readD1Migrations` 同步更新。D1 与 SQLite 共用同一份 SQL。
- 现有 worker 47 files / 432 tests 是行为回归网，必须保持全绿；core/server 新增测试，不要求把 432 个测试整体搬到 core。
- Node 22.12 用于 root/worker/server/CI；`better-sqlite3` 加入根 `package.json` 的 `pnpm.onlyBuiltDependencies`。
- Docker 运行时非 root，`/data` 持久卷；不得把 `.dev.vars`、`CREDENTIAL_KEY`、`DEMO_RESET_TOKEN` 打进镜像。
- M9 tag `v1.0.0`；`@trafficlab/sdk` / `@trafficlab/mcp` 版本必须等于 `1.0.0`。
- 每次提交只 `git add` 本任务文件；不要暂存工作区里用户正在修改的 `packages/web/src/pages/ExperimentDetailPage.vue` 与 `packages/web/src/pages/ExperimentDetailPage.test.ts`。
- 迁移只允许 `drizzle-kit generate`；不要手改 `drizzle/meta/_journal.json`。
- Postgres、`@trafficlab/api-client`、CLI、tenant import 是可选延伸，不阻塞 M9 完成。

## Review Focus

1. **双 runtime 行为漂移**：同一请求在 Worker 与 Node/SQLite 上必须返回相同的路径、状态码、错误码、审计与 demo 守卫；core 抽取不得改变现有 432 个 worker 测试的预期。
2. **D1 与 SQLite 的事务语义**：`unitOfWork` 必须保持 D1 `batch` 的原子性与结果顺序；`runSql` 的 `changes` 必须与 `.meta.changes` 等价；`returning`、`ON CONFLICT`、partial unique index 在两边一致。
3. **事件队列幂等**：SQLite 进程内队列必须保留“先 claim `event_dedup`、再聚合”的 at-most-once-after-claim 语义；重试不得双计，webhook 仍是 best-effort。
4. **Cron 语义**：server 调度器必须支持 `13,43 * * * *` / `23,53 * * * *` / `37 3 * * *` / `17 3 * * *`，且单实例运行；demo reset 仅 demo 模式执行。
5. **Docker 持久化与密钥**：容器重启后 `/data/trafficlab.db` 数据不丢；`CREDENTIAL_KEY` / `DEMO_RESET_TOKEN` 只来自环境变量/secret，不写入镜像或日志。

---

## File Structure

```
packages/core/
  package.json / tsconfig.json / vitest.config.ts
  drizzle/                         # 从 worker 迁入的唯一迁移目录
  src/
    index.ts                       # 公开导出
    runtime/{app,context,services}.ts
    db/{schema,database}.ts
    auth/{session,tokens}.ts
    security/{credentials,errors,index}.ts
    bucketing/{hash,resolve,allocate,vectors}.ts
    stats/{tests,uplift,special}.ts
    audit/log.ts
    domain/trust.ts
    reports/{analyze,compute,data}.ts
    demo/{gate,seed}.ts
    links/{orchestrate,qj-client}.ts
    export/{tar,tenant-export}.ts
    actions/{index,registry,dispatch,types,account,assignment,event,experiment,experiment-link,layer,link,member,metric,ops,report,token}.ts
    middleware/{auth,tenant,demo-guard}.ts
    routes/{actions,audit,auth,catalog,demo,events,export,tenant}.ts
    mcp/http.ts
    queues/event-ingest.ts
    cron/{cleanup,demo-reset,qj-sync,report-refresh}.ts
    errors.ts / validation.ts
  test/                            # Node + better-sqlite3 测试与 support
packages/worker/
  src/env.ts
  src/db/client.ts                 # D1 Database port
  src/adapters/cloudflare/{services,entry}.ts
  src/index.ts                     # thin entry
  src/**                            # 兼容 re-export shims（迁移期）
  wrangler.toml / vitest.config.ts
packages/server/
  package.json / tsconfig.json / vitest.config.ts
  src/config.ts
  src/db/sqlite.ts
  src/adapters/{sessions,queue,scheduler,passwords}.ts
  src/http/app.ts
  src/runtime/bootstrap.ts
  src/index.ts
  test/
Dockerfile / .dockerignore / scripts/
.github/workflows/ci.yml
```

---

### Task 1: Core 脚手架、schema/迁移、Database 端口

**Files:**
- Create: `packages/core/package.json`
- Create: `packages/core/tsconfig.json`
- Create: `packages/core/vitest.config.ts`
- Create: `packages/core/src/index.ts`
- Create: `packages/core/src/db/database.ts`
- Create: `packages/core/test/support/sqlite.ts`
- Move: `packages/worker/src/db/schema.ts` → `packages/core/src/db/schema.ts`
- Move: `packages/worker/drizzle` → `packages/core/drizzle`
- Move: `packages/worker/drizzle.config.ts` → `packages/core/drizzle.config.ts`
- Modify: `packages/worker/wrangler.toml`（`migrations_dir`）
- Modify: `packages/worker/vitest.config.ts`（`readD1Migrations` 路径）
- Modify: `packages/worker/src/db/schema.ts`（re-export shim）
- Modify: root `package.json`（`pnpm.onlyBuiltDependencies`）
- Test: `packages/core/test/db-port.test.ts`

**Interfaces:**
- Produces: `Database` / `DatabaseOperations` / `DatabaseBatch` / `DrizzleDb` / `attachDatabaseOps`；`CoreConfig`、`SessionStore`、`PasswordHasher`、`JobQueue<T>`；core 的 `schema` 导出。
- Consumes: 现有 21 张表的 Drizzle schema 与 11 个迁移。

- [ ] **Step 1: 建 core 包与测试配置**

`packages/core/package.json`：

```json
{
  "name": "@trafficlab/core",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./src/index.ts",
    "./db/schema": "./src/db/schema.ts",
    "./db/database": "./src/db/database.ts"
  },
  "scripts": {
    "test": "vitest run",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "drizzle-orm": "^0.45.4",
    "hono": "^4.13.0",
    "zod": "^4.6.7"
  },
  "devDependencies": {
    "@types/better-sqlite3": "^7.6.13",
    "better-sqlite3": "^13.2.0",
    "drizzle-kit": "^0.31.11",
    "typescript": "^5.9.3",
    "vitest": "^4.1.12"
  }
}
```

`tsconfig.json` extends `../../tsconfig.base.json`，`include: ["src", "test", "vitest.config.ts"]`，`types: ["node"]`。`vitest.config.ts`：

```ts
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], testTimeout: 20_000, hookTimeout: 30_000 },
});
```

根 `package.json` 的 `pnpm.onlyBuiltDependencies` 改为 `["esbuild", "workerd", "better-sqlite3"]`。

- [ ] **Step 2: 迁迁移与 schema**

Run:

```bash
mkdir -p packages/core
git mv packages/worker/drizzle packages/core/drizzle
git mv packages/worker/drizzle.config.ts packages/core/drizzle.config.ts
git mv packages/worker/src/db/schema.ts packages/core/src/db/schema.ts
```

`core/drizzle.config.ts` 的 `schema` 改为 `./src/db/schema.ts`，`out` 保持 `./drizzle`。
`packages/worker/wrangler.toml` 的 `migrations_dir = "../core/drizzle"`。
`packages/worker/vitest.config.ts` 的 `readD1Migrations(path.join(..., "../core/drizzle"))`。
`packages/worker/src/db/schema.ts` 写 `export * from "@trafficlab/core/db/schema";`。

- [ ] **Step 3: 写 Database 端口与 SQLite 测试支持**

`packages/core/src/db/database.ts`：

```ts
import type { SQLWrapper } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type * as schema from "./schema";

export type DrizzleDb = BaseSQLiteDatabase<"sync" | "async", unknown, typeof schema>;
export type QueryDb = Omit<DrizzleDb, "run" | "all">;
export type DatabaseBatch = BatchItem<"sqlite">;

export interface UnitOfWorkResult { changes: number; }
export interface DatabaseOperations {
  unitOfWork(build: (tx: DrizzleDb) => readonly DatabaseBatch[]): Promise<UnitOfWorkResult[]>;
  runSql(query: SQLWrapper): Promise<{ changes: number }>;
  allSql<T = unknown>(query: SQLWrapper): Promise<T[]>;
}
export type Database = QueryDb & DatabaseOperations;

export function attachDatabaseOps(db: DrizzleDb, ops: DatabaseOperations): Database {
  return Object.assign(db, ops) as Database;
}
```

`packages/core/test/support/sqlite.ts`：打开 `:memory:` better-sqlite3，`drizzle(raw, { schema })`，用 `migrate` 应用 `core/drizzle`；实现 `DatabaseOperations`：

```ts
const ops: DatabaseOperations = {
  async unitOfWork(build) {
    const statements = build(orm as unknown as DrizzleDb);
    if (statements.length === 0) return [];
    const results = raw.transaction(() =>
      statements.map((s) => (s as unknown as { run(): { changes: number } }).run()),
    )();
    return results.map((r) => ({ changes: r.changes }));
  },
  async runSql(query) { return { changes: orm.run(query).changes }; },
  async allSql<T>(query) { return orm.all(query) as T[]; },
};
```

导出 `openTestDb(): { raw; db: Database; close(): void }`。

- [ ] **Step 4: 写失败测试**

`packages/core/test/db-port.test.ts`：

- `openTestDb()` 后 `allSql(sql\`SELECT name FROM sqlite_master ...\`)` 返回 21 张业务表。
- `unitOfWork` 插入 tenant + user + membership，返回 3 个 `{ changes: 1 }`。
- `runSql` 更新 user name，返回 `{ changes: 1 }`；再查 `allSql` 得到新名字。
- 空 `unitOfWork` 返回 `[]`。

- [ ] **Step 5: 跑测试确认失败**

Run: `pnpm install && pnpm --filter @trafficlab/core test`
Expected: 模块/函数未定义，失败。

- [ ] **Step 6: 实现并跑通**

补齐 `src/index.ts` 导出（至少 database/schema/config/ports），`openTestDb` 实现；Run: `pnpm --filter @trafficlab/core test` → PASS。

- [ ] **Step 7: 验证 worker 迁移路径**

Run: `pnpm --filter worker test test/db.test.ts`
Expected: PASS（worker 通过 shim 读 core schema，迁移从 core 目录应用）。

- [ ] **Step 8: Commit**

```bash
git add packages/core packages/worker/wrangler.toml packages/worker/vitest.config.ts packages/worker/src/db/schema.ts package.json pnpm-lock.yaml
git commit -m "refactor(core): scaffold platform-neutral package and database port"
```

---

### Task 2: 纯领域迁移（security / bucketing / stats / errors / token helpers）

**Files:**
- Move: `packages/worker/src/security/*` → `packages/core/src/security/*`
- Move: `packages/worker/src/bucketing/{hash,resolve,allocate}.ts` → `packages/core/src/bucketing/`
- Move: `packages/worker/src/stats/*` → `packages/core/src/stats/`
- Move: `packages/worker/src/errors.ts` → `packages/core/src/errors.ts`
- Move: `packages/worker/src/validation.ts` → `packages/core/src/validation.ts`
- Create: `packages/core/src/auth/tokens.ts`（从 worker `auth/crypto.ts` 拆出 token helpers）
- Create: worker 侧 re-export shims（`src/security/*`、`src/bucketing/*`、`src/stats/*`、`src/errors.ts`、`src/validation.ts`、`src/crypto/credential.ts`）
- Test: `packages/core/test/bucketing.test.ts`、`packages/core/test/security.test.ts`

**Interfaces:**
- Produces: `bucketFor`、`resolveBucket`、`findFreeRange`、`subRanges`；`encryptCredential` / `decryptCredential` / `loadCredentialKey` 与错误类；`generateToken` / `hashApiToken` / `API_TOKEN_PREFIX`；`analyze` / `welchT` 等 stats 导出。
- Consumes: Task 1 的 `Database` 类型（这些模块本身不依赖 DB）。

- [ ] **Step 1: 写失败测试**

`bucketing.test.ts`：用 `readFileSync` 读取仓库根 `bucketing-vectors/v1.json`，对 100 条逐条 `expect(bucketFor(unitId, layerId, salt)).toBe(bucket)`。

`security.test.ts`：固定 key 加密后再解密得到原文；密文以 `enc:v1:` 开头；错误 key 解密抛 `CredentialDecryptionError`；缺 key 抛 `CredentialKeyMissingError`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @trafficlab/core test test/bucketing.test.ts test/security.test.ts`
Expected: 模块不存在。

- [ ] **Step 3: 迁移文件与拆分 token helpers**

用 `git mv` 移动上述目录/文件。`auth/crypto.ts` 拆分：

- `core/src/auth/tokens.ts`：`API_TOKEN_PREFIX`、`generateToken()`、`hashApiToken()`。
- `worker/src/auth/crypto.ts`：保留 `hashPassword`/`verifyPassword`（argon2-wasm-edge），并从 core re-export token helpers。

更新 worker 的 import（或通过 shim 保持旧路径）。`crypto/credential.ts` 改为 `export * from "@trafficlab/core/security";`。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @trafficlab/core test`
Run: `pnpm --filter worker test test/bucketing-hash.test.ts test/bucketing-resolve.test.ts test/crypto.test.ts test/credential.test.ts`
Expected: 全过。

- [ ] **Step 5: Commit**

```bash
git add packages/core/src packages/core/test packages/worker/src/security packages/worker/src/bucketing packages/worker/src/stats packages/worker/src/errors.ts packages/worker/src/validation.ts packages/worker/src/auth packages/worker/src/crypto
git commit -m "refactor(core): move pure domain and crypto into core"
```

---

### Task 3: DB 相关领域迁移（audit / trust / reports / demo / links / export）

**Files:**
- Move: `packages/worker/src/audit/log.ts` → `packages/core/src/audit/log.ts`
- Move: `packages/worker/src/domain/trust.ts` → `packages/core/src/domain/trust.ts`
- Move: `packages/worker/src/reports/*` → `packages/core/src/reports/`
- Move: `packages/worker/src/demo/{gate,seed}.ts` → `packages/core/src/demo/`
- Move: `packages/worker/src/links/{orchestrate,qj-client}.ts` → `packages/core/src/links/`
- Move: `packages/worker/src/export/*` → `packages/core/src/export/`
- Create: worker re-export shims
- Test: `packages/core/test/reports.test.ts`、`packages/core/test/demo-seed.test.ts`、`packages/core/test/tenant-export.test.ts`

**Interfaces:**
- Produces: `writeAuditLog(db: Database, entry)`；`resolveTrust(db, tenantId, def)`；`refreshReportSnapshot(db, experimentId)`、`computeReport`、`loadLiveReport`；`seedDemo(db, passwords: PasswordHasher)`；`isDemoMode(config: CoreConfig)`、`isDemoGuarded(config, db, actor, action)`；`buildTenantExport(db, tenantId)`、`buildTar`；`launchQjRounds(input)`。
- Consumes: Task 1 的 `Database`；Task 2 的 pure domain。

- [ ] **Step 1: 写失败测试**

`reports.test.ts`：用 `openTestDb` 建 layer/experiment/variants/metrics/rollups，`computeReport` 返回 uplift/SRM/结论；或迁移现有 `report-analyze.test.ts` 的纯函数断言。

`demo-seed.test.ts`：`seedDemo(db, fakePasswords)` 写入 2 layer / 3 experiment / 3 metric / rollups / snapshots；同一天重跑幂等。

`tenant-export.test.ts`：`buildTenantExport` + `buildTar` → gunzip/untar 后 manifest 计数与实体行数一致，无凭证字段。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @trafficlab/core test test/reports.test.ts test/demo-seed.test.ts test/tenant-export.test.ts`
Expected: 模块不存在。

- [ ] **Step 3: 迁移并改签名**

- `writeAuditLog` 的 db 参数从 `DrizzleDb` 改为 `Database`。
- `reports/*` 的 db 参数改为 `Database`。
- `seedDemo(db, passwords)`：删除对 `hashPassword` 的直接 import，改用 `passwords.hash`；所有调用方（cron/demo route/tests）同步。
- `demo/gate`：`isDemoMode(config: Pick<CoreConfig, "demoMode">)`；`isDemoGuarded(config, db, actor, action)`。
- `links/orchestrate` 的 db 改为 `Database`；`resolveLinkToken` 留在 actions 层，后续 Task 5 处理。
- `export/*` 的 db 改为 `Database`。

- [ ] **Step 4: 跑测试与 worker 回归**

Run: `pnpm --filter @trafficlab/core test`
Run: `pnpm --filter worker test`
Expected: 全过（worker 通过 shim 继续工作）。

- [ ] **Step 5: Commit**

```bash
git add packages/core/src packages/core/test packages/worker/src/audit packages/worker/src/domain packages/worker/src/reports packages/worker/src/demo packages/worker/src/links packages/worker/src/export
git commit -m "refactor(core): move database-backed domain into core"
```

---

### Task 4: 动作层迁移与 ActionContext 端口化

**Files:**
- Move: `packages/worker/src/actions/*` → `packages/core/src/actions/*`
- Modify: `packages/core/src/actions/types.ts`（`ActionContext` 端口）
- Modify: `packages/core/src/actions/dispatch.ts`（base 端口）
- Create: `packages/worker/src/actions/index.ts` 等 re-export shims
- Test: `packages/core/test/dispatch.test.ts`

**Interfaces:**
- Produces: `ActionContext { db: Database; sessions: SessionStore; eventsQueue: JobQueue<EventIngestMessage>; passwords: PasswordHasher; config: CoreConfig; actor: Actor }`；`dispatchAction(base: Pick<Services, "db"|"sessions"|"eventsQueue"|"passwords"|"config">, actor, name, rawInput)`；全部 51 个 action 注册。
- Consumes: Task 1–3 的端口与领域。

- [ ] **Step 1: 写失败测试**

`dispatch.test.ts`：用 `openTestDb` + fake `SessionStore`/`JobQueue`/`PasswordHasher`/`CoreConfig`，actor 为 tenant_admin；调用 `dispatchAction(base, actor, "layer.create", { name: "search", description: "x" })`，断言返回 layer、DB 有 layer、`audit_logs` 有 `layer.create`。再调未知 action → `404 unknown_action`；错误输入 → `400 invalid_params`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @trafficlab/core test test/dispatch.test.ts`
Expected: 模块不存在。

- [ ] **Step 3: 迁移动作层**

`git mv packages/worker/src/actions packages/core/src/actions`。修改 `types.ts`：

```ts
export interface ActionContext {
  db: Database;
  sessions: SessionStore;
  eventsQueue: JobQueue<EventIngestMessage>;
  passwords: PasswordHasher;
  config: CoreConfig;
  actor: Actor;
}
```

`dispatch.ts` 的 `base` 类型改为 `Pick<Services, "db"|"sessions"|"eventsQueue"|"passwords"|"config">`，`ctx` 注入全部端口；审计仍 `writeAuditLog(base.db, ...)`。`actions/index.ts` 注册逻辑不变。

Worker 侧保留 `src/actions/index.ts`、`types.ts` 等 re-export shim，确保 432 个测试的 import 不破。

- [ ] **Step 4: 跑测试与 worker 回归**

Run: `pnpm --filter @trafficlab/core test test/dispatch.test.ts`
Run: `pnpm --filter worker test`
Expected: 全过（动作行为不变）。

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/actions packages/core/test/dispatch.test.ts packages/worker/src/actions
git commit -m "refactor(core): move actions and port the action context"
```

---

### Task 5: 动作层 DB/password/env 适配

**Files:**
- Modify: `packages/core/src/actions/experiment.ts`（`db.batch` → `unitOfWork`）
- Modify: `packages/core/src/actions/metric.ts`、`layer.ts`、`link.ts`、`token.ts`、`member.ts`、`account.ts`
- Modify: `packages/core/src/actions/experiment-link.ts`
- Modify: `packages/core/src/actions/index.ts`
- Test: 现有 worker action/transition/experiment/metric/link/qj 测试

**Interfaces:**
- Produces: 动作层不再调用 `db.batch(`、`db.run(sql)`、`db.all(sql)`、`hashPassword`/`verifyPassword`、`env.CREDENTIAL_KEY`。
- Consumes: Task 4 的 `ActionContext` 端口。

- [ ] **Step 1: 写/改失败测试**

在 `packages/core/test/actions-ports.test.ts` 加一个 `layer.delete` 用例：条件删除返回 `changes === 0` 时区分 404/409；证明 `runSql` 的 changes 语义被使用。再加 `member.resetPassword` 使用 fake `PasswordHasher` 的调用断言。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @trafficlab/core test test/actions-ports.test.ts`
Expected: 仍走 worker import / 未使用端口，失败。

- [ ] **Step 3: 逐类替换**

- 9 处 `ctx.db.batch([...])` → `ctx.db.unitOfWork((tx) => [...])`；结果从 `results[i].meta.changes` → `results[i].changes`。
- 8 处 `ctx.db.run(sql\`...\`)` → `ctx.db.runSql(sql\`...\`)`；`result.meta.changes` → `result.changes`。
- `hashPassword` / `verifyPassword` → `ctx.passwords.hash/verify`（member.invite、member.resetPassword、account.changePassword、auth 注册/登录后续 Task 6）。
- `token.create` 的原子 INSERT 保持 SQL，只换 `runSql`。
- `link.ts` 删除 `import { env } from "cloudflare:workers"`；`credentialKey()` 改为接受 `ctx.config.credentialKey`；`encryptToken` / `decryptToken` / `resolveLinkToken` 增加 key 参数。`experiment-link.ts` 的 `resolveLinkToken` 调用传 `ctx.config.credentialKey`。
- `event.ts` 的 `ctx.eventsQueue.send` 保持端口。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @trafficlab/core test`
Run: `pnpm --filter worker test`
Expected: 全过；尤其 transition/experiment/metric/link/qj 套件。

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/actions packages/core/test/actions-ports.test.ts
git commit -m "refactor(core): route action persistence and secrets through ports"
```

---

### Task 6: 路由/中间件/队列/Cron 迁移与 createApp

**Files:**
- Move: `packages/worker/src/routes/*` → `packages/core/src/routes/*`
- Move: `packages/worker/src/middleware/*` → `packages/core/src/middleware/*`
- Move: `packages/worker/src/mcp/http.ts` → `packages/core/src/mcp/http.ts`
- Move: `packages/worker/src/queues/event-ingest.ts` → `packages/core/src/queues/event-ingest.ts`
- Move: `packages/worker/src/cron/*` → `packages/core/src/cron/*`
- Create: `packages/core/src/runtime/app.ts`
- Create: `packages/core/src/runtime/{context,services}.ts`（若 Task 1 未建）
- Create: worker re-export shims
- Test: `packages/core/test/app.test.ts`

**Interfaces:**
- Produces: `createApp(buildServices: (bindings: Record<string, unknown>) => Services | Promise<Services>): Hono`；`createApiApp()`；`withServices`、`services(c)`、`dbFor(c)`；`handleEventIngestBatch(db, config, batch)`；`handleScheduledCleanup(db)`、`handleScheduledReportRefresh(db)`、`handleQjSync(db, config)`、`handleDemoReset(db, passwords, config)`。
- Consumes: Task 3–5 的领域与动作。

- [ ] **Step 1: 写失败测试**

`app.test.ts`：用 `openTestDb` + fake services 构建 `createApp(() => services)`；断言：

- `/v1/health` 与 `/api/health` 都 200 `{ ok: true }`。
- `/v1/setup/status` 与 `/api/setup/status` 同响应。
- 未认证 `POST /v1/actions/layer.list` → 401 `{ error: "unauthorized" }`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @trafficlab/core test test/app.test.ts`
Expected: 模块不存在。

- [ ] **Step 3: 迁移与端口化**

- `middleware/auth.ts`：`createDb(c.env)`/`c.env.SESSIONS` → `services(c).db`/`services(c).sessions`；`findActiveUser` 返回 status/sessionVersion；password hasher 经服务注入。
- `routes/auth.ts`：`services(c).sessions`、`services(c).passwords`、`dbFor(c)`；`bootstrapTenant` 用 `unitOfWork`。
- `routes/actions.ts`/`events.ts`：`dispatchAction` 的 base 改为 `services(c)`。
- `routes/catalog.ts`：`buildActionCatalog(db, tenantId)`。
- `routes/demo.ts`/`tenant.ts`：使用 services。
- `mcp/http.ts`：`listTools(db, tenantId)`、`isDemoGuarded(config, db, actor, action)`、`dispatchAction(services(c), ...)`。
- `queues/event-ingest.ts`：`handleEventIngestBatch(db, config, batch)`；`claimEventIds(db, ids)` 用 `db.allSql`；`forwardWebhook(db, tenantId, events)`。
- `cron/*`：签名改为 `(db, config)` 或 `(db, passwords, config)`；`qj-sync` 的 `resolveLinkToken` 传 `config.credentialKey`；`cleanup` 用 `db.runSql`；`demo-reset` 用 `seedDemo(db, passwords)`。
- `runtime/app.ts`：组装 `createApiApp` 并 `app.route("/v1", api)` + `app.route("/api", api)`；`app.use("*", withServices(buildServices))`；`onError` sanitize。
- 保留 worker re-export shims。

- [ ] **Step 4: 跑测试与 worker 回归**

Run: `pnpm --filter @trafficlab/core test`
Run: `pnpm --filter worker test`
Expected: 全过。

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/routes packages/core/src/middleware packages/core/src/mcp packages/core/src/queues packages/core/src/cron packages/core/src/runtime packages/core/test/app.test.ts packages/worker/src/routes packages/worker/src/middleware packages/worker/src/mcp packages/worker/src/queues packages/worker/src/cron
git commit -m "refactor(core): move HTTP, queue, and cron surfaces behind services"
```

---

### Task 7: Worker 收敛为 Cloudflare 适配器

**Files:**
- Create: `packages/worker/src/adapters/cloudflare/services.ts`
- Create: `packages/worker/src/adapters/cloudflare/entry.ts`
- Modify: `packages/worker/src/db/client.ts`（D1 Database port）
- Modify: `packages/worker/src/env.ts`（`CoreConfig` 映射）
- Modify: `packages/worker/src/index.ts`（thin entry）
- Modify: worker re-export shims
- Test: `packages/worker/test/adapter.test.ts`（新建）

**Interfaces:**
- Produces: `buildServices(env: Env): Services`；D1 `Database`（`unitOfWork` 用 `db.batch`，`runSql` 用 `db.run`，`allSql` 用 `db.all`）；`handleQueue`/`handleScheduled`。
- Consumes: Task 6 的 core `createApp` 与 handlers。

- [ ] **Step 1: 写失败测试**

`adapter.test.ts`：`buildServices(env)` 返回 `db/sessions/passwords/config/eventsQueue`；`db.unitOfWork` 插入 tenant 返回 `{ changes: 1 }`；`db.runSql` 更新返回 `{ changes: 1 }`；`config.demoMode` 随 `DEMO_MODE` 变化。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter worker test test/adapter.test.ts`
Expected: 模块不存在。

- [ ] **Step 3: 实现适配器**

`db/client.ts`：

```ts
export function createDb(env: Env): Database {
  const db = drizzle(env.DB, { schema });
  const ops: DatabaseOperations = {
    async unitOfWork(build) {
      const statements = build(db as unknown as DrizzleDb);
      const results = await db.batch(statements as ...);
      return results.map((r) => ({ changes: r.meta.changes ?? 0 }));
    },
    async runSql(query) { return { changes: (await db.run(query)).meta.changes ?? 0 }; },
    async allSql<T>(query) { return (await db.all(query)) as T[]; },
  };
  return attachDatabaseOps(db as unknown as DrizzleDb, ops);
}
```

`services.ts`：

```ts
export function buildServices(env: Env): Services {
  return {
    db: createDb(env),
    sessions: env.SESSIONS,
    passwords: { hash: hashPassword, verify: verifyPassword },
    config: {
      credentialKey: env.CREDENTIAL_KEY,
      demoMode: env.DEMO_MODE === "true",
      demoResetToken: env.DEMO_RESET_TOKEN,
      secureCookies: true,
    },
    eventsQueue: env.EVENTS_QUEUE,
  };
}
```

`entry.ts`：`handleQueue` 调 `handleEventIngestBatch(services.db, services.config, batch)`；`handleScheduled` 按 cron 分发 core handlers。

`index.ts`：

```ts
const app = createApp((bindings) => buildServices(bindings as unknown as Env));
export { app };
export default { fetch: app.fetch, queue: handleQueue, scheduled: handleScheduled };
```

- [ ] **Step 4: 跑测试与全量回归**

Run: `pnpm --filter worker test test/adapter.test.ts`
Run: `pnpm --filter worker test`
Expected: 47 files / 432 tests 全过。

- [ ] **Step 5: Commit**

```bash
git add packages/worker/src/adapters packages/worker/src/db/client.ts packages/worker/src/env.ts packages/worker/src/index.ts packages/worker/test/adapter.test.ts
git commit -m "refactor(worker): reduce worker to a Cloudflare adapter"
```

---

### Task 8: Core 测试补齐与双迁移验证

**Files:**
- Create/Modify: `packages/core/test/*`（db-port、bucketing、security、reports、demo-seed、tenant-export、dispatch、app、actions-ports）
- Modify: `packages/worker/vitest.config.ts`（迁移路径已改）
- Modify: `.github/workflows/ci.yml`（加 `pnpm --filter @trafficlab/core test`）
- Test: `pnpm --filter @trafficlab/core test`

**Interfaces:**
- Produces: core 套件独立于 Cloudflare 运行；迁移同一份 SQL 同时被 D1 与 better-sqlite3 应用。
- Consumes: Task 1–7。

- [ ] **Step 1: 补齐 core 测试**

确保以下断言存在：

- `db-port.test.ts`：21 张表 + unitOfWork/runSql/allSql。
- `bucketing.test.ts`：100/100 向量。
- `security.test.ts`：加密/解密/错误分类。
- `reports.test.ts`：SRM/uplift/结论。
- `demo-seed.test.ts`：seed + snapshot + 幂等。
- `tenant-export.test.ts`：manifest 计数 + 无凭证。
- `dispatch.test.ts`：审计 + 权限。
- `app.test.ts`：`/v1`/`/api` 平价。

- [ ] **Step 2: 跑 core 套件**

Run: `pnpm --filter @trafficlab/core test`
Expected: 全过。

- [ ] **Step 3: CI 加 core**

`.github/workflows/ci.yml` 的 test job 在 worker 测试前加 `pnpm --filter @trafficlab/core test`，并在 `tsc` 步骤加 `pnpm --filter @trafficlab/core exec tsc --noEmit`。

- [ ] **Step 4: Commit**

```bash
git add packages/core/test .github/workflows/ci.yml
git commit -m "test(core): cover ports, domain, export, and app under node"
```

---

### Task 9: Server 脚手架、SQLite Database、迁移

**Files:**
- Create: `packages/server/package.json`
- Create: `packages/server/tsconfig.json`
- Create: `packages/server/vitest.config.ts`
- Create: `packages/server/src/config.ts`
- Create: `packages/server/src/db/sqlite.ts`
- Test: `packages/server/test/db.test.ts`

**Interfaces:**
- Produces: `loadConfig(env): ServerConfig`；`openDatabase(path): { raw, db }`；`migrateDatabase(db, dir)`；`ServerConfig { port, host, databasePath, migrationsDir, staticDir, credentialKey?, demoMode, demoResetToken?, secureCookies }`。
- Consumes: core `Database` / `attachDatabaseOps`；core `drizzle` 迁移。

- [ ] **Step 1: 写失败测试**

`db.test.ts`：用临时目录打开 SQLite，`migrateDatabase` 后断言 21 张表；`unitOfWork` 插入 tenant/user，`runSql` 更新，关闭后重新打开仍能查到（持久化）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @trafficlab/server test test/db.test.ts`
Expected: 模块不存在。

- [ ] **Step 3: 建 server 包与 SQLite 端口**

`package.json` 依赖：`@trafficlab/core: workspace:*`、`@hono/node-server`、`better-sqlite3`、`drizzle-orm`、`argon2-wasm-edge`；devDeps：`@types/better-sqlite3`、`@types/node`、`esbuild`、`tsx`、`typescript`、`vitest`。

`db/sqlite.ts`：参考 QJ `packages/server/src/db/sqlite.ts`；`mkdirSync(dirname(path))`、WAL、foreign_keys、busy_timeout；`unitOfWork` 用 `raw.transaction`；`runSql`/`allSql` 用 `orm.run`/`orm.all`；`migrate` 从 `@trafficlab/core` 对应路径应用。

`config.ts`：环境变量 `PORT`、`HOST`、`DATABASE_PATH`、`MIGRATIONS_DIR`（默认 `../core/drizzle`）、`STATIC_DIR`、`CREDENTIAL_KEY`、`DEMO_MODE`、`DEMO_RESET_TOKEN`、`COOKIE_SECURE`（仅字面 `false` 关闭）。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @trafficlab/server test test/db.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add packages/server package.json pnpm-lock.yaml
git commit -m "feat(server): add sqlite database port and migrations"
```

---

### Task 10: Server sessions / queue / scheduler / passwords

**Files:**
- Create: `packages/server/src/adapters/sessions.ts`
- Create: `packages/server/src/adapters/queue.ts`
- Create: `packages/server/src/adapters/scheduler.ts`
- Create: `packages/server/src/adapters/passwords.ts`
- Test: `packages/server/test/adapters.test.ts`

**Interfaces:**
- Produces: `createSessionStore(raw): SessionStore`；`createInProcessQueue<T>({ consumer, getServices, concurrency })` 实现 `JobQueue<T>` + `idle()`；`startScheduler({ db, config, passwords }): { stop() }`；`hashPassword`/`verifyPassword` 适配 core `PasswordHasher`；`nextRun(cron, now): Date` 支持逗号分钟。
- Consumes: core `JobQueue` / `SessionStore` / `PasswordHasher` / cron handlers。

- [ ] **Step 1: 写失败测试**

`adapters.test.ts`：

- session store：put/get/delete；过期后 get 返回 null。
- queue：consumer 第一次 `retry()`、第二次 ack；`idle()` 等待完成；最多重试次数。
- scheduler：`nextRun("13,43 * * * *", 2026-12-08T10:00:00Z)` 返回 10:13；10:20 返回 10:43；`nextRun("37 3 * * *", ...)` 返回次日 03:37；非法表达式抛错。
- passwords：hash/verify 正确/错误。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @trafficlab/server test test/adapters.test.ts`
Expected: 模块不存在。

- [ ] **Step 3: 实现**

- sessions：SQLite `sessions(token PRIMARY KEY, data, expires_at, updated_at)`；`ensureSessionSchema`；TTL 默认 7 天。
- queue：FIFO + concurrency + retry delays `[0, 200, 1000]`；`QueueMessage { body, ack(), retry() }`；`idle()` 计数 accepted-but-not-final。
- scheduler：解析 5 字段；分钟支持逗号列表；小时 `*` 或单值；日/月/周必须 `*`；`setTimeout` 重新 arm；`stop()` 清定时器。
- passwords：`hashPassword`/`verifyPassword` 复用 worker 的实现（可复制到 server adapter，或从 core 的 token helpers 旁边放一个共享纯函数；argon2 不放进 core）。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @trafficlab/server test test/adapters.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/adapters packages/server/test/adapters.test.ts
git commit -m "feat(server): add sqlite sessions, in-process queue, scheduler, passwords"
```

---

### Task 11: Server HTTP / 静态托管 / bootstrap / 入口

**Files:**
- Create: `packages/server/src/http/app.ts`
- Create: `packages/server/src/runtime/bootstrap.ts`
- Create: `packages/server/src/index.ts`
- Test: `packages/server/test/http.test.ts`

**Interfaces:**
- Produces: `createHttpApp({ services, staticDir })`；`startServer(config?): Promise<{ port, url, close() }>`。
- Consumes: core `createApp`；Task 9–10 的 adapters。

- [ ] **Step 1: 写失败测试**

`http.test.ts`：

- `startServer({ port: 0, databasePath: temp, staticDir: tempWebDist })`；
- `GET /v1/health` 与 `/api/health` 200 `{ ok: true }`；
- `GET /` 返回 `index.html`（临时目录写一个）；
- `GET /v1/unknown` 返回 404 JSON，不落 SPA；
- 注册 → 登录 → `POST /v1/actions/layer.create` → `assignment.assign` 走通；
- `close()` 后端口释放。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @trafficlab/server test test/http.test.ts`
Expected: 模块不存在。

- [ ] **Step 3: 实现**

`http/app.ts`：

```ts
export function createHttpApp(deps: { services: Services; staticDir: string }) {
  const app = createApp(() => deps.services);
  app.use("*", serveStatic({ root: deps.staticDir }));
  app.get("*", (c, next) => {
    const path = c.req.path;
    if (path === "/api" || path.startsWith("/api/") || path === "/v1" || path.startsWith("/v1/")) {
      return next();
    }
    return serveStatic({ root: deps.staticDir, path: "index.html" })(c, next);
  });
  return app;
}
```

`bootstrap.ts`：打开 DB → migrate → ensure sessions → 构造 queue → 构造 services（`eventsQueue` 指向该 queue）→ scheduler → `serve`。queue 的 `getServices: () => services` 必须是惰性闭包（QJ `buildRuntime` 同形），因为 queue 要先于 `services` 创建。`close()` 依次 stop scheduler、`queue.idle()`、close server、close DB。`index.ts` 调 `startServer()` 并处理 SIGINT/SIGTERM。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @trafficlab/server test test/http.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/http packages/server/src/runtime packages/server/src/index.ts packages/server/test/http.test.ts
git commit -m "feat(server): serve core app with node and static assets"
```

---

### Task 12: Server 全链路测试与契约测试

**Files:**
- Create: `packages/server/test/api.test.ts`
- Create: `packages/server/test/contract.test.ts`
- Modify: `packages/server/vitest.config.ts`（如需 setup）
- Test: server tests

**Interfaces:**
- Produces: Node/SQLite 上 auth/layer/experiment/assignment/event/report/export 的端到端覆盖；关键响应与 worker 契约同形。
- Consumes: Task 11 的 `startServer`。

- [ ] **Step 1: 写失败测试**

`api.test.ts`：

- 注册首个 admin → 建 layer → 建 2 变体实验 → start → `assignment.assign` 返回 bucket/variant → `event.ingest` 50 条 → 等待队列 idle（或轮询 rollup）→ `report.get` 有数据 → `tenant.export` 200 gzip。
- `event.ingest` 的 `event_id` 重投只计一次（at-most-once after claim）。

`contract.test.ts`：对 server 的 `/v1` 与 `/api` 发同一组请求，状态码/JSON 形状一致；错误码 `invalid_params`/`unauthorized`/`not_found` 与 worker 现有测试断言一致。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @trafficlab/server test`
Expected: 用例失败/缺失。

- [ ] **Step 3: 补齐测试辅助**

加 `test/support/server.ts`：`startTestServer()` 创建临时目录、启动、返回 `fetch` 与 `close`；注册/登录 helper 管理 cookie。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @trafficlab/server test`
Expected: 全过。

- [ ] **Step 5: Commit**

```bash
git add packages/server/test
git commit -m "test(server): cover end-to-end api and v1/api contract"
```

---

### Task 13: Dockerfile、Docker CI 与部署文档

**Files:**
- Create: `Dockerfile`
- Create: `.dockerignore`
- Create: `scripts/docker-entrypoint.sh`
- Modify: `.github/workflows/ci.yml`（docker job）
- Modify: `README.md`（Docker / Node 自部署）
- Test: 本地 `docker build` + `docker run` health

**Interfaces:**
- Produces: `docker run -v trafficlab-data:/data -p 3000:3000 -e CREDENTIAL_KEY=... trafficlab:local` 一条命令启动；`/v1/health` 200；SQLite 落在 `/data/trafficlab.db`。
- Consumes: Task 9–12 的 server。

- [ ] **Step 1: 写 Dockerfile**

多阶段：

```dockerfile
FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@10.30.3 --activate
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/web/package.json packages/web/package.json
COPY packages/worker/package.json packages/worker/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/mcp/package.json packages/mcp/package.json
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter web build \
 && pnpm --filter @trafficlab/server build \
 && pnpm --filter @trafficlab/server deploy --legacy --prod /out

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 \
    DATABASE_PATH=/data/trafficlab.db MIGRATIONS_DIR=/app/drizzle STATIC_DIR=/app/public
WORKDIR /app
COPY --from=build /out/ ./
COPY --from=build /repo/packages/server/dist ./dist
COPY --from=build /repo/packages/core/drizzle ./drizzle
COPY --from=build /repo/packages/web/dist ./public
COPY --from=build /repo/scripts/docker-entrypoint.sh ./docker-entrypoint.sh
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
CMD ["./docker-entrypoint.sh"]
```

`docker-entrypoint.sh`：`#!/bin/sh` + `exec node dist/server.mjs`。

- [ ] **Step 2: 本地构建与冒烟**

Run:

```bash
docker build -t trafficlab:local .
docker run -d --name trafficlab-local -p 3000:3000 -v "$PWD/.tmp-data:/data" trafficlab:local
curl -fsS http://localhost:3000/v1/health
```

Expected: `{"ok":true}`；`docker logs` 无密钥泄漏；停止后重启容器数据仍在。

- [ ] **Step 3: CI docker job**

`.github/workflows/ci.yml` 加 `docker` job（needs test/build-web）：build 镜像、起容器、curl `/v1/health` 与 `/`、清理。可加一条注册/建 layer 的 smoke 脚本。

- [ ] **Step 4: 文档**

README 加「Docker 自部署」：`docker run` 命令、`/data` 持久化、`CREDENTIAL_KEY`、`DEMO_MODE`/`DEMO_RESET_TOKEN`、`COOKIE_SECURE=false` 仅可信内网、单实例约束、SQLite 备份（复制 `/data` 或 `sqlite3 .backup`）。

- [ ] **Step 5: Commit**

```bash
git add Dockerfile .dockerignore scripts/docker-entrypoint.sh .github/workflows/ci.yml README.md
git commit -m "feat(deploy): add docker image and smoke job"
```

---

### Task 14: 边界门禁、CI 类型检查、版本与最终文档

**Files:**
- Create: `scripts/check-core-boundary.mjs`
- Create: `scripts/check-core-boundary.test.mjs`
- Modify: `.github/workflows/ci.yml`（boundary、server tsc、core boundary test）
- Modify: root `package.json`（scripts）
- Modify: `README.md`、`CONTRIBUTING.md`、`CHANGELOG.md`
- Modify: versions to `1.0.0`（root/worker/web/sdk/mcp）
- Test: boundary script + fixture

**Interfaces:**
- Produces: `pnpm check:core-boundary` 在 core 出现 `@cloudflare/*`、`cloudflare:workers`、`drizzle-orm/d1`、`db.batch(`、`.run(sql` 时失败；CI 对 core/worker/server 做 `tsc --noEmit`；tag `v1.0.0` 与发布包版本一致。
- Consumes: Task 1–13。

- [ ] **Step 1: 写门禁与 fixture 测试**

`check-core-boundary.mjs`：递归读 `packages/core/src`，正则匹配禁止模式，输出 `file:line` 并 exit 1。`check-core-boundary.test.mjs`：创建临时目录，写一个含 `import "cloudflare:workers"` 的文件，断言脚本失败；写一个干净文件，断言通过。

Run: `node scripts/check-core-boundary.mjs` → 当前 core 应通过。

- [ ] **Step 2: CI 加检查**

test job 加：

```yaml
- run: node scripts/check-core-boundary.mjs
- run: node --test scripts/check-core-boundary.test.mjs
- run: pnpm --filter @trafficlab/core exec tsc --noEmit
- run: pnpm --filter @trafficlab/server exec tsc --noEmit
```

- [ ] **Step 3: 版本与文档**

- root/worker/web/sdk/mcp 版本改 `1.0.0`；`scripts/check-release-versions.mjs` 校验 tag 与 sdk/mcp 版本。
- `CHANGELOG.md` 加 `## [1.0.0]` M9 内容；README 加 Node 自部署、单实例、SQLite、迁移、边界门禁；CONTRIBUTING 加 core/server 测试命令、Docker、边界规则。

- [ ] **Step 4: 全量验证**

Run:

```bash
pnpm -r --workspace-concurrency=1 test
pnpm --filter web build
pnpm --filter worker exec tsc --noEmit
pnpm --filter @trafficlab/core exec tsc --noEmit
pnpm --filter @trafficlab/server exec tsc --noEmit
node scripts/check-core-boundary.mjs
node scripts/check-release-versions.mjs v1.0.0
```

Expected: 全过。

- [ ] **Step 5: Commit**

```bash
git add scripts .github/workflows/ci.yml package.json packages/worker/package.json packages/web/package.json packages/sdk/package.json packages/mcp/package.json README.md CONTRIBUTING.md CHANGELOG.md
git commit -m "chore(release): harden core boundary and prepare v1.0.0"
```

---

### Task 15（可选）: Postgres / api-client / CLI / tenant import

**Files:**
- Create: `packages/core/dialect/pg/*`、`packages/core/drizzle-pg/*`（若做 PG）
- Create: `packages/api-client/*`
- Create: `packages/cli/*`
- Modify: `packages/server/src/config.ts`、`src/index-pg.ts`、Dockerfile（若做 PG）
- Test: 对应套件

**Interfaces:**
- Produces（按子项选择）: `DATABASE_URL` 切换 PG；`@trafficlab/api-client` 类型化 `/v1` 客户端；`trafficlab` CLI；`trafficlab import tenant` 从 M8 导出包恢复 SQLite。
- Consumes: M9 必做部分。

**说明:** 本任务不阻塞 M9 完成。若时间不足，保留 M8 的导出包与 `/v1` 契约即可；在 README 明确「Postgres/CLI 未交付」。若做，按 QJ 2.6 / 2.5 的实现与测试模式拆分，不改变现有 SQLite 默认行为。

- [ ] **Step 1: 选择子项并写验收测试**
- [ ] **Step 2: 实现并保证 SQLite/Worker 路径不回归**
- [ ] **Step 3: 跑全量测试**
- [ ] **Step 4: Commit**

---

## Self-Review

**Spec coverage:**
- 3.2.1 core 抽取 → Task 1–6。
- 3.2.2 worker 收敛 → Task 7。
- 3.2.3 server/SQLite → Task 9–11。
- 3.2.4 行为冻结 → Task 7–8、Task 12、Task 14。
- 3.2.5 可选 PG/客户端 → Task 15。
- 3.2.6 数据迁移 → M8 导出 + Task 15 可选 import。
- Review Focus 1 → Task 7/8/12/14；2 → Task 1/9；3 → Task 6/12；4 → Task 10；5 → Task 13。

**Type consistency:**
- `Database` / `DrizzleDb` / `DatabaseBatch` 在 Task 1 定义，Task 3–7 复用同一命名。
- `Services` 在 Task 1/6 定义，Task 7/9/11 复用。
- `handleEventIngestBatch(db, config, batch)` 在 Task 6 定义，Task 7/10/11 复用。
- `nextRun(cron, now)` 在 Task 10 定义并测试，Task 11 scheduler 复用。

**Step scan:** 每个任务有失败测试、实现、通过、提交；Docker/边界/文档有验证命令。

**Proportion:** 计划给签名、端口与测试断言，不写完整实现；关键 SQL 语义只在 adapter 处给出。

**Execution notes:**
- 任务 1 同时移动迁移目录，会让 worker 测试在任务 1 结束时依赖 shim；先跑 `db.test.ts`，任务 7 再跑全量。
- Worker re-export shims 是迁移期兼容层；M9 结束时可保留（只导出 core），不视为领域逻辑。
- 不要为了“看起来干净”提前删除 shim；先让 432 个测试全绿，再在 Task 14 评估。
- 若 M9 中途需要停下交付，Task 1–8 完成后 worker 仍是可发布状态；Task 9–12 是独立新增能力。
