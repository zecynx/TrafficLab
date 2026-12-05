# M1 地基 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 搭建 TrafficLab 的 monorepo 地基：多租户 D1 数据层、命令层（动作注册表 + dispatcher + 审计，方案 C 的核心）、认证（首用户 bootstrap、KV 会话、Bearer token）、成员管理与最小可用 Web 界面。

**Architecture:** 所有领域操作经由命令层 dispatch（权限、校验、审计挂在该层）；Web 路由是命令层的薄封装（`POST /api/actions/:name`），为 M2 的 MCP 工具自动生成奠定结构基础。认证端点（cookie 语义）为常规 REST，但中间件产出的 Actor 直接喂给命令层。

**Tech Stack:** pnpm monorepo（packages/worker + web + mcp + sdk 占位）；Cloudflare Workers + Hono 4 + D1 (Drizzle ORM 0.45) + KV 会话；Vitest 4 + @cloudflare/vitest-pool-workers（miniflare 真实 D1/KV）；Vue 3.5 + Vite 7 + Pinia + vue-i18n（zh-CN），自研深色 ui 组件层（不引入 Element Plus，与 SearchBadcase 同决策）；zod v4（worker）。

**Spec:** `docs/2026-12-05-traffic-lab-design.md`（M1 范围：脚手架 + 命令层骨架 + 认证/token + 审计 + 多租户）

## Global Constraints

- 仅 Workers runtime：worker 代码禁止 Node builtins；密码哈希用 `argon2-wasm-edge`（显式 WASM 注入），参数 `timeCost=3, memorySize=65536, parallelism=1, hashLength=32`。
- 会话 cookie：`tl_session=<token>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`；清除变体 `Max-Age=0`。会话 TTL 7 天，滑动续期节流 ≥1h（KV 1 write/key/s 限制）。
- 首用户 bootstrap：`setup_state` 哨兵表，并发注册靠 UNIQUE 约束兜底 → `409 bootstrap_conflict`；哨兵+tenant+user+tenant_admin membership 在一个 `db.batch` 里提交。
- 所有业务表带 `tenant_id`；跨租户 id 访问与不存在不可区分 → 404。
- **所有领域写操作必须经命令层 dispatch；禁止路由层直接写库**（审计、权限、MCP 对等全靠它）。
- 错误信封统一 `{ error: "<snake_code>" }`（校验失败附带 `issues`）；`src/validation.ts` 全局包装 `@hono/zod-validator`，路由只从该文件 import `zValidator`。
- 审计日志 append-only、**无外键**（实体删除后审计仍存活）；`detail` 永不存凭据/密码，输入脱敏（key 匹配 `/password|token|secret/i` 的值替换为 `"[redacted]"`）。动作可声明 `audit.mode: "summary"`（不落 input detail，为 M3 高频事件端点预留）。
- 全局 `app.onError` 用 `sanitizeError` 后打日志：剥离 DrizzleQueryError 绑定参数（可能含 token hash），重复 bundle 的 `instanceof` 用 constructor-name fallback；永远返回 `500 { error: "internal_server_error" }`。
- UI 文案全部走 vue-i18n `t(...)`（zh-CN only，key 约定 `page.<page>.<key>` / `layout.*`），组件里禁止硬编码中文。
- pnpm 10 + Node ≥ 20（`.nvmrc` = `20`）+ wrangler ≥ 4；`packageManager: "pnpm@10.30.3"`。
- Conventional Commits；迁移由 `pnpm --filter worker exec drizzle-kit generate` 生成，检查 SQL 只含本表不夹带漂移；`wrangler.toml` 的 `[[d1_databases]]` 配 `migrations_dir = "drizzle"`。
- `opencode.json`：`{ "$schema": "https://opencode.ai/config.json", "model": "opencode-go/deepseek-v4.1-flash" }`。
- 测试约定：`packages/worker/vitest.config.ts` 用 `cloudflareTest` + `readD1Migrations` 注入 `TEST_MIGRATIONS` binding，`remoteBindings: false`；每个测试文件 `beforeAll` 里 `applyD1Migrations(env.DB, env.TEST_MIGRATIONS)`；HTTP 测试走 `SELF.fetch`，cookie 用 `sessionCookieOf(res)` 提取。
- 角色体系（设计文档已定）：`tenant_admin` / `experimenter` / `viewer`。token 前缀 `tl_`；token 上限 20/人。

## Review Focus

