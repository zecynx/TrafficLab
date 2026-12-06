# M6 MCP 全覆盖 + SDK 打磨 + 打磨 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 完成 Agent 一等公民承诺的最后三块：信任策略全量强制执行（CaseLoop M3 同款语义）、MCP 托管 HTTP 传输 + 全量覆盖验证、SDK 事件上报助手与 npm 发布就绪；顺带清理各里程碑 backlog 中的正确性残留（transition 竞态、queue 尺寸守卫、QJ 楔死逃生口、configure 原子化）。

**Architecture:** 信任强制执行放在 dispatch 层单点（token actor + resolveTrust==confirm → 403 trust_requires_human，cookie 不受影响），与 CaseLoop `domain/trust.ts` 先例逐字对齐。MCP 托管传输在 Worker 上加 `/api/mcp` JSON-RPC 端点（initialize / tools/list / tools/call，POST-only 响应，Bearer 鉴权），与 stdio 包共用同一份 catalog——两个客户端同一动作层的承诺保持结构成立。SDK track 助手把 assignment 归属（variant_key + config_version）自动映射到事件负载 snake_case 字段（设计文档钉的「SDK 自动填充」）。

**Tech Stack:** 同 M1–M5；无新依赖。

**Spec:** `docs/2026-12-05-traffic-lab-design.md`（M6 范围：MCP 工具全覆盖 + SDK 打磨 + 打磨）；信任语义先例：`../CaseLoop/packages/worker/src/domain/trust.ts` + `actions/dispatch.ts`（同款架构）

## Global Constraints

- M1–M5 全部约束沿用。
- **信任强制执行（钉死，CaseLoop 同款）**：dispatch 在 permission 检查后、handler 前加信任检查——仅 `actor.authMethod === "token"` 时查 `resolveTrust(db, tenantId, action)`（租户覆盖行优先，否则动作 trustDefault），`confirm` → `403 trust_requires_human`；cookie session 不受影响（人类可执行确认动作）；policy lookup 只对 token actor 付出（性能钉死）。`report.refresh` Cron 既有行为不变（Cron 直接读策略，不经 dispatch）。
- **默认映射保持 M4 钉死**：`auto` = report.refresh / assignment.assign；`confirm` = experiment.conclude / start / pause / resume / archive。enforcement 落地后 token 调这五个 confirm 默认动作 → 403，租户可 trust.set 放宽——**存量测试审计**：凡以 token 身份调 confirm 默认动作的测试必须改为 cookie 或先 trust.set auto。
- **MCP catalog 信任元数据（钉死）**：catalog 每动作输出增 `trustDefault` 与 `requiresHuman: boolean`（= resolveTrust==confirm 对该租户生效）；MCP 工具 description 对 confirm 动作追加「Requires human confirmation (trust policy): calls via API token are rejected with trust_requires_human unless the tenant sets this action to auto.」。
- **托管 MCP（钉死）**：`POST /api/mcp`，Bearer `tl_...` 鉴权（复用 requireAuth），JSON-RPC 2.0 子集：`initialize`（→ server name/version/instructions 同 stdio）、`tools/list`（→ 与 stdio 同 catalog 生成）、`tools/call`（→ dispatchAction，错误信封映射同 stdio `toErrorResult` 语义）；POST-only 响应（无 SSE 流），`notifications/initialized` 无操作返回；未知方法 → JSON-RPC `-32601`。**过滤 sessionOnly 动作**（同 stdio）。Zod 输入校验沿用动作层。
- **SDK track（钉死）**：`TrafficLabClient.track(events: TrackEvent[]): Promise<TrackResult>`；`TrackEvent = { experimentId: string; event: string; unitId?: string; props?: Record<string, unknown> }`；POST `{baseUrl}/api/events`，单事件负载 `{experiment_id, event, unit_id, variant_id, config_version, props}`——unitId 缺省时 variant/config 也缺省（consumer 现算语义不变）；`variant_id` ← `getAssignment(unitId).variantKey`、`config_version` ← `.configVersion`（SDK 自动填充）；assignment 为 null（未命中实验）→ variant_id/config_version 缺省；`config_not_loaded` 未 refresh → throw；错误映射：HTTP 非 2xx → `track_failed`（含 status），网络 → `network_error`。
- **npm 发布就绪（钉死，不实际发布）**：packages/sdk 与 packages/mcp 的 package.json 去 `private: true`、补 `description/license(AGPL-3.0)/repository/files/publishConfig(access: public)`；`npm pack --dry-run` 验证产物内容；README 相应段落从「workspace 私有包」改为「发布就绪，实际发布由维护者执行 `npm publish`」。发布动作本身留给用户。
- **backlog 清理钉死语义**：transition 竞态按 M4 update/delete 先例（UPDATE/DELETE 谓词含 status + changes=0 → 查询区分 409/404 + withPreBatch 回归测试）；queue 128KiB 守卫在 event.ingest 入队前逐消息估尺寸（JSON 序列化字节数），超限 → 该消息计入 invalid 不投递（行级容错语义一致）；`link.qjFail`（permission `[tenant_admin, experimenter]`）：input `{ experiment_id }` → `{ failed: number }`，把该实验全部非终态（creating/rating）追踪行置 failed（error 填 `operator_force_fail`）——QJ 长停机/凭据丢失时的逃生口；`experiment.qj.configure` 的 link 行 + 变体行写入改 `db.batch` 原子提交。
- 角色权限、i18n、Conventional Commits、迁移顺延（本里程碑 schema 无新增表，若 backlog 项需要则顺延编号）。

