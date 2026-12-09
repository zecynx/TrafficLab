# TrafficLab Cloudflare Demo Deploy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `main` 部署成一个只在 Cloudflare 免费计划上运行的 `trafficlab-demo`：tag `v*` 触发 QJ 式 preflight + artifact 复用 + D1 seed + `wrangler deploy --env demo`，demo 不接 Queues、不跑 Cron、登录使用 demo 专用轻量哈希。

**Architecture:** Worker 适配层在 `DEMO_MODE=true` 时选择 demo PasswordHasher，并在缺少 `EVENTS_QUEUE` 时注入明确失败的 disabled queue；demo 数据由 CI 在 Node 侧用 SQLite 生成“清空 + 插入”的 seed SQL，再 `wrangler d1 execute --file` 导入；CI 在 tag 上优先复用 main 的 `web-dist` artifact，只部署 `--env demo`。

**Tech Stack:** TypeScript、Hono、Drizzle、Cloudflare Workers/D1/KV、better-sqlite3、WebCrypto PBKDF2、Vitest、GitHub Actions、Wrangler 4、pnpm 10、Node 22.12。

**Spec:** `docs/superpowers/specs/2026-12-09-cloudflare-demo-deploy-design.md`

## Global Constraints

- 只部署 demo：`wrangler deploy --env demo`，Worker 名 `trafficlab-demo`；不部署默认环境。
- demo 不启用 Cloudflare Queues；`[env.demo]` 无 queue binding，顶层 queue 只服务本地/测试。
- demo 使用 Workers Free：D1 + KV 免费额度；不购买 Paid，不依赖付费 CPU。
- `[env.demo]` 与顶层共用一份 D1 `trafficlab` 与 KV `SESSIONS`；两处 `database_name = "trafficlab"`。
- `[env.demo.triggers] crons = []`；demo 不跑 Cron，CI seed 是唯一权威数据来源。
- 只有 `DEMO_MODE === "true"` 使用 demo PBKDF2（1,000 次、16 字节 salt、32 字节输出、`pbkdf2-sha256$1000$...`）；默认环境继续 Argon2。
- tag `v*` 只触发 Cloudflare demo 部署；tag 不发布 npm、不跑 Docker。Docker 只在普通 push/PR 跑。
- 部署顺序固定：remote D1 migrations → seed SQL → `wrangler deploy --env demo`。
- seed SQL 每次部署先清空应用表再插入；`trafficlab` D1 是专用 demo 库，不承载默认环境数据。
- `packages/core` 保持平台中立：不得出现 `@cloudflare/*`、`cloudflare:workers`、`drizzle-orm/d1`、`db.batch(`、`.run(sql`、`.all(sql`。
- 不修改/暂存 `packages/web/src/pages/ExperimentDetailPage.vue` 及其测试。
- 每个任务只提交自己的文件；测试按 workspace 串行运行。

## Review Focus

- **缺少 `EVENTS_QUEUE`**：demo Worker 仍能启动，`event.ingest` 必须明确失败并返回 500（`events_queue_not_configured`），不能启动崩溃或静默丢事件。Task 2 覆盖。
- **`DEMO_MODE` 缺失或非 `"true"`**：必须继续使用 Argon2 与真实 queue binding，demo 弱哈希/disabled queue 不得泄漏到默认环境。Task 2 覆盖。
- **畸形/旧格式密码 hash**：`verify` 返回 `false` 而不是抛错；重新部署的 seed 必须替换旧 hash。Task 1 与 Task 4 覆盖。
- **seed 在非空、外键开启的 D1 上重复执行**：清空/插入顺序不得触发 FK 失败，`__drizzle_migrations` 不得被改，重复执行后行数稳定。Task 4 覆盖。
- **tag 部署边界**：main 红灯/超时、artifact 过期、两个 tag 并发、secrets 缺失时不得部署未测试代码或产生竞态。Task 5 用静态检查与 YAML 解析覆盖，Task 6 跑全量验证。

---

### Task 1: Core demo password hasher