1. **并发首注册**：两个请求同时过 pre-check，第二个必须拿到 `409 bootstrap_conflict` 而非 500（→ Task 6 测试）。
2. **禁用用户立即失效**：`users.status='disabled'` 后，其会话 cookie 与 Bearer token 都必须在下一次请求得到 401（→ Task 6 测试）。
3. **sessionOnly 动作被 Bearer 调用**：token 不能管理 token，必须 `403 session_required`，且跨租户 token id 与不存在不可区分 → 404（→ Task 7 测试）。
4. **dispatch 异常路径**：未知动作 → `404 unknown_action`；zod 校验失败 → `400 invalid_params` + issues；role 不足 → `403 forbidden`；错误响应不泄露绑定参数（→ Task 5 测试）。
5. **审计脱敏与 summary 模式**：`detail` 中 password/token 字段必须 `"[redacted]"`；`audit.mode: "summary"` 的动作只写 entity/action 不落 input detail；审计写入失败只 `console.error` 不影响业务结果（→ Task 5 测试）。

---

### Task 1: Monorepo 脚手架 + CI

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.nvmrc`, `.gitignore`, `opencode.json`, `.github/workflows/ci.yml`
- Create: `packages/worker/package.json`, `packages/worker/tsconfig.json`, `packages/worker/wrangler.toml`, `packages/worker/drizzle.config.ts`, `packages/worker/vitest.config.ts`, `packages/worker/src/index.ts`, `packages/worker/src/env.ts`
- Create: `packages/web/package.json`, `packages/web/tsconfig.json`, `packages/web/vite.config.ts`, `packages/web/index.html`
- Create: `packages/mcp/package.json`, `packages/mcp/tsconfig.json`, `packages/mcp/src/index.ts`（占位，M2 填）
- Create: `packages/sdk/package.json`, `packages/sdk/tsconfig.json`, `packages/sdk/src/index.ts`（占位，M2 填分桶 SDK）
- Test: `packages/worker/test/smoke.test.ts`

**Interfaces:**
- Produces: 根 scripts `pnpm -r test`、`pnpm --filter worker dev/deploy`；worker `Env` interface（`DB: D1Database; SESSIONS: KVNamespace; ASSETS: Fetcher; TEST_MIGRATIONS?: { name: string; queries: string[] }[]`，注释说明 TEST_MIGRATIONS 仅测试注入；类型为 readD1Migrations 实际注入值结构）；`GET /api/health → { ok: true }`。
- Consumes: 无。

- [ ] **Step 1: Write the failing test**

`packages/worker/test/smoke.test.ts`：

```ts
/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";