## Review Focus

1. **cookie 被误伤**：信任检查若误对 cookie session 生效，人类管理员反而锁死 confirm 动作 → Task 1 cookie/token 双侧测试。
2. **存量测试破窗**：confirm 默认动作的 token 调用测试在 enforcement 落地后批量失败 → Task 1 全量套件审计。
3. **托管 MCP 与 stdio 口径漂移**：两处各自生成工具清单不一致即违背方案 C → Task 3/4 同 catalog 同源断言。
4. **track 归属漂移**：SDK 填充的 variant_id 与 consumer 现算口径不一致则报告归因错乱 → Task 5 端到端测试（track → consumer 归属断言）。
5. **逃生口滥用**：link.qjFail 把健康在途轮次置 failed 则比楔死更糟 → Task 8 测试钉「仅非终态行受影响 + 幂等」。

---

### Task 1: 信任策略强制执行（dispatch 层）+ catalog 信任元数据

**Files:**
- Create: `packages/worker/src/domain/trust.ts`
- Modify: `packages/worker/src/actions/dispatch.ts`（信任检查插入点）、`packages/worker/src/routes/catalog.ts`（catalog 输出增 trustDefault + requiresHuman）
- Test: `packages/worker/test/trust-enforcement.test.ts`

**Interfaces:**
- Produces: `resolveTrust(db, tenantId, action: { name, trustDefault }): Promise<"auto" | "confirm">`（租户覆盖行优先）；dispatch 语义：token actor + confirm → `403 trust_requires_human`（permission 检查后、handler 前）；catalog 动作输出增 `trustDefault: "auto"|"confirm"`、`requiresHuman: boolean`。
- Consumes: M4 trustPolicies 表、M1 dispatch/actor、CaseLoop 先例模式。

- [ ] **Step 1: Write the failing test**