**Files:**
- Create: `packages/core/src/auth/demo-password.ts`
- Modify: `packages/core/src/auth/index.ts`
- Modify: `packages/core/package.json`（exports 增加 `./auth/demo-password`）
- Test: `packages/core/test/demo-password.test.ts`

**Interfaces:**
- Produces: `createDemoPasswordHasher(): PasswordHasher`，hash 格式 `pbkdf2-sha256$1000$<base64url salt>$<base64url hash>`；verify 对畸形输入返回 `false`。
- Consumes: `PasswordHasher` from `packages/core/src/ports.ts`。

- [ ] **Step 1: Write the failing test**

```ts
// packages/core/test/demo-password.test.ts
import { describe, expect, it } from "vitest";
import { createDemoPasswordHasher } from "../src/auth/demo-password";

describe("demo password hasher", () => {
  it("uses the demo-only PBKDF2 format and verifies the password", async () => {
    const hasher = createDemoPasswordHasher();
    const hash = await hasher.hash("demo2026");

    expect(hash).toMatch(/^pbkdf2-sha256\$1000\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    await expect(hasher.verify(hash, "demo2026")).resolves.toBe(true);
    await expect(hasher.verify(hash, "wrong")).resolves.toBe(false);
  });

  it("uses a fresh salt and rejects malformed hashes without throwing", async () => {
    const hasher = createDemoPasswordHasher();
    const first = await hasher.hash("demo2026");
    const second = await hasher.hash("demo2026");

    expect(first).not.toBe(second);
    await expect(hasher.verify("not-a-hash", "demo2026")).resolves.toBe(false);
    await expect(
      hasher.verify("pbkdf2-sha256$1000$***$***", "demo2026"),
    ).resolves.toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @trafficlab/core test test/demo-password.test.ts`
Expected: FAIL with module-not-found for `../src/auth/demo-password`.

- [ ] **Step 3: Implement the hasher**

在 `packages/core/src/auth/demo-password.ts` 使用 WebCrypto：

- `hash(password)`：16 字节随机 salt；`crypto.subtle.importKey("raw", TextEncoder.encode(password), "PBKDF2", false, ["deriveBits"])`；`deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 1000 }, key, 256)`；返回上述编码。
- `verify(hash, password)`：正则/分段解析，只接受 `pbkdf2-sha256$1000$...$...`；base64url 解码失败返回 `false`；重新派生并逐字节常数时间比较。
- base64url 编解码使用 `btoa`/`atob` + `+`→`-`、`/`→`_`、去掉 `=`；不要引入 Node 专有模块。
- `packages/core/src/auth/index.ts` 增加 `export * from "./demo-password";`；`packages/core/package.json` 的 `exports` 增加 `"./auth/demo-password": "./src/auth/demo-password.ts"`。

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @trafficlab/core test test/demo-password.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Run core suite and typecheck**

Run: `pnpm --filter @trafficlab/core test && pnpm --filter @trafficlab/core exec tsc --noEmit`
Expected: 全部通过。

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/auth/demo-password.ts packages/core/src/auth/index.ts packages/core/package.json packages/core/test/demo-password.test.ts
git commit -m "feat(core): add demo-only password hasher"
```

---

### Task 2: Worker demo adapter (queue fallback + hasher selection)

**Files:**
- Create: `packages/worker/src/adapters/cloudflare/disabled-queue.ts`
- Modify: `packages/worker/src/env.ts`（`EVENTS_QUEUE?: Queue`）
- Modify: `packages/worker/src/adapters/cloudflare/services.ts`
- Test: `packages/worker/test/adapter.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `createDemoPasswordHasher`。
- Produces: `createDisabledQueue(): JobQueue<EventIngestMessage>`；`buildServices(env)` 在 demo 模式返回 demo hasher，在缺 queue 时返回 disabled queue。

- [ ] **Step 1: Write the failing tests**

在 `packages/worker/test/adapter.test.ts` 的 `describe("Cloudflare adapter", ...)` 内追加：