describe("smoke", () => {
  it("GET /api/health returns ok", async () => {
    const res = await SELF.fetch("https://example.com/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter worker test`
Expected: FAIL（`src/index.ts` 尚不存在 / health 未实现）

- [ ] **Step 3: Implement scaffold**

按 Global Constraints 写各配置文件。依赖版本对齐 SearchBadcase（同栈同版本：worker deps `hono ^4.13.0`、`drizzle-orm ^0.45.4`、`zod ^4.6.7`、`@hono/zod-validator ^0.9.1`、`argon2-wasm-edge ^1.0.23`；dev `vitest ^4.1.12`、`@cloudflare/vitest-pool-workers ^0.23.0`、`wrangler ^4.168.0`、`drizzle-kit ^0.31.11`、`typescript ^5.9.3`）。`tsconfig.base.json`：ES2022、ESNext modules、`moduleResolution: bundler`、strict、noEmit；worker extends 加 `types: ["@cloudflare/workers-types"]`；web 加 DOM lib + `vite/client`；mcp 与 sdk override `module/moduleResolution: "NodeNext"`、outDir dist、noEmit false。`wrangler.toml`：`compatibility_date`、`[[d1_databases]]`（binding `DB` + `migrations_dir = "drizzle"`）、`[[kv_namespaces]]`（binding `SESSIONS`）、`[assets] directory = "../web/dist"` + `not_found_handling = "single-page-application"`。`src/index.ts`：Hono app + `onError`（sanitizeError 占位，Task 5 完整化）+ `/api/health` + `export default { fetch: app.fetch } satisfies ExportedHandler<Env>`。CI：job `test`（`pnpm install --frozen-lockfile` → `pnpm -r test`）+ `build-web`；deploy job 留到 Task 12。

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm install && pnpm --filter worker test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: monorepo scaffold with worker health endpoint"
```

### Task 2: D1 schema + 迁移 + db client

**Files:**
- Create: `packages/worker/src/db/schema.ts`, `packages/worker/src/db/client.ts`
- Create: `packages/worker/drizzle/0000_init.sql`（drizzle-kit 生成）
- Test: `packages/worker/test/db.test.ts`

**Interfaces:**
- Produces: `createDb(env: Env): DrizzleDb`；schema exports `tenants, users, memberships, setupState, apiTokens, auditLogs`；类型 `MembershipRole = "tenant_admin" | "experimenter" | "viewer"`。
- Consumes: Task 1 的 `Env`。

- [ ] **Step 1: Write the failing test**

`test/db.test.ts`：建表后 (1) 插入重复 email 的 user → `rejects.toThrow()`；(2) 同一 user 在同一 tenant 插两条 membership → throw；(3) 删 user 后其 audit_logs 行仍在（无外键级联）。

```ts
/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, applyD1Migrations } from "cloudflare:test";
import { beforeAll, describe, it, expect } from "vitest";
import { createDb } from "../src/db/client";
import { users, memberships } from "../src/db/schema";

beforeAll(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });

describe("schema constraints", () => {
  it("rejects duplicate email", async () => {
    const db = createDb(env as unknown as import("../src/env").Env);
    const row = { id: crypto.randomUUID(), email: "a@x.com", name: "A", passwordHash: "h" };
    await db.insert(users).values(row);
    await expect(db.insert(users).values({ ...row, id: crypto.randomUUID() })).rejects.toThrow();
  });
  it("rejects duplicate (user, tenant) membership", async () => { /* 同上模式 */ });
  it("audit_logs survive user deletion", async () => { /* 插 user → 插 audit → 删 user → audit 仍在 */ });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter worker test test/db.test.ts`
Expected: FAIL（schema 不存在）

- [ ] **Step 3: Implement**

`src/db/schema.ts`（表结构决定如下，含 QueryJudge 同款 `createdAt()` helper）：

```ts
export const tenants = sqliteTable("tenants", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  status: text("status", { enum: ["active", "disabled"] }).notNull().default("active"),
  createdAt: createdAt(),
});
export type MembershipRole = "tenant_admin" | "experimenter" | "viewer";
export const memberships = sqliteTable("memberships", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id),
  tenantId: text("tenant_id").notNull().references(() => tenants.id),
  role: text("role", { enum: ["tenant_admin", "experimenter", "viewer"] }).notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("memberships_user_tenant_idx").on(t.userId, t.tenantId)]);
export const setupState = sqliteTable("setup_state", {
  id: text("id").primaryKey(),
  createdAt: createdAt(),
});
export const apiTokens = sqliteTable("api_tokens", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  userId: text("user_id").notNull(),
  name: text("name").notNull(),
  prefix: text("prefix").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: createdAt(),
  lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  revokedAt: integer("revoked_at", { mode: "timestamp" }),
});
export const auditLogs = sqliteTable("audit_logs", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  userId: text("user_id"),          // null = system action
  action: text("action").notNull(), // "token.create"
  entity: text("entity").notNull(),
  entityId: text("entity_id"),
  detail: text("detail"),           // JSON，脱敏后；summary 模式为 null
  createdAt: createdAt(),
}, (t) => [index("audit_logs_tenant_id_created_at_idx").on(t.tenantId, t.createdAt)]);
```

`src/db/client.ts`：`export type DrizzleDb = DrizzleD1Database<typeof schema>; export function createDb(env: Env) { return drizzle(env.DB, { schema }); }`。生成迁移：`pnpm --filter worker exec drizzle-kit generate`，检查 SQL 只含本批表。

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter worker test test/db.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: d1 schema for tenants, users, memberships, tokens, audit"
```

### Task 3: 密码哈希与 token 工具

**Files:**
- Create: `packages/worker/src/auth/crypto.ts`
- Test: `packages/worker/test/crypto.test.ts`

**Interfaces:**
- Produces: `hashPassword(password: string): Promise<string>`、`verifyPassword(hash: string, password: string): Promise<boolean>`、`generateToken(): string`（32 字节随机 → 64 hex）、`hashApiToken(token: string): Promise<string>`（SHA-256 hex）、常量 `API_TOKEN_PREFIX = "tl_"`。
- Consumes: 无。

- [ ] **Step 1: Write the failing test**

```ts
describe("crypto", () => {
  it("hashPassword/verifyPassword roundtrip", async () => {
    const h = await hashPassword("pw123456");
    expect(await verifyPassword(h, "pw123456")).toBe(true);
    expect(await verifyPassword(h, "wrong")).toBe(false);
  });
  it("generateToken returns 64 hex chars", () => {
    expect(generateToken()).toMatch(/^[0-9a-f]{64}$/);
  });
  it("hashApiToken is sha-256 hex and deterministic", async () => {
    const t = "tl_" + generateToken();
    expect(await hashApiToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashApiToken(t)).toBe(await hashApiToken(t));
  });
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/crypto.test.ts` → FAIL（模块不存在）

- [ ] **Step 3: Implement** `src/auth/crypto.ts`：`argon2-wasm-edge` 显式 WASM 注入（`import argon2WASM from "argon2-wasm-edge/wasm/argon2.wasm"` + `setWASMModules` + 一次性 `ensureWASM()`），参数见 Global Constraints；`hashApiToken` 用 `crypto.subtle.digest("SHA-256", …)`。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: argon2id password hashing and token utils"`

### Task 4: KV 会话服务

**Files:**
- Create: `packages/worker/src/auth/session.ts`
- Test: `packages/worker/test/session.test.ts`