`test/trust-enforcement.test.ts`：token 调 experiment.conclude（默认 confirm）→ 403 trust_requires_human；cookie 调同动作 → 正常执行；trust.set 该动作 auto 后 token → 正常执行；token 调 assignment.assign（默认 auto）→ 不受影响；租户覆盖 auto 后重置回 confirm 恢复 403；catalog 输出含 trustDefault 与 requiresHuman（confirm 动作 true、auto 动作 false）；**存量审计**：全量套件中凡 token 身份调 confirm 默认动作的测试改为 cookie 或先 trust.set auto（Review Focus #2）。

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/trust-enforcement.test.ts` → FAIL

- [ ] **Step 3: Implement** — domain/trust.ts（照 CaseLoop 模式）+ dispatch 插入检查 + catalog 扩展。

- [ ] **Step 4: Run test to verify it passes** — 新测试 PASS + 全量套件绿

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: enforce trust policy for token actors in dispatch"`

### Task 2: Web：信任策略设置页

**Files:**
- Create: `packages/web/src/pages/TrustPage.vue`
- Modify: `packages/web/src/router.ts`（`/trust`）、`AppLayout.vue`、`zh-CN.ts`

**Interfaces:**
- Produces: `/trust` 页：生效映射列表（动作名、默认模式、当前模式、来源=默认/租户覆盖），tenant_admin 可逐动作切换 auto/confirm（调 trust.set）；非 admin 只读（参照 links 页权限模式：viewer 不入 nav，link.list 同款 403 处理）；confirm 动作附「token 调用将被拒绝」说明文案（M6 enforcement 已生效）。
- Consumes: Task 1、M4 trust.get/trust.set、M5 LinksPage 模式。

- [ ] **Step 1: Implement** — 按 LinksPage 模式；全部 t()；viewer 只读。

- [ ] **Step 2: Verify** — `pnpm --filter web build` PASS + `pnpm -r test` PASS

- [ ] **Step 3: Commit** — `git add -A && git commit -m "feat: trust policy settings page"`

### Task 3: 托管 MCP HTTP 传输（Worker /api/mcp）

**Files:**
- Create: `packages/worker/src/mcp/http.ts`
- Modify: `packages/worker/src/index.ts`（route 挂载）、`packages/worker/src/routes/catalog.ts`（暴露 catalog 生成函数复用，若尚未导出）
- Test: `packages/worker/test/mcp-http.test.ts`

**Interfaces:**
- Produces: `POST /api/mcp` 处理 JSON-RPC 2.0 子集（initialize / notifications/initialized / tools/list / tools/call）；工具清单与 stdio 同源（Review Focus #3）；`tools/call` 错误映射语义同 stdio（`error: <code> (HTTP <status>)`、`error: timeout`、isError flag）；token 调 confirm 动作经 dispatch 自然得到 trust_requires_human（Task 1 叠加生效）。
- Consumes: Task 1、M2 catalog 端点、M1 requireAuth。

- [ ] **Step 1: Write the failing test**

`test/mcp-http.test.ts`：initialize → server name/version + instructions；tools/list → 与 catalog 一致（sessionOnly 过滤）；tools/call 正常动作 → 结果文本；tools/call 错误 → isError + `error: <code>`；无 Authorization → 401；未知方法 → -32601；token 调 confirm 动作 → trust_requires_human（Task 1 语义穿透）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — mcp/http.ts + route 挂载。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: hosted mcp http transport on worker"`

### Task 4: MCP 全覆盖验证 + stdio 打磨

**Files:**
- Modify: `packages/mcp/src/server.ts`（description 追加 trust 说明）、`packages/mcp/README.md`
- Test: `packages/worker/test/catalog-coverage.test.ts`、`packages/mcp/test/server.test.ts`（扩展）

**Interfaces:**
- Produces: catalog 覆盖断言（**每个非 sessionOnly 注册动作都在 catalog 中、inputSchema 为含 required 的合法 JSON Schema**——生成性证明的 M6 版）；stdio 工具 description 对 confirm 动作追加钉死文案；mcp README 增托管 HTTP 端点一节（URL、Bearer、JSON-RPC 子集示例）+ trust_requires_human 排障 + 当前完整工具清单更新（M5 增补）。
- Consumes: Task 1/3、M2 MCP 骨架。