```ts
it("uses the demo password hasher only when DEMO_MODE is exactly true", async () => {
  const demo = await buildServices({
    ...testEnv,
    DEMO_MODE: "true",
  } as Env).passwords.hash("demo2026");
  expect(demo.startsWith("pbkdf2-sha256$1000$")).toBe(true);

  const nonDemo = await buildServices({
    ...testEnv,
    DEMO_MODE: "1",
  } as Env).passwords.hash("secret");
  expect(nonDemo.startsWith("$argon2")).toBe(true);
});

it("falls back to a disabled queue when EVENTS_QUEUE is absent", async () => {
  const services = buildServices({
    ...testEnv,
    EVENTS_QUEUE: undefined,
  } as Env);

  await expect(
    services.eventsQueue.send({ events: [] }),
  ).rejects.toThrow("events_queue_not_configured");
  await expect(
    services.eventsQueue.sendBatch([{ body: { events: [] } }]),
  ).rejects.toThrow("events_queue_not_configured");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter worker test test/adapter.test.ts`
Expected: FAIL — demo hash 不是 PBKDF2，缺 queue 时 `send` 抛 TypeError 而不是目标错误。

- [ ] **Step 3: Implement the adapter**

- `disabled-queue.ts`：

```ts
import type { EventIngestMessage, JobQueue } from "@trafficlab/core/ports";

const fail = async (): Promise<never> => {
  throw new Error("events_queue_not_configured");
};

export function createDisabledQueue(): JobQueue<EventIngestMessage> {
  return { send: fail, sendBatch: fail };
}
```

- `env.ts`：`EVENTS_QUEUE?: Queue;`，注释写明 demo 不配置。
- `services.ts`：

```ts
const config = coreConfigFromEnv(env);
return {
  db: createDb(env),
  sessions: env.SESSIONS,
  eventsQueue: (env.EVENTS_QUEUE ??
    createDisabledQueue()) as unknown as Services["eventsQueue"],
  passwords: config.demoMode
    ? createDemoPasswordHasher()
    : { hash: hashPassword, verify: verifyPassword },
  config,
};
```

- [ ] **Step 4: Run focused tests and typecheck**

Run:
```bash
pnpm --filter worker test test/adapter.test.ts
pnpm --filter worker exec tsc --noEmit
```
Expected: PASS；tsc 无输出。

- [ ] **Step 5: Commit**

```bash
git add packages/worker/src/adapters/cloudflare/disabled-queue.ts packages/worker/src/env.ts packages/worker/src/adapters/cloudflare/services.ts packages/worker/test/adapter.test.ts
git commit -m "feat(worker): add demo queue fallback and password hasher"
```

---

### Task 3: Demo wrangler environment

**Files:**
- Modify: `packages/worker/wrangler.toml`

**Interfaces:**
- Produces: `[env.demo]` 使用共享 `trafficlab` D1/KV、无 queue、`crons = []`；顶层 queue 保留。

- [ ] **Step 1: Update the demo block**

- `[[env.demo.d1_databases]]` 的 `database_name` 改为 `"trafficlab"`（`database_id` 仍由用户回填）。
- 删除 `[[env.demo.queues.producers]]` 与 `[[env.demo.queues.consumers]]` 整段。
- 把 `[env.demo.triggers]` 改为：

```toml
# The free demo is reseeded by CI on every deploy; a daily Cron on Workers Free
# can time out mid-seed and leave the demo empty, so no Cron is scheduled.
[env.demo.triggers]
crons = []
```

- 保留 `[env.demo.vars] DEMO_MODE = "true"` 与 `[env.demo.assets]`。
- 更新文件顶部/`[env.demo]` 注释：demo 不再有独立 DB/queue，也不再每日重置。

- [ ] **Step 2: Verify config and bundle**

Run:
```bash
pnpm --filter worker exec wrangler deploy --env demo --dry-run
grep -n "event-ingest-demo\|trafficlab-demo" packages/worker/wrangler.toml
```
Expected: dry-run 成功；binding 列表只有 `SESSIONS`、`DB`、`ASSETS`、`DEMO_MODE`，没有 `EVENTS_QUEUE`；`grep` 只命中 `name = "trafficlab-demo"`，没有独立数据库名/queue。

