# M8 QJ 账号/数据/API 快速对齐 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不重构 core 的前提下，把 QueryJudge 已验证的账号治理、数据出口、`/v1` API、入口/demo、测试与发布基线本地化到 TrafficLab，交付可对外发布的 v0.2.0。

**Architecture:** 在现有 worker/web 上增量补动作、路由与页面；worker 的 Hono 路由组装成同一个 `api` 子应用后双挂载 `/v1`（正式）与 `/api`（冻结别名）；导出使用手写 USTAR + gzip，不引入 tar 依赖；账号用 `users.session_version` 让改密/重置/禁用立即吊销旧会话。

**Tech Stack:** Cloudflare Workers、Hono、Drizzle ORM + D1、Vue 3 + Vite + Pinia、Vitest、pnpm 10、Node 22.12、GitHub Actions。

**Spec:** `docs/2026-12-08-qj-architecture-parity-design.md`

## Global Constraints

- 继续不引入共享包/跨仓库依赖；QJ 源码本地化时保留 AGPL attribution；MIT 客户端源码若复用保留 MIT notice。
- Node 22.12 用于 root/worker/CI；`@trafficlab/sdk` / `@trafficlab/mcp` 的 `engines.node` 保持 `>=20`。
- `/v1` 是正式 API；`/api` 必须保持冻结别名，路径、响应、状态码、认证语义一致。
- 租户导出仅 `tenant_admin`（session 或 admin token），demo 账号 403；导出包不得出现 `password_hash`、`token_hash`、`token_ciphertext`、webhook URL；link endpoint 只保留 scheme + host + path；20MB 预 gzip 上限。
- `assignment.export` 配置包不含凭证，任意已认证角色可用。
- 新增 demo 守卫：`member.update`、`account.changePassword`、`tenant.export`；既有 demo 流程（start/pause/resume/conclude）不得被拦截。
- M8 tag `v0.2.0`；`@trafficlab/sdk` / `@trafficlab/mcp` 的 `package.json.version` 必须等于 `0.2.0`，CI 校验。
- 所有测试套件使用 20s / 30s 预算；CI 的 workspace 测试串行执行。
- 每次提交只 `git add` 本任务文件；**不要**暂存工作区里用户正在修改的 `packages/web/src/pages/ExperimentDetailPage.vue` 与 `packages/web/src/pages/ExperimentDetailPage.test.ts`。
- 数据库迁移只允许 `drizzle-kit generate` 产出；不要手改 `drizzle/meta/_journal.json`。
- UI 继续使用本地 plain CSS + `src/ui/tokens.css`；不引入 Element Plus。

## Review Focus

1. **并发下的 last-admin / 会话吊销**：两个管理员同时被禁用或降级时，至少保留一个 active admin；改密/重置/禁用后旧 cookie 立即 401，重新启用不得复活旧会话。
2. **Token 归属**：非 admin 只能看到并吊销自己的 token；admin 的 `all` 才返回全租户；Bearer token 不能管理 token（`session_required`）。
3. **导出泄密/超限/越权**：导出包不含任何凭证材料或 webhook URL；跨租户 404；非 admin 403；demo 403；超过 20MB 返回 413。
4. **`/v1` 与 `/api` 平价及旧客户端**：同一请求两个前缀响应一致；已发布旧 SDK/MCP 继续走 `/api` 不回归。
5. **demo 账号锁死**：访客改共享密码、编辑成员或拖库必须被 `demo_guarded` 拦截；demo 仍能完整走实验生命周期直到每日重置。

---

### Task 1: 测试/CI 基线

**Files:**
- Modify: `packages/worker/vitest.config.ts`
- Modify: `.github/workflows/ci.yml`
- Modify: `.nvmrc`
- Modify: `package.json`（`engines.node`）
- Test: 现有 worker 47 files / 432 tests

**Interfaces:**
- Produces: worker 测试默认 `testTimeout: 20_000`、`hookTimeout: 30_000`；CI 使用 Node 22 与串行 workspace 测试。

- [ ] **Step 1: 给 worker 测试加预算**

在 `packages/worker/vitest.config.ts` 的 `test` 块加入：

```ts
test: {
  testTimeout: 20_000,
  hookTimeout: 30_000,
  globalSetup: "./test/bucketing-vectors.global-setup.ts",
},
```

- [ ] **Step 2: 本地验证超时消失**

Run: `pnpm --filter worker exec vitest run --reporter=dot`
Expected: `Test Files 47 passed (47)`、`Tests 432 passed (432)`。

- [ ] **Step 3: 更新 CI 与 Node 版本**

`.nvmrc` 改为 `22`；根 `package.json` 的 `engines.node` 改为 `>=22.12`。`.github/workflows/ci.yml` 的四个 job 都把 `node-version` 改为 `22`，`test` job 改为：

```yaml
- run: pnpm install --frozen-lockfile
- run: pnpm -r --workspace-concurrency=1 test
- run: pnpm --filter worker exec tsc --noEmit
- run: pnpm --filter @trafficlab/sdk exec tsc --noEmit
- run: pnpm --filter @trafficlab/mcp exec tsc --noEmit
- run: pnpm --filter worker exec wrangler d1 migrations list trafficlab --local
```

- [ ] **Step 4: 验证全量串行测试**

Run: `pnpm -r --workspace-concurrency=1 test`
Expected: worker 432、web 14、sdk 30、mcp 13 全过。

- [ ] **Step 5: Commit**

```bash
git add packages/worker/vitest.config.ts .github/workflows/ci.yml .nvmrc package.json
git commit -m "test: add worker timeout budget and serialize CI tests"
```

---

### Task 2: Worker `/v1` 双挂载

**Files:**
- Modify: `packages/worker/src/index.ts`
- Test: `packages/worker/test/api-version.test.ts`（新建）

**Interfaces:**
- Produces: `createApiApp(): Hono<AppEnv>`（导出，供 M9 复用）；`app` 同时挂载 `/api` 与 `/v1`。
- Consumes: 现有 `setupRoutes`、`authRoutes`、`actionRoutes`、`catalogRoutes`、`auditRoutes`、`eventRoutes`、`mcpRoutes`。

- [ ] **Step 1: 写失败测试**

新建 `packages/worker/test/api-version.test.ts`：