- [ ] **Step 1: Write the failing test**

`test/catalog-coverage.test.ts`：registry 全动作 − sessionOnly = catalog 集合（两边差集为空）；每动作 inputSchema 合法。`packages/mcp/test/server.test.ts` 扩展：confirm 动作 description 含 trust 文案；Task 3 端点与 stdio buildServer 的工具名集合一致（同源断言）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — description 扩展 + README。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: mcp coverage assertions and trust-aware tool descriptions"`

### Task 5: SDK track 助手 + 轮询助手

**Files:**
- Modify: `packages/sdk/src/client.ts`（TrafficLabClient 扩展）、`packages/sdk/src/index.ts`（导出）
- Test: `packages/sdk/test/track.test.ts`

**Interfaces:**
- Produces: `TrafficLabClient.track(events: TrackEvent[]): Promise<TrackResult>`（Global Constraints 钉死形状）；`TrackResult = { accepted: number; invalid: number; invalid_samples: unknown[] }`（透传 event.ingest 行级容错输出）；`TrafficLabClient.startPolling(intervalMs: number): () => void`（返回停止函数；定时调 refreshConfig，失败保留旧配置——refreshConfig 既有语义）；类型 `TrackEvent`。
- Consumes: M2 SDK、M3 `POST /api/events`（`{events: [...]}` 或单事件——以实际仓库形状为准，派发时验证）。

- [ ] **Step 1: Write the failing test**

`test/track.test.ts`：refresh 后 track 命中实验的 unit → 负载含正确 variant_id/config_version（snake_case）；未命中 unit → 两字段缺省；无 unitId → 无归属字段；config_not_loaded → throw；HTTP 500 → track_failed 含 status；网络错误 → network_error；startPolling 停止函数生效（fake timers）。

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter sdk test` → FAIL

- [ ] **Step 3: Implement** — client.ts 扩展 + 导出。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: sdk track helper with auto assignment attribution and polling"`

### Task 6: npm 发布就绪（sdk + mcp）

**Files:**
- Modify: `packages/sdk/package.json`、`packages/mcp/package.json`、两包 README

**Interfaces:**
- Produces: 两包去 `private: true`；补 `description`、`license: "AGPL-3.0"`、`repository`、`files: ["dist"]`、`publishConfig: { "access": "public" }`；README 相应段落改为发布就绪表述（实际 `npm publish` 留给用户）。
- Consumes: Task 5。

- [ ] **Step 1: Verify** — `npm pack --dry-run`（两包）产物只含 dist + README + LICENSE 必要文件；`pnpm -r test` 绿、`pnpm -r build` 绿。

- [ ] **Step 2: Commit** — `git add -A && git commit -m "chore: prepare sdk and mcp packages for npm publish"`

### Task 7: Transition 动作竞态修复（M2 backlog）

**Files:**
- Modify: `packages/worker/src/actions/experiment.ts`（start/pause/resume/conclude/archive）
- Test: `packages/worker/test/transition-guard.test.ts`

**Interfaces:**
- Produces: 五个 transition 动作的 UPDATE 谓词含源 status（start: draft|paused→running 按状态机、pause: running→paused、resume: paused→running、conclude: running|paused→concluded、archive: concluded→archived——以实际状态机为准）；changes=0 → 查询当前状态区分 `409 invalid_status`（已被并发转移）与 `404`；concurrent 并发转移只有一个成功（Review 一致性：与 M4 update/delete 先例同形）。
- Consumes: M2 状态机、M4 allocation-guard 先例模式（withPreBatch 注入竞态）。

- [ ] **Step 1: Write the failing test**