- [ ] **Step 3: Commit**

```bash
git add packages/worker/wrangler.toml
git commit -m "chore(worker): make demo environment queue-free and cron-free"
```

---

### Task 4: Demo seed SQL generator

**Files:**
- Create: `packages/server/src/demo/seed-sql.ts`
- Create: `packages/server/scripts/demo-seed-sql.ts`
- Modify: `packages/server/package.json`（增加 `demo:seed-sql` script）
- Test: `packages/server/test/demo-seed-sql.test.ts`

**Interfaces:**
- Produces: `buildDemoSeedSql(): Promise<string>`，返回 `PRAGMA defer_foreign_keys=ON;` + 逆序 `DELETE` + 正序 `INSERT`；不包含 `__drizzle_migrations`。
- CLI：`pnpm --filter @trafficlab/server demo:seed-sql -- --out /tmp/demo-seed.sql`。
- Consumes: `openDatabase`/`migrateDatabase`、`seedDemo`、`createDemoPasswordHasher`（Task 1）。

- [ ] **Step 1: Write the failing test**

```ts
// packages/server/test/demo-seed-sql.test.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { migrateDatabase, openDatabase } from "../src/db/sqlite";
import { buildDemoSeedSql } from "../src/demo/seed-sql";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function count(raw: ReturnType<typeof openDatabase>["raw"], table: string): number {
  return (raw.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;
}

describe("buildDemoSeedSql", () => {
  it("generates a resettable dataset without migration rows", async () => {
    const sql = await buildDemoSeedSql();

    expect(sql.startsWith("PRAGMA defer_foreign_keys=ON;\n")).toBe(true);
    expect(sql).not.toContain("__drizzle_migrations");
    expect(sql).toContain('DELETE FROM "tenants";');
    expect(sql).toContain('INSERT INTO "tenants"');
    expect(sql).toContain('INSERT INTO "users"');
    expect(sql).toContain('INSERT INTO "rollups"');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trafficlab-demo-seed-"));
    dirs.push(dir);
    const { raw, db } = openDatabase(path.join(dir, "target.db"));
    migrateDatabase(db);

    try {
      const apply = () => raw.exec(`BEGIN;\n${sql}\nCOMMIT;`);
      apply();
      const first = {
        tenants: count(raw, "tenants"),
        users: count(raw, "users"),
        rollups: count(raw, "rollups"),
      };
      apply();
      const second = {
        tenants: count(raw, "tenants"),
        users: count(raw, "users"),
        rollups: count(raw, "rollups"),
      };

      expect(first).toEqual({ tenants: 1, users: 2, rollups: 168 });
      expect(second).toEqual(first);
      expect(raw.pragma("foreign_key_check")).toEqual([]);
    } finally {
      raw.close();
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @trafficlab/server test test/demo-seed-sql.test.ts`
Expected: FAIL with module-not-found for `../src/demo/seed-sql`.

- [ ] **Step 3: Implement `buildDemoSeedSql`**

在 `packages/server/src/demo/seed-sql.ts`：

1. `fs.mkdtempSync(path.join(os.tmpdir(), "trafficlab-demo-seed-"))`；临时 DB 路径。
2. `openDatabase(tempPath)`，`migrateDatabase(db)`，`await seedDemo(db, createDemoPasswordHasher())`，`raw.close()`。
3. 从 `sqlite_master` 读取应用表名（`type='table'`，排除 `sqlite_%` 与 `__drizzle_migrations`，按 `rowid` 顺序）。
4. 用 `better-sqlite3` 逐表 `SELECT *` 序列化插入语句（不依赖 `sqlite3` CLI）：
   - `NULL` → `NULL`；number → 十进制；bigint → 十进制；string → 单引号并把 `'` 转义为 `''`；`Uint8Array`/`Buffer` → `X'<hex>'`。
   - 列表/列名用双引号；表名双引号。
5. 生成：`PRAGMA defer_foreign_keys=ON;`，按表名逆序 `DELETE FROM "table";`，再按正序插入。
6. `finally` 删除临时目录；返回字符串。