**Interfaces:**
- Produces:
  - `SESSION_TTL_SECONDS = 604800`
  - `interface SessionData { userId: string; tenantId: string; lastRenewedAt: number }`
  - `createSession(kv: KVNamespace, data: Omit<SessionData, "lastRenewedAt">): Promise<string>`
  - `readSession(kv, token): Promise<SessionData | null>`
  - `readSessionWithRenewal(kv, token): Promise<{ session: SessionData; renewed: boolean } | null>`
  - `destroySession(kv, token): Promise<void>`
- Consumes: `generateToken`（Task 3）。

- [ ] **Step 1: Write the failing test**

```ts
describe("session", () => {
  it("create → read roundtrip", async () => {
    const token = await createSession(env.SESSIONS, { userId: "u1", tenantId: "t1" });
    const s = await readSession(env.SESSIONS, token);
    expect(s?.userId).toBe("u1");
  });
  it("read unknown token returns null", async () => {
    expect(await readSession(env.SESSIONS, "nope")).toBeNull();
  });
  it("renewal is throttled within an hour", async () => {
    const token = await createSession(env.SESSIONS, { userId: "u1", tenantId: "t1" });
    const a = await readSessionWithRenewal(env.SESSIONS, token);
    const b = await readSessionWithRenewal(env.SESSIONS, token);
    expect(a?.renewed).toBe(true);
    expect(b?.renewed).toBe(false); // 节流：1h 内不重复写
  });
  it("destroy removes the session", async () => { /* create → destroy → read = null */ });
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/session.test.ts` → FAIL

- [ ] **Step 3: Implement** `src/auth/session.ts`：key `sess:<token>`；value JSON `{ userId, tenantId, lastRenewedAt }`；续期节流 `SESSION_RENEWAL_INTERVAL_MS = 3_600_000`；续期写失败 catch + console.error 后仍返回 session（best-effort）。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: kv session service with throttled sliding renewal"`

### Task 5: 命令层核心（方案 C 基石）+ 审计

**Files:**
- Create: `packages/worker/src/actions/types.ts`, `packages/worker/src/actions/registry.ts`, `packages/worker/src/actions/dispatch.ts`, `packages/worker/src/actions/index.ts`
- Create: `packages/worker/src/audit/log.ts`
- Test: `packages/worker/test/actions.test.ts`

**Interfaces:**
- Produces（后续所有任务与 M2+ 依赖的核心）：

```ts
// src/actions/types.ts
export type ActorType = "user" | "token" | "system";
export interface Actor {
  type: ActorType;
  userId: string | null;              // system 时为 null
  tenantId: string;                   // public 动作时可为 ""
  role: MembershipRole | null;
  authMethod: "session" | "token" | "system";
}
export type Permission =
  | { kind: "public" }
  | { kind: "role"; roles: MembershipRole[]; sessionOnly?: boolean };
export interface ActionContext { db: DrizzleDb; kv: KVNamespace; actor: Actor }
export interface ActionDef<I = unknown, O = unknown> {
  name: string;                        // "token.create" 风格，唯一
  description: string;                 // 英文，供 M2 MCP 工具描述
  input: ZodType<I>;
  permission: Permission;
  trustDefault: "auto" | "confirm";    // M4+ 系统 Agent 据此执行信任策略
  audit: {
    entity: string;
    entityId?: (out: O) => string | null;
    mode?: "detail" | "summary";       // detail（默认）落脱敏 input；summary 不落 input（M3 高频事件端点预留，M3 扩展为计数聚合）
  };
  handler: (ctx: ActionContext, input: I) => Promise<O>;
}
export class ActionError extends Error {
  constructor(public status: number, public code: string, public issues?: unknown) { super(code); }
}
export function defineAction<I, O>(def: ActionDef<I, O>): ActionDef<I, O>;

// src/actions/registry.ts
export function registerAction(def: ActionDef): void;
export function getAction(name: string): ActionDef | undefined;
export function listActions(): Pick<ActionDef, "name" | "description" | "permission" | "trustDefault" | "input">[];

// src/actions/dispatch.ts
export async function dispatchAction(
  base: { db: DrizzleDb; kv: KVNamespace }, actor: Actor, name: string, rawInput: unknown,
): Promise<unknown>;

// src/audit/log.ts
// 注意（M1 实施裁决，与 SearchBadcase 同决策）：dispatch 成功路径 **await** 审计写入——
// Workers runtime 中未 await 的 promise 可能在响应结束后被终止，审计会丢失。写入失败
// 仍吞掉（catch + console.error，绝不传播）。auditLog 导出为 fire-and-forget 便捷形式，
// 供非 dispatch 调用点使用；dispatch 内部 await 同一底层 writeAuditLog。
export function auditLog(db: DrizzleDb, entry: {
  tenantId: string; userId: string | null; action: string;
  entity: string; entityId?: string | null; detail?: unknown;
}): void;  // fire-and-forget：内部 catch + console.error
```

- Consumes: Task 2 schema/db、Task 4 session。

- [ ] **Step 1: Write the failing test**