```ts
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("API version aliases", () => {
  it("serves /health under both prefixes", async () => {
    for (const prefix of ["/api", "/v1"]) {
      const res = await SELF.fetch(`https://example.com${prefix}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
  });

  it("serves setup status and unknown actions with identical envelopes", async () => {
    for (const prefix of ["/api", "/v1"]) {
      const setup = await SELF.fetch(`https://example.com${prefix}/setup/status`);
      expect(setup.status).toBe(200);
      expect(await setup.json()).toMatchObject({ needsSetup: expect.any(Boolean) });

      const unknown = await SELF.fetch(
        `https://example.com${prefix}/actions/nope`,
        { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      );
      expect(unknown.status).toBe(401);
      expect(await unknown.json()).toEqual({ error: "unauthorized" });
    }
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter worker test test/api-version.test.ts`
Expected: `/v1/health` 404，测试失败。

- [ ] **Step 3: 重构路由组装**

把 `src/index.ts` 改成：

```ts
export function createApiApp(): Hono<AppEnv> {
  const api = new Hono<AppEnv>();
  api.get("/health", (c) => c.json({ ok: true }));
  api.route("/setup", setupRoutes);
  api.route("/auth", authRoutes);
  api.use("/actions/:name", requireAuth, tenantScope, demoGuard);
  api.route("/actions", actionRoutes);
  api.route("/actions-catalog", catalogRoutes);
  api.route("/audit-logs", auditRoutes);
  api.route("/events", eventRoutes);
  api.route("/mcp", mcpRoutes);
  return api;
}

const app = new Hono<AppEnv>();
app.onError(/* 现有 sanitizeError 逻辑 */);
const api = createApiApp();
app.route("/api", api);
app.route("/v1", api);
```

保留现有 `export { app }` 与 `queue`/`scheduled` 导出。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter worker test test/api-version.test.ts`
Expected: PASS。

Run: `pnpm --filter worker test`
Expected: 47 files / 432 tests 全过。

- [ ] **Step 5: Commit**

```bash
git add packages/worker/src/index.ts packages/worker/test/api-version.test.ts
git commit -m "feat(api): mount versioned v1 alias beside frozen api"
```

---

### Task 3: Web 默认走 `/v1`

**Files:**
- Modify: `packages/web/src/api/client.ts`
- Test: `packages/web/src/api/client.test.ts`

**Interfaces:**
- Produces: `api()` 把 `"/api/..."` 规范化为 `"/v1/..."`；导出 `API_PREFIX = "/v1"` 与 `apiUrl(path: string): string`。
- Consumes: 现有页面所有 `api("/api/...")` 调用；页面无需逐个改路径。

- [ ] **Step 1: 写失败测试**

在 `packages/web/src/api/client.test.ts` 加：

```ts
it("rewrites frozen /api paths to /v1", async () => {
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
  );
  await api("/api/health");
  expect(fetchMock.mock.calls[0]?.[0]).toBe("/v1/health");
  fetchMock.mockRestore();
});

it("leaves an explicit /v1 path unchanged", () => {
  expect(apiUrl("/v1/health")).toBe("/v1/health");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter web test src/api/client.test.ts`
Expected: 请求仍是 `/api/health`，或 `apiUrl` 未定义。

- [ ] **Step 3: 实现路径规范化**

在 `client.ts` 加：

```ts
export const API_PREFIX = "/v1";

export function apiUrl(path: string): string {
  if (path === "/api") return API_PREFIX;
  return path.startsWith("/api/") ? `${API_PREFIX}${path.slice(4)}` : path;
}
```

`api()` 内 `fetch(apiUrl(path), ...)`。

- [ ] **Step 4: 跑测试与构建**

Run: `pnpm --filter web test src/api/client.test.ts`
Expected: PASS。

Run: `pnpm --filter web test && pnpm --filter web build`
Expected: 全过。

- [ ] **Step 5: Commit**

```bash
git add packages/web/src/api/client.ts packages/web/src/api/client.test.ts
git commit -m "feat(web): route API calls through v1 prefix"
```

---

### Task 4: SDK / MCP 的 `apiPrefix`

**Files:**
- Modify: `packages/sdk/src/client.ts`
- Modify: `packages/sdk/src/index.ts`
- Modify: `packages/sdk/test/client.test.ts`
- Modify: `packages/mcp/src/config.ts`
- Modify: `packages/mcp/src/client.ts`
- Modify: `packages/mcp/src/catalog.ts`
- Modify: `packages/mcp/src/server.ts`
- Modify: `packages/mcp/README.md`
- Modify: `packages/mcp/test/server.test.ts`

**Interfaces:**
- Produces: `InitTrafficLabOptions.apiPrefix?: string`（默认 `"/v1"`）；`McpConfig.apiPrefix: string`；`TRAFFICLAB_API_PREFIX` 环境变量（默认 `"/v1"`）。
- Consumes: Task 2 的 `/v1` 挂载。

- [ ] **Step 1: 写失败测试**

SDK 测试：默认请求 `https://example.com/v1/actions/assignment.config`；显式 `apiPrefix: "/api"` 时请求 `/api/...`。

MCP 测试：`loadConfig({ ...env, TRAFFICLAB_API_PREFIX: "/api" })` 返回 `apiPrefix: "/api"`；非法值（不以 `/` 开头、含尾斜杠）报配置错误。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @trafficlab/sdk test && pnpm --filter @trafficlab/mcp test`
Expected: 新断言失败。

- [ ] **Step 3: 实现 prefix**

SDK 内新增：

```ts
export function normalizeApiPrefix(raw?: string): string {
  const trimmed = (raw ?? "/v1").trim();
  if (trimmed === "" || trimmed === "/") return "";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, "");
}
```

构造函数用 `const prefix = normalizeApiPrefix(opts.apiPrefix)`；URL 为 `${baseUrl}${prefix}/actions/assignment.config` 与 `${baseUrl}${prefix}/events`。

MCP `loadConfig` 读取 `TRAFFICLAB_API_PREFIX`，用同样的 normalize；`ApiClient` 请求 `${baseUrl}${apiPrefix}${path}`；`catalog.ts` 与 `server.ts` 把路径改为 `/actions-catalog`、`/actions/${name}`（前缀由 client 加）。

- [ ] **Step 4: 跑测试与构建**

Run: `pnpm --filter @trafficlab/sdk test && pnpm --filter @trafficlab/sdk build`
Run: `pnpm --filter @trafficlab/mcp test && pnpm --filter @trafficlab/mcp build`
Expected: 全过。

- [ ] **Step 5: Commit**

```bash
git add packages/sdk/src packages/sdk/test packages/mcp/src packages/mcp/test packages/mcp/README.md
git commit -m "feat(clients): default sdk and mcp to v1 api prefix"
```

---

### Task 5: 会话版本与旧会话吊销

**Files:**
- Modify: `packages/worker/src/db/schema.ts`
- Create: `packages/worker/drizzle/0011_user_session_version.sql`（由 drizzle-kit 生成）
- Modify: `packages/worker/src/auth/session.ts`
- Modify: `packages/worker/src/middleware/auth.ts`
- Modify: `packages/worker/src/routes/auth.ts`
- Modify: `packages/worker/src/actions/member.ts`（禁用/重置时 +1）
- Test: `packages/worker/test/session.test.ts`、`packages/worker/test/auth.test.ts`、`packages/worker/test/members.test.ts`

**Interfaces:**
- Produces: `SessionData.sessionVersion: number`；`createSession(kv, data)` 接受可选 `sessionVersion`（默认 0）；`readSession` 把缺失值读成 0；session 认证在 `session.sessionVersion !== user.sessionVersion` 时返回 `null`。
- Consumes: 现有 KV session 与 `users.status` 检查。

- [ ] **Step 1: 写失败测试**

在 `session.test.ts` 加：手工写入不带 `sessionVersion` 的旧 JSON，`readSession` 返回 `sessionVersion: 0`。

在 `auth.test.ts` 加：注册后把 `users.session_version` 改为 1，原 cookie 请求 `/api/auth/me` 返回 401；重新登录后 200。

在 `members.test.ts` 加：成员登录后 `member.resetPassword`，旧 cookie 立即 401；新密码登录 200。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter worker test test/session.test.ts test/auth.test.ts test/members.test.ts`
Expected: 新断言失败。

- [ ] **Step 3: 迁移与实现**

`schema.ts` 的 `users` 加：

```ts
sessionVersion: integer("session_version").notNull().default(0),
```

Run: `pnpm --filter worker exec drizzle-kit generate`
Expected: 生成 `0011_*.sql`，内容为 `ALTER TABLE users ADD COLUMN session_version integer DEFAULT 0 NOT NULL;`。

`auth/session.ts`：

```ts
export interface SessionData {
  userId: string;
  tenantId: string;
  lastRenewedAt: number;
  sessionVersion: number;
}
```

`createSession` 的 data 参数接受 `sessionVersion?: number`，存储 `sessionVersion ?? 0`；`readSession` 校验缺失时为 0；`readSessionWithRenewal` 保留该字段。

`middleware/auth.ts`：`findActiveUser` 返回 `{ status, sessionVersion } | null`；`resolveSessionActor` 在版本不一致时返回 `null`；token 分支只看 status。

`routes/auth.ts`：登录时 `createSession(..., { userId, tenantId, sessionVersion: user.sessionVersion })`；注册时为 0。

`actions/member.ts`：`disableMember` 与 `resetMemberPassword` 的 `update` 增加 `sessionVersion: sql\`${users.sessionVersion} + 1\``。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter worker test test/session.test.ts test/auth.test.ts test/members.test.ts`
Expected: PASS。

Run: `pnpm --filter worker test`
Expected: 全过。

- [ ] **Step 5: Commit**

```bash
git add packages/worker/src/db/schema.ts packages/worker/drizzle packages/worker/src/auth/session.ts packages/worker/src/middleware/auth.ts packages/worker/src/routes/auth.ts packages/worker/src/actions/member.ts packages/worker/test/session.test.ts packages/worker/test/auth.test.ts packages/worker/test/members.test.ts
git commit -m "feat(auth): invalidate sessions through session version"
```

---

### Task 6: 成员更新与 last-admin 守卫

**Files:**
- Modify: `packages/worker/src/actions/member.ts`
- Modify: `packages/worker/src/actions/index.ts`
- Modify: `packages/worker/src/demo/gate.ts`（加入 `member.update`）
- Modify: `packages/web/src/pages/admin/MembersPage.vue`
- Modify: `packages/web/src/locales/zh-CN.ts`
- Create: `packages/web/src/ui/UiSelect.vue`（如页面需要 select）
- Test: `packages/worker/test/members.test.ts`、`packages/worker/test/demo-guard.test.ts`

**Interfaces:**
- Produces: `member.update` 动作，输入 `{ id: string; name?: string; role?: "tenant_admin"|"experimenter"|"viewer"; status?: "active"|"disabled" }`，返回 `{ id, email, name, role, status, createdAt }`；`tenant_admin`；`trustDefault: "confirm"`；审计 `user`。
- Consumes: Task 5 的 `sessionVersion`；现有 `member.list` 行形状。

- [ ] **Step 1: 写失败测试**

`members.test.ts` 覆盖：

- 改名成功且 `member.list` 返回新名字；
- `viewer → experimenter` 后该成员可创建 layer（或直接断言 `member.list` role 变化 + 旧会话下一请求角色变化）；
- `experimenter → tenant_admin` 成功；
- 禁用后重新启用，`status` 回到 active；
- 只有一个 admin 时禁用自己返回 `400 cannot_disable_self`，禁用/降级“最后一个其他 admin”返回 `409 last_admin`；
- 两个 admin 并发互相禁用：恰好一个 200、一个 409，且至少一个 active；
- 非 admin 调用返回 403；跨租户 id 返回 404。

`demo-guard.test.ts` 加：demo admin 调 `member.update` 返回 `403 demo_guarded`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter worker test test/members.test.ts test/demo-guard.test.ts`
Expected: `member.update` 未注册，失败。

- [ ] **Step 3: 实现动作**

在 `member.ts` 定义 `updateMember`。实现顺序：

1. 先按 `id + tenantId` 读 membership + user，缺失 → 404。
2. 若 `input.status === "disabled"`：用一条条件 UPDATE 同时检查“目标不是 active admin 或存在另一个 active admin”，并 `session_version + 1`；`changes === 0` 时区分 404 / `409 last_admin`。
3. 若 `input.role` 且目标当前是 `tenant_admin`、新角色不是：用一条条件 UPDATE 检查存在另一个 active tenant_admin；`changes === 0` → `409 last_admin`。
4. 若 `input.role` 其他情况：直接更新 membership。
5. 若 `input.name`：更新 users.name。
6. 返回重新查询的成员行。

禁止 `input.id === actor.userId && input.status === "disabled"` → `400 cannot_disable_self`。

在 `actions/index.ts` 注册 `updateMember`；在 `demo/gate.ts` 的 `DEMO_GUARDED_ACTIONS` 加入 `"member.update"`。

- [ ] **Step 4: 实现 UI**

`MembersPage.vue` 的每行操作增加「编辑」：打开 `AdminModal`，字段为 name（UiInput）、role（新建 `UiSelect` 或原生 select）、status（active/disabled）。提交调用 `member.update`，成功后 `loadMembers()`。self 行隐藏 status=disabled 选项。`locales/zh-CN.ts` 补 `page.members.edit*`、`role.*`、`status.*` 文案。

- [ ] **Step 5: 跑测试与构建**

Run: `pnpm --filter worker test test/members.test.ts test/demo-guard.test.ts`
Run: `pnpm --filter web build`
Expected: 全过。

- [ ] **Step 6: Commit**

```bash
git add packages/worker/src/actions/member.ts packages/worker/src/actions/index.ts packages/worker/src/demo/gate.ts packages/worker/test/members.test.ts packages/worker/test/demo-guard.test.ts packages/web/src/pages/admin/MembersPage.vue packages/web/src/locales/zh-CN.ts packages/web/src/ui/UiSelect.vue
git commit -m "feat(members): add member update with last-admin guard"
```

---

### Task 7: 自助改密

**Files:**
- Create: `packages/worker/src/actions/account.ts`
- Modify: `packages/worker/src/actions/index.ts`
- Modify: `packages/worker/src/demo/gate.ts`（加入 `account.changePassword`）
- Create: `packages/web/src/pages/AccountPage.vue`
- Modify: `packages/web/src/router.ts`
- Modify: `packages/web/src/layouts/AppLayout.vue`
- Modify: `packages/web/src/locales/zh-CN.ts`
- Test: `packages/worker/test/account.test.ts`（新建）、`packages/worker/test/demo-guard.test.ts`

**Interfaces:**
- Produces: `account.changePassword`，输入 `{ current_password: string; new_password: string }`，输出 `{ ok: true }`；任意已认证角色；`sessionOnly: true`；`trustDefault: "confirm"`；审计 summary `user`。
- Consumes: Task 5 的 `sessionVersion`。

- [ ] **Step 1: 写失败测试**

`account.test.ts`：

- 正确当前密码 + 新密码（≥8）→ 200；旧 cookie 请求 `/api/auth/me` 401；新密码登录 200；旧密码登录 401。
- 错误当前密码 → `400 invalid_current_password`，旧会话仍 200。
- 新密码 < 8 → `400 invalid_params`。
- 用 Bearer token 调 `account.changePassword` → `403 session_required`。
- 改密后该用户的 API token 仍可用（`/api/auth/me` 200）。

`demo-guard.test.ts`：demo 账号调用 → `403 demo_guarded`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter worker test test/account.test.ts test/demo-guard.test.ts`
Expected: 动作不存在。

- [ ] **Step 3: 实现动作**

`account.ts` 使用 `verifyPassword` 校验当前密码，`hashPassword` 生成新 hash；`update users set passwordHash=?, sessionVersion=sessionVersion+1 where id=?`；审计 `{ entity: "user", entityId: actor.userId, mode: "summary" }`。注册到 `actions/index.ts`，加入 `DEMO_GUARDED_ACTIONS`。

- [ ] **Step 4: 实现页面与路由**

`AccountPage.vue`：卡片 + 三个密码输入 + 提交；成功后调用 `auth.logout()` 并 `router.replace("/login")`。`router.ts` 加 `/settings/account`（无 role meta）；`AppLayout.vue` 用户菜单加「账号设置」链接。

- [ ] **Step 5: 跑测试与构建**

Run: `pnpm --filter worker test test/account.test.ts test/demo-guard.test.ts`
Run: `pnpm --filter web test && pnpm --filter web build`
Expected: 全过。

- [ ] **Step 6: Commit**

```bash
git add packages/worker/src/actions/account.ts packages/worker/src/actions/index.ts packages/worker/src/demo/gate.ts packages/worker/test/account.test.ts packages/worker/test/demo-guard.test.ts packages/web/src/pages/AccountPage.vue packages/web/src/router.ts packages/web/src/layouts/AppLayout.vue packages/web/src/locales/zh-CN.ts
git commit -m "feat(account): add self-service password change"
```

---

### Task 8: Token 归属与 `/settings/tokens`

**Files:**
- Modify: `packages/worker/src/actions/token.ts`
- Modify: `packages/web/src/router.ts`
- Modify: `packages/web/src/pages/admin/TokensPage.vue`
- Modify: `packages/web/src/layouts/AppLayout.vue`
- Modify: `packages/web/src/locales/zh-CN.ts`
- Test: `packages/worker/test/tokens.test.ts`

**Interfaces:**
- Produces: `token.list` 输入 `{ all?: boolean }`，输出 `{ id, name, prefix, createdAt, lastUsedAt, revokedAt, userEmail? }[]`；`token.create` / `token.list` / `token.revoke` 权限改为 `roles: ["tenant_admin","experimenter","viewer"], sessionOnly: true`。
- Consumes: 现有 `api_tokens` 表与 `users` 表。

- [ ] **Step 1: 写失败测试**

`tokens.test.ts`：

- viewer/experimenter 创建 token → 200；`token.list` 默认只返回自己的。
- 非 admin 传 `all: true` 仍只返回自己的。
- admin 传 `all: true` 返回全租户，并带 `userEmail`。
- experimenter A 吊销 B 的 token → 404；admin 吊销 B 的 token → 200。
- Bearer token 调 `token.list` → 403 `session_required`（既有用例保留）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter worker test test/tokens.test.ts`
Expected: 新断言失败。

- [ ] **Step 3: 实现动作**

`tokenManagementPermission` 改为三角色 + `sessionOnly`。`listTokens` 输入 `z.object({ all: z.boolean().optional() })`；非 admin 忽略 `all`；admin `all` 时 join users 取 `userEmail`。`revokeToken` 先按 tenant 读取 token 的 `userId`；若 `userId !== actor.userId && actor.role !== "tenant_admin"` → 404；再执行条件吊销。

- [ ] **Step 4: 实现页面与路由**

`router.ts` 把 `/admin/tokens` 改为 `/settings/tokens`（无 role meta），保留旧路径重定向；`AppLayout.vue` 的 tokens 导航 `roles: null`。`TokensPage.vue`：admin 显示「查看全部成员」开关；表格按开关加 owner 列；调用 `token.list` 时传 `{ all }`。

- [ ] **Step 5: 跑测试与构建**

Run: `pnpm --filter worker test test/tokens.test.ts`
Run: `pnpm --filter web build`
Expected: 全过。

- [ ] **Step 6: Commit**

```bash
git add packages/worker/src/actions/token.ts packages/worker/test/tokens.test.ts packages/web/src/router.ts packages/web/src/pages/admin/TokensPage.vue packages/web/src/layouts/AppLayout.vue packages/web/src/locales/zh-CN.ts
git commit -m "feat(tokens): scope token listing and revocation by owner"
```

---

### Task 9: 租户级 tar.gz 导出

**Files:**
- Create: `packages/worker/src/export/tar.ts`
- Create: `packages/worker/src/export/tenant-export.ts`
- Create: `packages/worker/src/routes/tenant.ts`
- Modify: `packages/worker/src/index.ts`（挂载 `tenant` 路由）
- Modify: `packages/worker/src/demo/gate.ts`（加入 `tenant.export`）
- Modify: `packages/web/src/pages/OverviewPage.vue`
- Modify: `packages/web/src/locales/zh-CN.ts`
- Test: `packages/worker/test/tenant-export.test.ts`（新建）

**Interfaces:**
- Produces: `buildTar(files: { name: string; content: string }[]): Uint8Array`；`buildTenantExport(db, tenantId): Promise<{ files; counts }>`；`GET /v1/tenant/export`（`/api` 别名同源）返回 `application/gzip`。
- Consumes: 现有 schema 的全部业务表；Task 2 的双挂载。

- [ ] **Step 1: 写失败测试**

`tenant-export.test.ts`：

- 构造一个租户 + layer/experiment/variant/config version/metric/rollup/snapshot/link/webhook/audit；请求导出 200，`Content-Type: application/gzip`，`Content-Disposition` 含 attachment。
- gunzip + untar 后：`manifest.json` 的 `format`、`credentials: "excluded"`、`redactions`、counts 与各 JSONL 行数一致。
- `link_configs` 行没有 `tokenCiphertext`；`api_tokens` 行没有 `tokenHash`；`users` 行没有 `passwordHash`；`event_webhooks` 行没有 `url`。
- 另一个租户的同名数据不出现。
- 非 admin → 403；demo 账号 → 403 `demo_guarded`；把 `exportLimits.maxBytes` 调小 → 413 `export_too_large`。
- 成功后 `audit_logs` 有 `tenant.export`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter worker test test/tenant-export.test.ts`
Expected: 404。

- [ ] **Step 3: 实现 tar 与导出**

`tar.ts` 从 QJ `packages/core/src/export/tar.ts` 本地化（保留 AGPL attribution），实现 USTAR header + 512 对齐 + 双零块。

`tenant-export.ts`：

```ts
export const exportLimits = { maxBytes: 20 * 1024 * 1024 };
export async function buildTenantExport(db: DrizzleDb, tenantId: string): Promise<{
  files: { name: string; content: string }[];
  counts: Record<string, number>;
}>
```

- 用 90 个 id 一批的 `chunkedByIds` 处理 `experimentId`/`userId` IN 查询。
- 实体顺序：tenants、users、memberships、api_tokens、audit_logs、layers、experiments、variants、config_versions、metric_definitions、experiment_metrics、rollups、report_snapshots、trust_policies、experiment_links、variant_qj_data、qj_rounds；`event_webhooks` 只输出 `{ tenant_id, has_webhook: true }`。
- `toExportRow` 把 camelCase 转 snake_case，Date → ISO。
- `manifest.json` 用 `JSON.stringify(..., null, 2)`。

`routes/tenant.ts`：

```ts
tenantRoutes.get("/export", requireAuth, requireRole("tenant_admin"), async (c) => { ... });
```

用 `isDemoGuarded(c.env, actor, "tenant.export")` 拒绝 demo；`buildTenantExport` → `buildTar` → 20MB 检查 → `CompressionStream("gzip")` → `c.body(gzipped, 200, headers)`；写审计 `tenant.export`，detail 为 `counts`。

- [ ] **Step 4: 挂载与 UI**

`index.ts` 的 `createApiApp` 加 `api.route("/tenant", tenantRoutes)`。`OverviewPage.vue` 在 admin 时显示「导出全部数据」按钮：`fetch(apiUrl("/v1/tenant/export"))`，`response.blob()`，`URL.createObjectURL` 下载 `trafficlab-export.tar.gz`；失败显示 `apiErrorMessage`。

- [ ] **Step 5: 跑测试与构建**

Run: `pnpm --filter worker test test/tenant-export.test.ts`
Run: `pnpm --filter worker test`
Run: `pnpm --filter web build`
Expected: 全过。

- [ ] **Step 6: Commit**

```bash
git add packages/worker/src/export packages/worker/src/routes/tenant.ts packages/worker/src/index.ts packages/worker/src/demo/gate.ts packages/worker/test/tenant-export.test.ts packages/web/src/pages/OverviewPage.vue packages/web/src/locales/zh-CN.ts
git commit -m "feat(export): add tenant tar.gz data export"
```

---

### Task 10: 分桶配置包与测试向量

**Files:**
- Create: `packages/worker/src/bucketing/vectors.ts`（生成）
- Create: `scripts/sync-bucketing-vectors.mjs`
- Modify: `packages/worker/src/actions/assignment.ts`
- Modify: `packages/worker/src/actions/index.ts`
- Modify: `packages/web/src/pages/PlaygroundPage.vue`
- Modify: `packages/web/src/locales/zh-CN.ts`
- Modify: `.github/workflows/ci.yml`（向量同步检查）
- Test: `packages/worker/test/assignment-export.test.ts`（新建）

**Interfaces:**
- Produces: `assignment.export` 动作，输入 `{ layer_id: string }`，输出：
  ```ts
  {
    format: "trafficlab.bucketing-config/v1";
    generated_at: string;
    layer: { id: string; name: string; salt: string };
    algorithm: { hash: "sha256"; separator: ":"; bucket_count: 10000; spec_version: "v1" };
    experiments: AssignmentConfigExperiment[];
    test_vectors: typeof BUCKETING_VECTORS_V1;
  }
  ```
  权限任意已认证角色；`trustDefault: "auto"`；审计 summary `assignment`。
- Consumes: `loadRunningLayerConfig` 的 salt/experiments/variants。

- [ ] **Step 1: 写失败测试**

`assignment-export.test.ts`：

- 创建 layer + 两个 running 实验 + 变体；调用 `assignment.export`；断言 `format`、`algorithm.bucket_count === 10000`、`layer.salt`、`experiments[].rangeStart/rangeEnd`、`test_vectors.length === 100`。
- 跨租户 layer → 404。
- viewer 可调用。
- 从 catalog 能看到 `assignment.export`（`catalog-coverage` 或直接 `GET /api/actions-catalog`）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter worker test test/assignment-export.test.ts`
Expected: 动作不存在。

- [ ] **Step 3: 生成向量模块**

`scripts/sync-bucketing-vectors.mjs`：读取 `bucketing-vectors/v1.json`，写入 `packages/worker/src/bucketing/vectors.ts`：

```ts
// Generated from bucketing-vectors/v1.json; run scripts/sync-bucketing-vectors.mjs.
export const BUCKETING_VECTORS_V1 = [/* 100 entries */] as const;
```

CI 加：`node scripts/sync-bucketing-vectors.mjs && git diff --exit-code packages/worker/src/bucketing/vectors.ts`。

- [ ] **Step 4: 实现动作与 UI**

`assignment.ts` 把 `loadRunningLayerConfig` 返回的 layer 补上 `name`；新增 `assignmentExport`，返回上述形状。注册到 `actions/index.ts`。

`PlaygroundPage.vue` 在 layer 选择旁加「下载配置包」按钮：调用 `assignment.export`，`JSON.stringify(payload, null, 2)` 下载 `trafficlab-bucketing-<layer>.json`。

- [ ] **Step 5: 跑测试与构建**

Run: `node scripts/sync-bucketing-vectors.mjs && git diff --exit-code packages/worker/src/bucketing/vectors.ts`
Run: `pnpm --filter worker test test/assignment-export.test.ts`
Run: `pnpm --filter web build`
Expected: 全过。

- [ ] **Step 6: Commit**

```bash
git add packages/worker/src/bucketing/vectors.ts scripts/sync-bucketing-vectors.mjs packages/worker/src/actions/assignment.ts packages/worker/src/actions/index.ts packages/worker/test/assignment-export.test.ts packages/web/src/pages/PlaygroundPage.vue packages/web/src/locales/zh-CN.ts .github/workflows/ci.yml
git commit -m "feat(assignment): export bucketing config bundle with vectors"
```

---

### Task 11: 公开 landing 与登录后仪表盘

**Files:**
- Create: `packages/web/src/pages/LandingPage.vue`
- Create: `packages/web/src/composables/useDemoStatus.ts`
- Create: `packages/web/src/utils/landing.ts`（纯 CTA 选择函数）
- Create: `packages/web/src/utils/landing.test.ts`
- Modify: `packages/web/src/router.ts`
- Modify: `packages/web/src/layouts/AppLayout.vue`
- Modify: `packages/web/src/pages/OverviewPage.vue`
- Modify: `packages/web/src/stores/auth.ts`（导出 demo 账号/密码常量）
- Modify: `packages/web/src/locales/zh-CN.ts`

**Interfaces:**
- Produces: 匿名 `/` → LandingPage；已登录 `/` → 重定向 `/overview`；`useDemoStatus(): { demo: Ref<boolean>; loaded: Ref<boolean> }`。
- Consumes: Task 12 的 `/api/demo/status`（未完成时按 `demo: false` 降级）。

- [ ] **Step 1: 写失败测试**

`packages/web/src/utils/landing.test.ts` 测试 CTA 选择：

```ts
import { landingCta } from "./landing";

expect(landingCta({ loggedIn: true, demo: true, needsSetup: false })).toBe("console");
expect(landingCta({ loggedIn: false, demo: true, needsSetup: false })).toBe("demo");
expect(landingCta({ loggedIn: false, demo: false, needsSetup: true })).toBe("setup");
expect(landingCta({ loggedIn: false, demo: false, needsSetup: false })).toBe("login");
```

`landing.ts` 导出：

```ts
export type LandingCta = "console" | "demo" | "setup" | "login";
export function landingCta(input: {
  loggedIn: boolean;
  demo: boolean;
  needsSetup: boolean;
}): LandingCta;
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter web test src/utils/landing.test.ts`
Expected: 模块不存在。

- [ ] **Step 3: 实现 LandingPage**

页面结构：

- 顶部：wordmark「TrafficLab」+ GitHub + 登录/控制台按钮 + ThemeToggle。
- Hero：标题「流量怎么分，哪个版本更好」；副标题强调确定性分桶 + 轻量统计 + 姐妹项目联动。
- 三种接入方式卡片：Assignment API、TypeScript SDK、配置导出。
- demo 模式时显示「以管理员身份体验」「以实验负责人身份体验」，调用 `auth.login` 后 `router.push("/overview")`。
- 在 `stores/auth.ts` 导出固定的 demo 账号与密码常量（与 worker `demo/gate.ts` 的 `demo-admin@trafficlab.dev` / `demo-experimenter@trafficlab.dev`、种子密码 `demo2026` 对齐），LandingPage 不得散落硬编码邮箱。
- 未 demo 时显示登录/初始化 CTA。
- 页脚：AGPL / GitHub。

`useDemoStatus` 模块级缓存 `api<{ demo: boolean }>("/api/demo/status")`，失败置 false。

- [ ] **Step 4: 路由与导航**

`router.ts`：删掉 `HomeView`；`/` 路由直接用 `LandingPage`（在 AppLayout 外，`PUBLIC_PATHS` 保留 `/`）；`/overview` 继续是 AppLayout 子路由。`LandingPage` 的 `onMounted` 先 `auth.fetchMe()`，已登录则 `router.replace("/overview")`。

`AppLayout.vue`：`NavItem.key` 删除 `"home"`；导航只保留 `overview`，标签改为「概览」；`tokens` 的 `roles` 改为 `null`（Task 8 已做则保留）。`locales` 删除/替换 `page.home.*` 为 `page.landing.*`。

- [ ] **Step 5: 仪表盘增强**

`OverviewPage.vue`：`summary.experiments.total === 0` 时显示空状态卡，三个 CTA：「新建分层」→ `/layers`、「分配 Playground」→ `/playground`、「接入 SDK」→ 锚点/README；非空时保持现有 KPI/状态/最近结论。admin 显示 Task 9 的导出按钮。

- [ ] **Step 6: 跑测试与构建**

Run: `pnpm --filter web test && pnpm --filter web build`
Expected: 全过。

- [ ] **Step 7: Commit**

```bash
git add packages/web/src/pages/LandingPage.vue packages/web/src/composables/useDemoStatus.ts packages/web/src/utils/landing.ts packages/web/src/utils/landing.test.ts packages/web/src/router.ts packages/web/src/layouts/AppLayout.vue packages/web/src/pages/OverviewPage.vue packages/web/src/stores/auth.ts packages/web/src/locales/zh-CN.ts
git commit -m "feat(web): add public landing and logged-in dashboard"
```

---

### Task 12: demo status / reset 路由

**Files:**
- Create: `packages/worker/src/routes/demo.ts`
- Modify: `packages/worker/src/env.ts`（`DEMO_RESET_TOKEN?`）
- Modify: `packages/worker/src/index.ts`（挂载）
- Modify: `packages/worker/src/demo/gate.ts`（导出 `DEMO_RESET_CRON`）
- Modify: `packages/worker/.dev.vars.example`
- Modify: `README.md`
- Test: `packages/worker/test/demo-routes.test.ts`（新建）

**Interfaces:**
- Produces: `GET /v1/demo/status` → `{ demo: false }` 或 `{ demo: true, resetCron: "17 3 * * *" }`（公开）；`POST /v1/demo/reset` → `{ ok: true }`，要求 `Authorization: Bearer <DEMO_RESET_TOKEN>`。
- Consumes: `seedDemo`、`isDemoMode`、`DEMO_RESET_TOKEN`。

- [ ] **Step 1: 写失败测试**

`demo-routes.test.ts`：

- `DEMO_MODE` 未设置：status `{ demo: false }`；reset 404。
- `DEMO_MODE = "true"` 且 `DEMO_RESET_TOKEN = "secret"`：status `{ demo: true, resetCron: "17 3 * * *" }`；无 token 401；错误 token 401；正确 token 200 且 demo 数据存在。
- `DEMO_MODE = "true"` 但无 `DEMO_RESET_TOKEN`：reset 503 `demo_reset_not_configured`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter worker test test/demo-routes.test.ts`
Expected: 404。

- [ ] **Step 3: 实现路由**

`demo.ts`：

```ts
demoRoutes.get("/status", (c) => {
  if (!isDemoMode(c.env)) return c.json({ demo: false });
  return c.json({ demo: true, resetCron: DEMO_RESET_CRON });
});

demoRoutes.post("/reset", async (c) => {
  if (!isDemoMode(c.env)) return c.json({ error: "not_found" }, 404);
  if (!c.env.DEMO_RESET_TOKEN) return c.json({ error: "demo_reset_not_configured" }, 503);
  if (c.req.header("authorization") !== `Bearer ${c.env.DEMO_RESET_TOKEN}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await seedDemo(createDb(c.env));
  return c.json({ ok: true });
});
```

`env.ts` 加 `DEMO_RESET_TOKEN?: string`；`demo/gate.ts` 导出 `DEMO_RESET_CRON = "17 3 * * *"`；`index.ts` 的 `createApiApp` 加 `api.route("/demo", demoRoutes)`。

- [ ] **Step 4: 文档**

`.dev.vars.example` 加 `# DEMO_RESET_TOKEN=`；README 的 demo 部署节加：

```bash
pnpm --filter worker exec wrangler secret put DEMO_RESET_TOKEN --env demo
curl -X POST https://trafficlab-demo.example.com/v1/demo/reset \
  -H "Authorization: Bearer $DEMO_RESET_TOKEN"
```

- [ ] **Step 5: 跑测试**

Run: `pnpm --filter worker test test/demo-routes.test.ts`
Run: `pnpm --filter worker test`
Expected: 全过。

- [ ] **Step 6: Commit**

```bash
git add packages/worker/src/routes/demo.ts packages/worker/src/env.ts packages/worker/src/index.ts packages/worker/src/demo/gate.ts packages/worker/.dev.vars.example README.md packages/worker/test/demo-routes.test.ts
git commit -m "feat(demo): add demo status and token-guarded reset endpoints"
```

---

### Task 13: 发布工程

**Files:**
- Create: `CHANGELOG.md`
- Create: `CONTRIBUTING.md`
- Create: `SECURITY.md`
- Create: `scripts/check-release-versions.mjs`
- Modify: `.github/workflows/ci.yml`（publish-npm job + version check）
- Modify: `package.json`、`packages/worker/package.json`、`packages/web/package.json`、`packages/sdk/package.json`、`packages/mcp/package.json`（版本 0.2.0）
- Modify: `README.md`
- Test: `node scripts/check-release-versions.mjs v0.2.0` / 错误 tag

**Interfaces:**
- Produces: tag `v0.2.0` → 校验版本 → 发布 `@trafficlab/sdk` / `@trafficlab/mcp`（NPM_TOKEN 存在时）→ 现有 Cloudflare deploy job。
- Consumes: Task 1 的 CI 基线。

- [ ] **Step 1: 写版本校验脚本与测试**

`scripts/check-release-versions.mjs`：读取 `process.argv[2]`，必须匹配 `/^v\d+\.\d+\.\d+$/`；去掉 `v` 后与 `packages/sdk/package.json.version`、`packages/mcp/package.json.version` 比较；不一致 `process.exit(1)`。

Run: `node scripts/check-release-versions.mjs v0.2.0`（先临时把版本改成 0.2.0）→ exit 0；`v0.3.0` → exit 1。

- [ ] **Step 2: 写文档**

`CHANGELOG.md`：Keep a Changelog 格式；`## [0.2.0] - 2026-12-08` 列出 M8；`## [0.1.0]` 概述 M1–M7。
`CONTRIBUTING.md`：环境、测试、迁移、提交规范、发布、demo reset、安全。
`SECURITY.md`：漏洞报告、CREDENTIAL_KEY、token、导出限制。

- [ ] **Step 3: CI publish job**

在 `.github/workflows/ci.yml` 加：

```yaml
publish-npm:
  runs-on: ubuntu-latest
  needs: [test, build-web]
  if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')
  steps:
    - uses: actions/checkout@v4
    - uses: pnpm/action-setup@v4
    - uses: actions/setup-node@v4
      with:
        node-version: 22
        cache: pnpm
        registry-url: https://registry.npmjs.org
    - run: pnpm install --frozen-lockfile
    - run: node scripts/check-release-versions.mjs "$GITHUB_REF_NAME"
    - run: pnpm --filter @trafficlab/sdk build && pnpm --filter @trafficlab/mcp build
    - name: Publish if NPM_TOKEN is configured
      env:
        NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
      run: |
        if [ -z "$NODE_AUTH_TOKEN" ]; then
          echo "::notice::NPM_TOKEN is not configured; skipping npm publish."
          exit 0
        fi
        publish_if_new() {
          name="$1"
          dir="$2"
          version=$(node -p "require('./$dir/package.json').version")
          if npm view "$name@$version" version >/dev/null 2>&1; then
            echo "skip $name@$version (already published)"
          else
            pnpm --filter "$name" publish --access public --no-git-checks
          fi
        }
        publish_if_new @trafficlab/sdk packages/sdk
        publish_if_new @trafficlab/mcp packages/mcp
```

- [ ] **Step 4: 版本与 README**

把 root/worker/web/sdk/mcp 的 version 改为 `0.2.0`；更新 README 当前进度 M8、`/v1`、账号、导出、landing、demo reset、发布流程、D1 备份。

- [ ] **Step 5: 验证**

Run: `node scripts/check-release-versions.mjs v0.2.0`
Run: `pnpm --filter @trafficlab/sdk build && pnpm --filter @trafficlab/mcp build`
Run: `pnpm --filter web build`
Expected: 全过。

- [ ] **Step 6: Commit**

```bash
git add CHANGELOG.md CONTRIBUTING.md SECURITY.md scripts/check-release-versions.mjs .github/workflows/ci.yml package.json packages/worker/package.json packages/web/package.json packages/sdk/package.json packages/mcp/package.json README.md
git commit -m "chore(release): prepare v0.2.0 with npm publish workflow"
```

---

### Task 14: backlog 小项

**Files:**
- Modify: `packages/worker/src/demo/gate.ts`（`metric.delete`）
- Modify: `packages/worker/src/links/orchestrate.ts`（catch 谓词）
- Modify: `packages/worker/src/actions/report.ts`（CSV 前导空白）
- Test: `packages/worker/test/demo-guard.test.ts`、`packages/worker/test/qj-launch.test.ts`、`packages/worker/test/report-export.test.ts`

**Interfaces:**
- Produces: demo 账号不能 `metric.delete`；`link.qjLaunch` 的失败 catch 不覆盖 `operator_force_fail`；CSV 公式守卫覆盖前导空格/tab。

- [ ] **Step 1: 写失败测试**

- demo-guard：demo admin 调 `metric.delete` → `403 demo_guarded`。
- qj-launch：在 launch 的 `creating` 写回前把行置为 `failed / operator_force_fail`，launch 失败后错误仍为 `operator_force_fail`（状态仍 failed）。
- report-export：指标名 `" =SUM(A1)"` 导出后固定为 `"' =SUM(A1)"`（`'` 加在原值最前面，保留前导空格）；tab 前导同理。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter worker test test/demo-guard.test.ts test/qj-launch.test.ts test/report-export.test.ts`
Expected: 新断言失败。

- [ ] **Step 3: 实现**

- `DEMO_GUARDED_ACTIONS` 加 `"metric.delete"`。
- `launchVariant` 的 catch `update` 的 `where` 改为 `and(eq(qjRounds.id, rowId), eq(qjRounds.status, "creating"))`。
- `CSV_FORMULA_PREFIX` 改为 `/^\s*[=+\-@]/`，命中时仍加 `'` 前缀。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter worker test test/demo-guard.test.ts test/qj-launch.test.ts test/report-export.test.ts`
Run: `pnpm --filter worker test`
Expected: 全过。

- [ ] **Step 5: Commit**

```bash
git add packages/worker/src/demo/gate.ts packages/worker/src/links/orchestrate.ts packages/worker/src/actions/report.ts packages/worker/test/demo-guard.test.ts packages/worker/test/qj-launch.test.ts packages/worker/test/report-export.test.ts
git commit -m "fix: close demo, qj launch, and csv backlog items"
```

---

## Self-Review

**Spec coverage:**
- 3.1.1 测试/CI → Task 1。
- 3.1.2 账号治理 → Task 5–8。
- 3.1.3 数据出口 → Task 9–10。
- 3.1.4 API 版本化 → Task 2–4。
- 3.1.5 入口与 demo → Task 11–12。
- 3.1.6 发布工程 → Task 13。
- 3.1.7 backlog → Task 14（以及 Task 6–9 内的 demo 守卫）。
- Review Focus 1 → Task 5/6；2 → Task 8；3 → Task 9；4 → Task 2–4；5 → Task 6–7/9/14。

**Type consistency:**
- `member.update` 返回成员行；`member.list` 行形状一致。
- `token.list` 输入 `all`，输出 `userEmail?`；UI 使用同一字段。
- `assignment.export` 输出 `trafficlab.bucketing-config/v1`；Playground 直接 JSON 下载。
- `apiUrl` 被 Task 9 的下载按钮使用；Task 3 定义。

**Step scan:** 每个任务有失败测试、实现、通过、提交；UI 任务额外有 build 步骤。无 TBD/“appropriate validation”。

**Proportion:** 计划是任务级接口与测试，不是完整代码；算法只给关键签名与数据形状。

**Known execution notes:**
- Task 9 的 tar 解析测试可复用 QJ `packages/core/test/export.test.ts` 的 `untar` 辅助函数（本地化）。
- 任务 3 不逐个改页面路径，而是在 `api()` 统一改写，避免触碰用户正在编辑的 `ExperimentDetailPage.vue`。
- 任务 13 的 CI publish job 需要仓库配置 `NPM_TOKEN`；缺失时明确跳过。