新增 `packages/server/scripts/demo-seed-sql.ts`：解析 `--out <path>`（缺失时打印用法并 exit 1），`fs.writeFileSync(out, await buildDemoSeedSql())`，打印写入路径。`packages/server/package.json` 增加 `"demo:seed-sql": "tsx scripts/demo-seed-sql.ts"`。

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @trafficlab/server test test/demo-seed-sql.test.ts`
Expected: PASS.

- [ ] **Step 5: Verify CLI and server typecheck**

Run:
```bash
pnpm --filter @trafficlab/server demo:seed-sql -- --out /tmp/trafficlab-demo-seed.sql
head -5 /tmp/trafficlab-demo-seed.sql
pnpm --filter @trafficlab/server exec tsc --noEmit
```
Expected: CLI 退出 0；文件首行 `PRAGMA defer_foreign_keys=ON;`；tsc 无输出。

- [ ] **Step 6: Commit**

```bash
git add packages/server/src/demo/seed-sql.ts packages/server/scripts/demo-seed-sql.ts packages/server/package.json packages/server/test/demo-seed-sql.test.ts
git commit -m "feat(server): generate resettable demo seed sql"
```

---

### Task 5: QJ-style CI with tag-only demo deploy

**Files:**
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Produces: `preflight`（tag）、`web-dist` artifact、`deploy`（`v*` tag、`--env demo`）、`deploy-demo` concurrency；移除 `publish-npm`。
- Consumes: Task 3 的 demo wrangler 配置、Task 4 的 `demo:seed-sql`、Task 2 的 demo runtime。

- [ ] **Step 1: Write the static checks first**

Run these against the current file; they must fail before the edit:

```bash
grep -q "preflight:" .github/workflows/ci.yml
grep -q "deploy-demo" .github/workflows/ci.yml
grep -q "wrangler deploy --env demo" .github/workflows/ci.yml
! grep -q "publish-npm:" .github/workflows/ci.yml
```
Expected: 前三条失败，第四条失败（当前存在 `publish-npm`）。

- [ ] **Step 2: Rewrite the workflow**

- `on`：

```yaml
on:
  push:
    branches: ["**"]
    tags: ["v*"]
  pull_request:
```

- workflow `concurrency`：

```yaml
concurrency:
  group: ci-${{ github.event.pull_request.head.repo.full_name || github.repository }}-${{ github.head_ref || github.ref_name }}
  cancel-in-progress: ${{ !startsWith(github.ref, 'refs/tags/') }}
```

- 新增 `preflight`（仅 tag）：`permissions: { contents: read, actions: read }`；设置 `GH_TOKEN: ${{ github.token }}`、`GH_REPO: ${{ github.repository }}`；用 `gh run list --workflow ci.yml --commit "$GITHUB_SHA" --branch main --limit 1 --json databaseId,status,conclusion --jq '.[0] // {}'` 轮询最多 44 次、每次 15s：
  - 无 run（前 4 次之后仍无）→ `mode=local`；
  - `status != completed` 到窗口结束 → `::error::` 并 exit 1；
  - `conclusion == success` → `mode=reuse` + `run_id`；
  - `cancelled|skipped` → `mode=local`；
  - 其他结论 → `::error::` 并 exit 1。
- `test` 与 `build-web`：`needs: [preflight]`；`if: always() && !cancelled() && (!startsWith(github.ref, 'refs/tags/') || needs.preflight.outputs.mode == 'local')`。`build-web` 在 `github.ref == 'refs/heads/main' || needs.preflight.outputs.mode == 'local'` 时 `actions/upload-artifact@v4` 上传 `web-dist` / `packages/web/dist`，`if-no-files-found: error`。
- `docker`：`needs: [test, build-web]`；`if: ${{ !startsWith(github.ref, 'refs/tags/') }}`；其余 smoke 步骤保持。
- 删除整个 `publish-npm` job。
- 新增 `deploy`：

```yaml
deploy:
  needs: [preflight, test, build-web]
  if: >-
    always() && !cancelled() &&
    startsWith(github.ref, 'refs/tags/v') &&
    needs.preflight.result == 'success' &&
    (
      needs.preflight.outputs.mode == 'reuse' ||
      (
        needs.preflight.outputs.mode == 'local' &&
        needs.test.result == 'success' &&
        needs.build-web.result == 'success'
      )
    )
  runs-on: ubuntu-latest
  permissions:
    contents: read
    actions: read
  concurrency:
    group: deploy-demo
    cancel-in-progress: false