`test/actions.test.ts`（用三个测试动作：`echo.public`（permission public）、`echo.admin`（role tenant_admin + sessionOnly，audit detail）、`echo.summary`（role tenant_admin，audit `mode: "summary"`），audit entity 均 `"test"`）：

```ts
describe("dispatchAction", () => {
  it("unknown action → 404 unknown_action", async () => {
    await expect(dispatch(base, actor, "nope", {})).rejects.toMatchObject({ status: 404, code: "unknown_action" });
  });
  it("invalid input → 400 invalid_params with issues", async () => {
    await expect(dispatch(base, actor, "echo.admin", { wrong: 1 }))
      .rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });
  it("null role on role action → 401 unauthorized; viewer → 403 forbidden", async () => { /* 两个断言 */ });
  it("token actor on sessionOnly action → 403 session_required", async () => { /* authMethod: "token" */ });
  it("success returns handler output and writes redacted audit row", async () => {
    const out = await dispatch(base, adminActor, "echo.admin", { note: "x", password: "secret1" });
    expect(out).toEqual({ note: "x", password: "secret1" });
    const rows = await db.select().from(auditLogs);
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe("echo.admin");
    expect(rows[0].detail).not.toContain("secret1");
    expect(rows[0].detail).toContain("[redacted]");
  });
  it("summary mode writes audit row without input detail", async () => {
    await dispatch(base, adminActor, "echo.summary", { note: "x", password: "secret1" });
    const rows = await db.select().from(auditLogs);
    expect(rows[0].action).toBe("echo.summary");
    expect(rows[0].detail).toBeNull(); // 不落 input，连脱敏后的也不落
  });
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/actions.test.ts` → FAIL

- [ ] **Step 3: Implement**

dispatch 流程（顺序固定）：`getAction`（无 → ActionError 404 `unknown_action`）→ zod `safeParse`（失败 → 400 `invalid_params` + issues）→ permission 检查（public 跳过；`actor.role === null` → 401 `unauthorized`；`role` 不在列表 → 403 `forbidden`；`sessionOnly && authMethod === "token"` → 403 `session_required`）→ `handler` → 成功后写审计（`mode: "summary"` → `detail = null`；否则 `detail = { input: redact(rawInput) }`，`redact` 把 key 匹配 `/password|token|secret/i` 的值换成 `"[redacted]"`）→ 返回 output。handler 抛错原样上抛（由路由层 sanitize）。`src/actions/index.ts`：import 并 `registerAction` 全部领域动作（本里程碑：`token.*`、`member.*`），导出 `dispatchAction`。同时把 `sanitizeError` 从 Task 1 占位补全（剥离 DrizzleQueryError 绑定参数，constructor-name fallback）。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: command layer with action registry, dispatch, redacted audit"`

### Task 6: 认证路由 + 中间件（bootstrap/login/logout/me）

**Files:**
- Create: `packages/worker/src/middleware/auth.ts`, `packages/worker/src/middleware/tenant.ts`, `packages/worker/src/routes/auth.ts`, `packages/worker/src/validation.ts`
- Modify: `packages/worker/src/index.ts`（挂载 `/api/auth`、`/api/setup/status`）
- Test: `packages/worker/test/auth.test.ts`

**Interfaces:**
- Produces:
  - `SESSION_COOKIE = "tl_session"`；`buildSessionCookie(token): string`、`clearSessionCookie(): string`
  - 中间件（Hono `createMiddleware`）：`requireAuth`（双凭据：Bearer `tl_…` 优先 → `hashApiToken` 查 `api_tokens`（`revokedAt IS NULL`），throttled hourly 写 `last_used_at`；否则 cookie → KV；两支都每次请求复查 `users.status='active'`；任何失败 → `401 { error: "unauthorized" }`，绝不 500；成功后 `c.set("actor", Actor)`）、`requireSession`（`actor.authMethod === "token"` → `403 session_required`）、`requireRole(...roles)`（查 memberships，无 → `403 forbidden`）、`tenantScope`（`c.set("tenantId", actor.tenantId)`，20 行同 QueryJudge 模式）
  - 路由：`GET /api/setup/status → { needsSetup: boolean }`（public）；`POST /api/auth/register {name,email,password} → 200 { ok: true }` + Set-Cookie（错误：`403 registration_closed`、`409 bootstrap_conflict`、`409 email_taken`）；`POST /api/auth/login {email,password} → 200 { ok: true }` + Set-Cookie（`401 invalid_credentials`，不区分未知邮箱/错误密码）；`POST /api/auth/logout → 204`；`GET /api/auth/me → { user: {id,email,name}, tenant: {id,name}, role }`。tenant 命名 `` `${name} 的团队` ``。
  - `src/validation.ts`：全局 hook，`400 { error: "invalid_params", issues }`。
- Consumes: Task 2/3/4/5 全部。

- [ ] **Step 1: Write the failing test**