`test/transition-guard.test.ts`：withPreBatch 在两个并发 start（同一 draft）间注入 → 一个成功、另一个 409 invalid_status、最终状态恰好 running 一次；pause vs resume 竞态同形；conclude vs archive 竞态同形；并存审计（config_version 不重复递增）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — 谓词化 UPDATE + changes=0 分支。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "fix: atomic status predicates for experiment transition actions"`

### Task 8: Backlog 打磨（queue 守卫 + link.qjFail + configure 原子化）

**Files:**
- Modify: `packages/worker/src/routes/webhooks.ts`（或 event ingest 入队点——以实际代码为准）、`packages/worker/src/actions/experiment-link.ts`（追加 link.qjFail + configure 改 db.batch）、`packages/worker/src/actions/index.ts`（注册）
- Test: `packages/worker/test/polish-batch.test.ts`

**Interfaces:**
- Produces: event ingest 入队前逐消息尺寸估（JSON 序列化 UTF-8 字节），>128KiB → 计入 invalid + invalid_samples（不投递）；`link.qjFail`（Global Constraints 钉死形状，幂等——已无活行 → `{failed: 0}`）；experiment.qj.configure 的写路径 db.batch 原子化（行为不变）。
- Consumes: M3 管线、M5 link 编排。

- [ ] **Step 1: Write the failing test**

`test/polish-batch.test.ts`：超限消息计入 invalid 且未入队；link.qjFail 把 creating/rating 行置 failed（error=operator_force_fail）、done 行不受影响、幂等返回 failed=0、权限矩阵；configure 并发安全性（batch 原子写，行为回归）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — 三项改动。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: queue size guard, qj force-fail escape hatch, atomic configure"`

### Task 9: README 更新 + 收尾

**Files:**
- Modify: `README.md`（特性矩阵 M6 行（信任强制执行、托管 MCP、SDK track、发布就绪）；信任策略节重写（v1 元数据→全量 enforcement 语义、trust_requires_human、设置页）；MCP 节增托管端点；SDK 节增 track/polling 示例与发布就绪表述；限制节移除已交付项（HTTP/托管 MCP、SDK 事件上报、信任 enforcement）、保留项更新（force-fail 已交付则从 backlog 注记移除））

- [ ] **Step 1: Verify locally** — `pnpm -r test` 全绿；`pnpm --filter web build` PASS；`pnpm --filter worker exec wrangler deploy --dry-run` 无错误。

- [ ] **Step 2: Write README sections** — 按上表。

- [ ] **Step 3: Commit** — `git add -A && git commit -m "docs: readme m6 sections for trust enforcement, hosted mcp, sdk polish"`

## Self-Review 记录

- Spec 覆盖：M6 三块逐项 → Task 1/2（信任 enforcement + 设置页）、3/4（托管 MCP + 覆盖验证）、5/6（SDK 打磨 + 发布就绪）、7/8（打磨 backlog）全覆盖；设计文档「concluded 默认必须人类执行（信任策略可放宽）」「SDK 自动填充」「外部 Agent 全部能力经 MCP 暴露」均落到具体任务。
- 类型一致性：`resolveTrust` 签名对齐 CaseLoop 先例（TrustAction = { name, trustDefault }）；TrackEvent/TrackResult 与 event.ingest 行级容错输出对齐；link.qjFail 形状与 M5 动作模式一致；catalog 新字段 trustDefault/requiresHuman 全文一致。
- Review Focus 五条均映射到对应任务的测试步骤。
- 裁决记录（计划内）：信任语义按 CaseLoop 先例（token+confirm→403 trust_requires_human），而非「确认参数」方案——三姐妹架构一致优先；托管 MCP 选 POST-only JSON-RPC 子集（无 SSE），Workers 环境兼容优先于流式完备；npm 只到发布就绪，publish 动作留给用户（外部副作用）；SDK track 未命中 unit 时归属字段缺省（consumer 现算兜底语义不变）。
- 已知留白（builder 决策）：托管 MCP 是否后续补 SSE 流（v1 POST-only 已够用）；TrustPage 是否并入 /links 的设置页聚合（v1 独立路由，与现有导航一致）；queue 尺寸超限是否告警 metric（v1 仅 invalid 计数）。