```

  步骤顺序：
  1. checkout / pnpm / node 22 / `pnpm install --frozen-lockfile`；
  2. secrets gate（`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` 缺失 → notice + `deploy=false`，job 不红）；
  3. `mode=reuse` 用 `run-id` 下载 `web-dist`；`mode=local` 下载本 run artifact；两个下载步骤 `continue-on-error: true`；
  4. 任一下载失败时 `pnpm --filter web build` 兜底（不重跑测试）；
  5. `pnpm --filter worker exec wrangler d1 migrations apply DB --remote --env demo --yes`；
  6. `pnpm --filter @trafficlab/server demo:seed-sql -- --out /tmp/demo-seed.sql`，再 `pnpm --filter worker exec wrangler d1 execute DB --remote --env demo --file /tmp/demo-seed.sql --yes`；
  7. `pnpm --filter worker exec wrangler deploy --env demo`；
  8. URL：`DEMO_URL` 仓库变量优先；否则 `curl` `https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain`，拼 `https://trafficlab-demo.<subdomain>.workers.dev`；
  9. smoke：`/v1/health`、`/` HTML、`/v1/demo/status` 包含 `"demo":true`；`POST /v1/auth/login` 使用 `demo-admin@trafficlab.dev` / `demo2026`，`curl -f` 成功且响应设置 `tl_session` cookie；失败时 dump 关键输出并 exit 1。

- [ ] **Step 3: Run static checks and YAML parse**

```bash
grep -q "preflight:" .github/workflows/ci.yml
grep -q "deploy-demo" .github/workflows/ci.yml
grep -q "wrangler deploy --env demo" .github/workflows/ci.yml
grep -q "needs.test.result == 'success'" .github/workflows/ci.yml
grep -q "cancel-in-progress: false" .github/workflows/ci.yml
grep -q "run-id:" .github/workflows/ci.yml
! grep -q "publish-npm:" .github/workflows/ci.yml
ruby -e 'require "yaml"; YAML.load_file(".github/workflows/ci.yml"); puts "yaml ok"'
```
Expected: 全部通过，输出 `yaml ok`。

- [ ] **Step 4: Verify demo packaging still works**