```ts
describe("auth", () => {
  it("first register bootstraps tenant and sets cookie; second register → 403 registration_closed", async () => { /* postAuth helper；断言 set-cookie 含 tl_session=、/api/auth/me 返回 role tenant_admin、tenant 名 "A 的团队" */ });
  it("concurrent bootstrap conflict maps to 409 bootstrap_conflict", async () => { /* 直接 db.batch 两次插 setup_state 模拟 / 或对未迁移库断言 UNIQUE→ActionError 映射 */ });
  it("login does not distinguish unknown email vs wrong password", async () => { /* 两者均 401 invalid_credentials */ });
  it("disabled user's session is rejected immediately", async () => {
    // register → cookie 可用 → db.update(users).set({status:"disabled"}) → 带 cookie 请求 me → 401
  });
  it("logout clears cookie and destroys session", async () => { /* 204 + Max-Age=0 + readSession null */ });
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/auth.test.ts` → FAIL

- [ ] **Step 3: Implement**

按接口实现。bootstrap：`db.batch([insert setup_state, insert tenant, insert user, insert membership])`；UNIQUE 冲突按 table 名映射（`setup_state` → `409 bootstrap_conflict`，`users.email` → `409 email_taken`）。注册/登录成功后 `createSession` + `buildSessionCookie`。`requireAuth` 两支都复查 `users.status`。`me` 从 `c.get("actor")` 组装响应。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: auth bootstrap, login, session middleware"`

### Task 7: 动作 HTTP 桥 + token 管理动作

**Files:**
- Create: `packages/worker/src/actions/token.ts`
- Create: `packages/worker/src/routes/actions.ts`
- Modify: `packages/worker/src/index.ts`（挂载 `/api/actions`）
- Test: `packages/worker/test/tokens.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/actions/:name`（`requireAuth + tenantScope`）：body 为 raw input；成功 `200` 返回 output JSON；`ActionError` → 对应 status + `{ error, issues? }`。
  - 动作 `token.create`（input `{ name: string(1..64) }`，permission `role: [tenant_admin, experimenter]` + `sessionOnly: true`）→ `{ id, name, prefix, token }`（明文仅此一次）；`token.list`（input `{}`，同权限）→ 数组 `{ id, name, prefix, createdAt, lastUsedAt, revokedAt }`；`token.revoke`（input `{ id: string }`，同权限）→ `{ ok: true }`。
  - 约束：`tl_` + 64 hex；存 SHA-256；`API_TOKEN_LIMIT = 20`，原子 `INSERT … SELECT … WHERE (SELECT COUNT(*) …) < 20`（超限 → `429 token_limit`）；revoke 用条件 UPDATE `WHERE revoked_at IS NULL AND tenant_id = ?`，`meta.changes === 0` → `404 not_found`（跨租户 id 同样 404）。
- Consumes: Task 5 命令层、Task 6 中间件、Task 3 token 工具。

- [ ] **Step 1: Write the failing test**

```ts
describe("token actions via HTTP bridge", () => {
  it("create returns plaintext once; list shows prefix only; auth with token works", async () => {
    // 注册 → POST /api/actions/token.create {name:"cli"} → 200，token 匹配 /^tl_[0-9a-f]{64}$/
    // token.list → prefix 一致且无 token 字段
    // 用 Authorization: Bearer <token> 调 GET /api/auth/me → 200
  });
  it("token credential calling token.create → 403 session_required", async () => { /* Bearer 调 actions/token.create */ });
  it("revoke is idempotent-safe: second revoke → 404 not_found; cross-tenant id → 404", async () => { /* revoke 两次 + 伪造 uuid */ });
  it("21st token → 429 token_limit", async () => { /* 循环 create 20 次后第 21 次断言 */ });
  it("unknown action → 404 unknown_action; bad input → 400 invalid_params", async () => { /* POST /api/actions/nope + token.create 缺 name */ });
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/tokens.test.ts` → FAIL

- [ ] **Step 3: Implement**

`src/actions/token.ts` 用 `defineAction` 写三个动作并在 `src/actions/index.ts` 注册。`src/routes/actions.ts`：20 行薄桥——`app.post("/:name", requireAuth, tenantScope, async c => { try { const out = await dispatchAction({db, kv}, c.get("actor"), c.req.param("name"), await c.req.json()); return c.json(out); } catch (e) { if (e instanceof ActionError || constructor-name 匹配) return c.json({ error: e.code, ...(e.issues ? { issues: e.issues } : {}) }, e.status); throw e; } })`。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: actions http bridge and api token management actions"`

### Task 8: 成员管理动作

**Files:**
- Create: `packages/worker/src/actions/member.ts`
- Modify: `packages/worker/src/actions/index.ts`（注册）
- Test: `packages/worker/test/members.test.ts`

**Interfaces:**
- Produces（全部 permission `role: [tenant_admin]`，entity `"user"`）：
  - `member.invite`：input `{ email: string email, name: string, role: enum(experimenter, viewer) }` → output `{ id, email, name, role, initialPassword }`（初始密码 `generateToken().slice(0, 12)` 哈希入库，仅此一次返回）；email 已存在 → `409 email_taken`。
  - `member.list`：input `{}` → 本 tenant 成员数组 `{ id, email, name, role, status, createdAt }`。
  - `member.resetPassword`：input `{ id }` → `{ initialPassword }`；id 不存在/跨租户 → `404 not_found`。
  - `member.disable`：input `{ id }` → `{ ok: true }`；同时删除该用户全部 KV 会话不可行（KV 无法按 user 遍历），靠 `requireAuth` 每次请求复查 `status` 即时生效（注释说明）。
- Consumes: Task 5/6/3。

- [ ] **Step 1: Write the failing test**

```ts
describe("member actions", () => {
  it("invite returns initialPassword once and login with it works", async () => { /* invite → 用 initialPassword login → me 返回该 role */ });
  it("duplicate email → 409 email_taken", async () => {});
  it("experimenter role calling member.invite → 403 forbidden", async () => { /* viewer/experimenter actor */ });
  it("disable immediately invalidates the member's session", async () => { /* invite → login → disable → me with old cookie → 401 */ });
  it("resetPassword on unknown id → 404 not_found", async () => {});
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/members.test.ts` → FAIL

- [ ] **Step 3: Implement** — `defineAction` 四个动作，注册进 `actions/index.ts`。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: member invite, list, reset-password, disable actions"`

### Task 9: Web 脚手架 + 深色 ui 原语 + API client + i18n

**Files:**
- Create: `packages/web/src/main.ts`, `packages/web/src/App.vue`, `packages/web/src/router.ts`, `packages/web/src/i18n.ts`, `packages/web/src/locales/zh-CN.ts`
- Create: `packages/web/src/api/client.ts`
- Create: `packages/web/src/ui/{UiButton.vue,UiInput.vue,UiCard.vue,UiTable.vue,UiBadge.vue}` + `packages/web/src/ui/ui.css`（CSS 变量深色主题）
- Create: `packages/web/src/stores/auth.ts`
- Test: `packages/web/src/api/client.test.ts`

**Interfaces:**
- Produces:
  - `api<T>(path: string, init?: RequestInit): Promise<T>`；`class ApiError extends Error { constructor(public status: number, public code: string) }`；非 2xx 解析 `{ error }` 抛 ApiError；204 → undefined。
  - `useAuthStore()`：`fetchMe()`（缓存一次）、`refreshUser()`（单调 `meRequestSeq` 防陈旧响应覆盖）、`login/register/logout`、`needsSetup()`。
  - router：`requireAuthGuard`（public：`/`、`/login`、`/setup`；未认证 → `needsSetup() ? /setup : /login?redirect=…`）。
  - i18n：`createI18n({ legacy: false, locale: "zh-CN", fallbackLocale: "zh-CN" })`。
- Consumes: worker API（Task 6/7/8）。

- [ ] **Step 1: Write the failing test**

`src/api/client.test.ts`（mock fetch）：

```ts
describe("api client", () => {
  it("non-2xx throws ApiError with envelope code", async () => {
    global.fetch = mockResponse(401, { error: "unauthorized" });
    await expect(api("/api/auth/me")).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });
  it("204 resolves to undefined", async () => { /* mockResponse(204) */ });
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter web test` → FAIL

- [ ] **Step 3: Implement**

`vite.config.ts`：`plugins: [vue()]`、`server.proxy { "/api": "http://localhost:8787" }`、`test.environment = "happy-dom"`。`main.ts`：`createApp(App).use(createPinia()).use(router).use(i18n).mount("#app")`。ui 原语为最小深色实现（`ui.css` 定义 `--bg`、`--fg`、`--accent`、`--border` 等变量；组件只依赖变量，不引第三方库）。auth store 与 router guard 按接口写。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: web scaffold with dark ui primitives, i18n, api client"`

### Task 10: Setup / Login 页面 + 应用壳

**Files:**
- Create: `packages/web/src/pages/SetupPage.vue`, `packages/web/src/pages/LoginPage.vue`, `packages/web/src/layouts/AppLayout.vue`, `packages/web/src/pages/ForbiddenPage.vue`（`/403`）
- Test: `packages/web/src/stores/auth.test.ts`（store 行为：seq 防陈旧、logout 清态）

**Interfaces:**
- Produces: 路由 `/setup`、`/login`、`/403`；`AppLayout` 含导航壳（按 role 过滤菜单项，仅 UX 层；产品名 TrafficLab）。
- Consumes: Task 9 全部。

- [ ] **Step 1: Write the failing test**

```ts
describe("auth store", () => {
  it("refreshUser ignores stale responses via seq", async () => { /* 两次 refreshUser，先 resolve 后发者 → 状态取后者 */ });
  it("logout increments seq and clears user", async () => {});
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter web test src/stores/auth.test.ts` → FAIL