Run: `pnpm --filter worker exec wrangler deploy --env demo --dry-run`
Expected: 成功；binding 列表无 queue。

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/ci.yml
git commit -m "ci: deploy the free demo on version tags"
```

---

### Task 6: Docs, runbook, and full verification

**Files:**
- Modify: `README.md`
- Modify: `CONTRIBUTING.md`
- Modify: `CHANGELOG.md`

**Interfaces:**
- Consumes: Task 3/4/5 的最终行为；不复述代码。

- [ ] **Step 1: Update README**

- 第 7 行 M9 进度段：把“不含已部署的在线实例”改为“Cloudflare 上只提供 demo（`trafficlab-demo`）；默认环境与 Node/Docker 自托管仍由用户自行部署”。
- 特性矩阵第 36、57 行的 npm 发布描述：tag 不再发布 npm；改为“手动发布/按需”。
- 「发布流程」219–246：tag 只触发 Cloudflare demo 部署；npm 发布改为手动 `pnpm --filter ... publish`，保留 `check-release-versions` 作为手动校验；版本号不再与 tag 强绑定到 npm。
- 「CI 自动部署」248–264：按 QJ 式描述 `preflight`（main 复用/红灯拒绝/local 回退）、`web-dist` artifact、tag-only `deploy --env demo`、`deploy-demo` 并发、Docker 只在普通 push/PR。
- 「demo 模式」406–433：改为共享 `trafficlab` D1/KV、无 queue、`crons = []`、CI 每次部署 seed、workers.dev、`DEMO_MODE=true`、demo PBKDF2 登录、手动 reset 为 best-effort；删除 `trafficlab-demo` 独立数据库/`event-ingest-demo` 的旧说明。
- 新增/改写「Cloudflare demo 部署（免费计划）」runbook：`wrangler d1 create trafficlab`、`wrangler kv namespace create SESSIONS`、把同一组 id 填入顶层与 `[env.demo]`、`wrangler secret put CREDENTIAL_KEY --env demo`、可选 `DEMO_RESET_TOKEN`、GitHub secrets `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID`、推 `v*` tag、部署后 smoke 与 demo 登录；明确不需要创建 queue、demo 不跑 Cron。
- 「开发与验证」1263–1272：`wrangler deploy --dry-run --env demo` 的说明改为无 queue/无 cron；增加 `pnpm --filter @trafficlab/server demo:seed-sql -- --out /tmp/demo-seed.sql`。
- 保留 Cloudflare 默认环境、Node/Docker 自托管、D1 备份章节，标注 demo 与默认环境资源隔离要求。

- [ ] **Step 2: Update CONTRIBUTING**

- 「发布」134–175：tag 只部署 demo；npm 发布改为手动步骤；CI 结构改为 preflight/artifact/tag-only demo deploy；删除 `publish-npm` 自动发布描述。
- 「数据库迁移」84–85 与「demo reset」178：同步 demo 不再每日 Cron、CI seed 的说明。
- 增加免费计划限制：10ms CPU、demo PBKDF2、无 Queues、无 Cron。

- [ ] **Step 3: Update CHANGELOG**

在 `## [Unreleased]` 下增加 `### Changed`：
- tag `v*` 只触发 Cloudflare demo 部署；npm 发布改为手动。
- `[env.demo]` 复用 `trafficlab` D1/KV、移除 Queues、关闭 Cron；CI 每次部署导入 demo seed SQL。
- demo-only PBKDF2 登录与 disabled queue 行为。

- [ ] **Step 4: Run full verification**

```bash
pnpm -r --workspace-concurrency=1 test
pnpm --filter @trafficlab/core exec tsc --noEmit
pnpm --filter @trafficlab/server exec tsc --noEmit
pnpm --filter worker exec tsc --noEmit
pnpm --filter @trafficlab/sdk exec tsc --noEmit
pnpm --filter @trafficlab/mcp exec tsc --noEmit
node scripts/check-core-boundary.mjs
node --test scripts/check-core-boundary.test.mjs
node scripts/sync-bucketing-vectors.mjs
git diff --exit-code packages/core/src/bucketing/vectors.ts
pnpm --filter worker exec wrangler deploy --env demo --dry-run
pnpm --filter @trafficlab/server demo:seed-sql -- --out /tmp/trafficlab-demo-seed.sql
```
Expected: 全部通过；dry-run 无 queue binding；seed 文件非空。

- [ ] **Step 5: Commit**

```bash
git add README.md CONTRIBUTING.md CHANGELOG.md
git commit -m "docs: document the free cloudflare demo deployment"
```

---

## Self-Review

- **Spec coverage:** design §7.1 → Task 3；§7.2 → Tasks 1–2；§7.3 → Task 4；§7.4 → Task 5；§7.5/§7.6 → Task 6；§7.7 → Task 6 Step 4。首次 provisioning 与 tag 推送属于用户手动 runbook，写在 README/CONTRIBUTING（Task 6）。
- **Review Focus mapping:** missing queue → Task 2；non-demo behavior → Task 2；malformed hash → Task 1；seed FK/idempotency → Task 4；tag edge cases → Task 5 static checks + Task 6 full verification。
- **Type consistency:** `createDemoPasswordHasher`、`createDisabledQueue`、`buildDemoSeedSql` 在后续任务中使用同一名称与签名。
- **Out of scope:** npm 自动发布、默认环境部署、自定义域名、Queues、Cron、Docker 改动均未进入任务。