- [ ] **Step 3: Implement** — SetupPage：`name/email/password` 表单 → `register` → 进 `/`；LoginPage：登录 → `redirect` 参数回跳；AppLayout：顶栏（产品名 TrafficLab、用户菜单、退出）+ 侧边导航占位（M2 起填业务页）。所有文案 `t(...)`。

- [ ] **Step 4: Run test to verify it passes** — 同上 → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: setup, login pages and app shell"`

### Task 11: 管理页（成员 / Token / 审计日志）

**Files:**
- Create: `packages/worker/src/routes/audit.ts`（`GET /api/audit-logs`，`requireRole("tenant_admin")`，page size 50，可选 `action/entity/from/to` 过滤）
- Modify: `packages/worker/src/index.ts`（挂载）
- Create: `packages/web/src/pages/admin/{MembersPage.vue,TokensPage.vue,AuditPage.vue}`
- Test: `packages/worker/test/audit.test.ts`

**Interfaces:**
- Produces: `GET /api/audit-logs → { rows: AuditRow[], nextCursor?: string }`（createdAt 游标分页，50/页）。
- Consumes: Task 5 audit 表、Task 6 中间件、Task 10 AppLayout。

- [ ] **Step 1: Write the failing test**

```ts
describe("audit-logs read API", () => {
  it("tenant_admin sees own tenant rows only, newest first", async () => { /* 注册两个 tenant（需绕过 registration_closed：直接 db 插第二套）→ 各自产生 audit → admin 只见自己 */ });
  it("experimenter role → 403 forbidden", async () => {});
  it("action filter narrows rows", async () => { /* ?action=token.create */ });
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/audit.test.ts` → FAIL

- [ ] **Step 3: Implement** — worker 路由 + 三个管理页：MembersPage（列表/邀请弹窗/重置密码/禁用，初始密码一次性展示），TokensPage（创建/列表/撤销，明文一次性展示 + 复制按钮），AuditPage（表格 + action/entity 过滤）。全部走 Task 9 的 `api` 与 ui 原语。

- [ ] **Step 4: Run test to verify it passes** — `pnpm --filter worker test test/audit.test.ts` → PASS；`pnpm --filter web build` 通过

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: admin pages for members, tokens, audit logs"`

### Task 12: 部署管线 + README

**Files:**
- Create: `packages/worker/scripts/deploy.sh`, `README.md`, `LICENSE`（AGPL v3 全文）
- Modify: `.github/workflows/ci.yml`（加 deploy job）

**Interfaces:**
- Produces: `deploy.sh`（remote migrate → `pnpm --filter web build` → `wrangler deploy`）；CI deploy job gated on tag push + secrets，迁移在 deploy 前。
- Consumes: 全部。

- [ ] **Step 1: Verify locally**

Run: `pnpm -r test && pnpm --filter web build && pnpm --filter worker exec wrangler deploy --dry-run`
Expected: 全绿；dry-run 无错误。

- [ ] **Step 2: Write README** — 产品定位（一段：一层简单的壳，确定性分桶规范三种用法）、架构图（命令层为中心）、快速开始（`pnpm install` → `wrangler d1 create` → `pnpm --filter worker dev`）、部署说明、AGPL v3 声明、与 QueryJudge / SearchBadcase 的三姐妹关系。

- [ ] **Step 3: Commit** — `git add -A && git commit -m "docs: readme, license, deploy pipeline"`

## Self-Review 记录

- Spec 覆盖：M1 范围（脚手架/命令层/认证/token/审计/多租户）→ Task 1/5/6/7/5+11/2 全覆盖；信任策略字段（`trustDefault`）在 Task 5 落地元数据，系统 Agent 执行语义随 M4 实现；`audit.mode: "summary"` 为 M3 高频事件端点预留（M3 计划时扩展为计数聚合）；MCP 生成骨架与 SDK 在 M2 计划。
- 类型一致性：`Actor`/`ActionDef`/`dispatchAction`/`auditLog`/`createDb`/`ApiError` 签名在 Task 5–11 间一致核对过；`tl_session`、`tl_`、`SESSION_TTL_SECONDS`、`API_TOKEN_LIMIT` 全文一致；角色枚举 `tenant_admin/experimenter/viewer` 与 schema、dispatch、成员动作一致。
- Review Focus 五条均已映射到对应任务的测试步骤。
- 比例：测试代码块为断言级决策，实现步骤只给签名与文件路径，无函数体 transcript；schema 与命令层类型块为跨任务接口钉死，属必要决策。
- 后续里程碑（M2 分桶规范+SDK+Playground+MCP 管线、M3 事件聚合、M4 统计报告+决策流、M5 姐妹联动、M6 MCP 全覆盖、M7 报表/导出/打磨）各自单独成计划，在每个里程碑开始时按本计划同流程产出。
