# M2 分桶核心 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付 TrafficLab 的产品心脏：两级分桶规范（文档 + 跨语言测试向量 + worker 权威实现）、assignment API（无状态纯函数批量分桶）、TS SDK（规范独立实现、本地分桶零运行时依赖）、实验/分组/分层全量 CRUD 与状态机、分流 Playground、MCP 生成管线骨架（catalog → 动态工具）。

**Architecture:** 分桶是纯函数（`SHA-256(unitId + ":" + layerId + ":" + layerSalt) → 前 8 hex → uint32 mod 10000`），worker、SDK、第三方自建分流器三处独立实现用同一份测试向量钉死一致性。同层实验持互不重叠桶区间（互斥结构性保证），变体为实验区间内部子区间。所有管理操作经 M1 命令层 dispatch；assignment.assign 为高频读动作（audit mode summary）。MCP server 启动时拉取动作 catalog（zod → JSON Schema 已在 worker 侧转换）动态注册工具。

**Tech Stack:** 同 M1（Cloudflare Workers + Hono 4 + D1 Drizzle + KV；Vitest 4 + @cloudflare/vitest-pool-workers；Vue 3.5 + Vite 7 + Pinia + vue-i18n zh-CN；zod v4 `z.toJSONSchema`；@modelcontextprotocol/sdk for packages/mcp）。

**Spec:** `docs/2026-12-05-traffic-lab-design.md`（M2 范围：分桶规范 + assignment API + SDK + 实验/分组/分层 CRUD + layer + Playground + MCP 生成管线骨架）

## Global Constraints

- M1 全部约束沿用：错误信封 `{ error: "<snake_code>" }`（+issues）、所有写操作经命令层 dispatch、审计脱敏、多租户 tenant_id 隔离（跨租户 id → 404）、i18n zh-CN 无硬编码中文、Conventional Commits、迁移由 drizzle-kit generate 生成且只含本批表、测试约定（`applyD1Migrations(env.DB, env.TEST_MIGRATIONS)` + SELF.fetch）。
- **哈希规范（钉死）**：输入拼接 `${unitId}:${layerId}:${salt}`（UTF-8 无转义）；SHA-256 → hex 取前 8 字符 → parseInt(hex, 16)（uint32）→ `mod 10000`。salt 为 layer 级属性（16 hex 随机，建层生成；互斥要求同层共享桶空间——设计修订已记入 spec）。
- **区间语义（钉死）**：layer 桶空间 [0,10000)；实验区间 [rangeStart, rangeEnd) 互不重叠；变体子区间 [subStart, subEnd) 在实验区间内部、按 share 比例连续铺排、和恰好等于实验区间；实验内未覆盖桶按 `unallocated: control`（默认，归入对照组）| `none`（不在实验中）处置；resolution 只认 `status = "running"` 的实验。
- **分桶无状态**：resolution 纯函数不落库；assignment.assign 为读动作，`audit.mode: "summary"`（detail=null，高频入口）；响应含 `bucket`（Playground 调试）与 `config_version`。
- **is_control 恰好一个**：每实验恰一个对照组（部分唯一索引兜底）；变体 share 和 = 1；key 实验内唯一；payload 须为合法 JSON。
- **config_version**：变体增删改、share/区间变更、状态迁移均 +1 并写 config_versions 行（changeSummary + snapshot + 精确时间戳）。
- **测试向量**：`/bucketing-vectors/v1.json`（100 组 `{ unitId, layerId, salt, bucket }`）由 worker 测试在生成模式产出（`GEN_VECTORS=1`）、校验模式断言；SDK 独立实现跑同一文件。跨实现一致性是反目标「分流口径漂移」的结构性防线。
- **MCP**：包名 `@trafficlab/mcp`；env `TRAFFICLAB_BASE_URL` / `TRAFFICLAB_API_TOKEN`（pattern `^tl_[0-9a-f]{64}$`）/ `TRAFFICLAB_TIMEOUT_MS`（默认 10000）；工具从 catalog 动态生成，过滤 `sessionOnly: true` 动作；工具名 = 动作名 `.` → `_`。
- **SDK**：包名 `@trafficlab/sdk`；独立实现哈希规范（**禁止** import worker 代码——三处实现独立性是设计意图）；Node ≥ 20 原生 fetch；无依赖（零 dependency，锁可移植性）。
- 角色权限：layer/experiment 写动作 `role: [tenant_admin, experimenter]`；assignment.assign / assignment.config 任意已认证角色；catalog 端点任意已认证角色。
- `opencode.json` 不变；模型策略不变（SPEC/PLAN/终审 Kimi，实现/评审 DeepSeek）。

## Review Focus

1. **跨实现漂移**：worker 与 SDK 对同一 unit_id 必须分出同一桶——两处独立实现任何一处哈希拼接/截断/mod 不一致，用户分流口径即碎裂（→ Task 1 向量断言 + Task 9 SDK 向量测试）。
2. **同层互斥失效**：同一 unit 落入同层两个 running 实验即互斥承诺破产；区间重叠的创建/放量路径必须 409（→ Task 3 allocator 测试 + Task 4/5 动作校验测试）。
3. **变体子区间缺口/重叠**：子区间之和≠实验区间（缺口致 unallocated 误命中、重叠致双重命中）——创建与调比路径都必须校验连续铺满（→ Task 3 + Task 5 测试）。
4. **高频入口副作用**：assignment.assign 若写库/落 audit detail，百万级调用会写爆 D1/审计表（→ Task 7 测试：响应纯读、audit detail=null）。
5. **MCP 手写而非生成**：catalog 新增动作后 MCP 应自动出现对应工具；手写工具清单违背方案 C 承诺（→ Task 8 generator 测试）。

---

### Task 1: 分桶规范文档 + worker 哈希模块 + 测试向量

**Files:**
- Create: `docs/bucketing-spec.md`（算法 prose + 区间语义 + 3 个内联示例 + 实现 checklist，面向第三方实现者）
- Create: `packages/worker/src/bucketing/hash.ts`
- Create: `bucketing-vectors/v1.json`（生成模式产出）
- Test: `packages/worker/test/bucketing-hash.test.ts`

**Interfaces:**
- Produces: `export async function bucketFor(unitId: string, layerId: string, salt: string): Promise<number>`（[0,10000)）；向量文件 v1.json 形状 `Array<{ unitId: string; layerId: string; salt: string; bucket: number }>`（恰好 100 行，覆盖 ASCII/中文/emoji/空串 edge/冒号冲突 unitId）。
- Consumes: 无。

- [ ] **Step 1: Write the failing test**

`test/bucketing-hash.test.ts`：校验模式读 `../../bucketing-vectors/v1.json`，逐行断言 `bucketFor(u,l,s) === bucket`；另加分布粗测（10000 个 unitId 各桶计数极差 < 15%）、空串 unitId 不抛、相同输入幂等。

```ts
it("matches published vectors", async () => {
  const vectors = JSON.parse(readFileSync(vectorsPath, "utf8"));
  expect(vectors).toHaveLength(100);
  for (const v of vectors) expect(await bucketFor(v.unitId, v.layerId, v.salt)).toBe(v.bucket);
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/bucketing-hash.test.ts` → FAIL（hash.ts 与向量文件不存在）

- [ ] **Step 3: Implement**

`src/bucketing/hash.ts`：`crypto.subtle.digest("SHA-256", encode(`${unitId}:${layerId}:${salt}`))` → hex 前 8 字符 → parseInt → mod 10000（纯 Web API，Workers/Node 通用）。生成模式：测试文件内 `if (process.env.GEN_VECTORS)` 用固定种子伪随机生成 100 组输入（含上述 edge 类），调 bucketFor 写 v1.json（写前目录 mkdir）。docs/bucketing-spec.md：算法步骤、拼接规则（含冒号歧义说明：unitId 自身含 `:` 不转义、直接参与拼接，实现者 checklist 之一）、区间语义、3 个手算示例、向量文件位置。

- [ ] **Step 4: Run test to verify it passes** — 先 `GEN_VECTORS=1 pnpm --filter worker test test/bucketing-hash.test.ts`（产出 v1.json），再普通模式 PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: bucketing spec, worker hash impl, published test vectors"`

### Task 2: D1 schema：layers / experiments / variants / config_versions

**Files:**
- Create: `packages/worker/src/db/schema.ts`（Modify：追加四表）、`packages/worker/drizzle/0001_*.sql`（生成）
- Test: `packages/worker/test/bucketing-schema.test.ts`

**Interfaces:**
- Produces: `layers`（id, tenantId, name, description nullable, salt 16hex, createdAt；unique(tenantId, name)）、`experiments`（id, tenantId, layerId FK, name, status enum(draft,running,paused,concluded,archived) default draft, rangeStart int, rangeEnd int, unallocated enum(control,none) default control, decision json nullable, createdBy, createdAt）、`variants`（id, experimentId FK, key, name, payload json text, subStart int, subEnd int, isControl bool default false）、`configVersions`（id, experimentId FK, version int, changeSummary text, snapshot json text, createdAt；unique(experimentId, version)）；类型 `ExperimentStatus`、`UnallocatedMode`。
- Consumes: Task 2 of M1（createDb/schema 模式）。

- [ ] **Step 1: Write the failing test**

`test/bucketing-schema.test.ts`：(1) unique(tenantId,name) 撞层名 → throw；(2) variants 部分唯一索引：同实验插两条 isControl=true → throw（索引 `variants_one_control_idx ON variants(experiment_id) WHERE is_control = true`）；(3) configVersions unique(experiment_id, version) 撞 → throw；(4) 区间字段 int 读写 roundtrip。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — schema 追加 + `drizzle-kit generate`，检查 SQL 只含四表两索引；configVersions.snapshot 存当时 experiment+variants 全量 JSON。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: d1 schema for layers, experiments, variants, config versions"`

### Task 3: 两级解析器 + 区间分配器

**Files:**
- Create: `packages/worker/src/bucketing/resolve.ts`、`packages/worker/src/bucketing/allocate.ts`
- Test: `packages/worker/test/bucketing-resolve.test.ts`

**Interfaces:**
- Produces（Task 5/6/7 依赖的纯函数核心）：

```ts
// allocate.ts
export function findFreeRange(occupied: Array<[number, number]>, size: number): [number, number] | null; // 最低位连续空闲区间
export function subRanges(total: [number, number], shares: number[]): Array<[number, number]>; // 比例连续铺满，尾差归末段
// resolve.ts
export interface ResolvedAssignment {
  bucket: number;
  experiment: { id: string; name: string; configVersion: number } | null;
  variant: { key: string; payload: unknown; isControl: boolean } | null;
}
export function resolveBucket(
  bucket: number,
  experiments: Array<{ id: string; name: string; status: string; rangeStart: number; rangeEnd: number; unallocated: "control" | "none"; configVersion: number }>,
  variantsByExperiment: Map<string, Array<{ key: string; subStart: number; subEnd: number; payload: unknown; isControl: boolean }>>,
): ResolvedAssignment;
```

- Consumes: Task 1 `bucketFor`；Task 2 schema 类型。

- [ ] **Step 1: Write the failing test**

`test/bucketing-resolve.test.ts`：(1) findFreeRange 最低位、跨缺口、满 → null；(2) subRanges 三段 0.5/0.3/0.2 恰好铺满 [0,1000) 且无重叠；(3) resolve：running 实验命中区间返回变体；draft/paused 实验不参与；无实验区间 → experiment=null；实验内未覆盖桶 → control 归对照 / none 归 null；同 bucket 永不命中两个实验（构造重叠输入应被 allocator 杜绝，此处断言 resolution 只取第一个命中并注释结构性保证）；(4) 变体命中边界（subStart 含、subEnd 不含）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — 纯函数实现；subRanges 用 floor 分配 + 尾段吸收余数保证和恰好等于区间长度。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: two-level bucket resolver and range allocator"`

### Task 4: Layer 动作

**Files:**
- Create: `packages/worker/src/actions/layer.ts`
- Modify: `packages/worker/src/actions/index.ts`（注册）
- Test: `packages/worker/test/layers.test.ts`

**Interfaces:**
- Produces（permission 写 `[tenant_admin, experimenter]`、读任意已认证；entity `"layer"`）：
  - `layer.create`：input `{ name: string(1..64), description?: string(0..256) }` → `{ id, name, salt, description, createdAt }`；salt = `generateToken().slice(0, 16)`；重名 → `409 layer_name_taken`。
  - `layer.list`：input `{}` → 数组 `{ id, name, salt, description, createdAt, experiments: [{ id, name, status, rangeStart, rangeEnd }] }`（前端流量分布条直接可用）。
  - `layer.get`：input `{ id }` → 同 list 单对象；不存在/跨租户 → `404 not_found`。
  - `layer.delete`：input `{ id }` → `{ ok: true }`；层内存在任何状态实验 → `409 layer_in_use`（**零实验才可删**，评审裁决修订：杜绝隐藏级联，archived 实验保留历史，仅经显式 experiment.delete 删除）。删除用原子守卫单语句 `DELETE … WHERE id=? AND tenant_id=? AND NOT EXISTS (SELECT 1 FROM experiments WHERE layer_id=?)`，`meta.changes === 0` → 409 或 404 按查询结果区分。
- Consumes: Task 2 schema、Task 3 crypto（generateToken）、M1 命令层。

- [ ] **Step 1: Write the failing test**

`test/layers.test.ts`：create 返回 16hex salt；重名 409；list 含实验区间；delete 有 running 实验 409、空层 200；跨租户 id 404。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — defineAction 四个动作并注册。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: layer crud actions"`

### Task 5: Experiment CRUD 动作（含变体管理 + config_version）

**Files:**
- Create: `packages/worker/src/actions/experiment.ts`
- Modify: `packages/worker/src/actions/index.ts`（注册）
- Test: `packages/worker/test/experiments.test.ts`

**Interfaces:**
- Produces（permission `[tenant_admin, experimenter]`，entity `"experiment"`）：
  - `experiment.create`：input `{ layer_id, name(1..128), traffic_share: number(0..1), unallocated?: "control"|"none", variants: [{ key(1..32), name(1..64), share(0..1), payload: unknown, is_control: boolean }] (2..10) }` → `{ id, rangeStart, rangeEnd, configVersion: 1 }`。校验：variants 恰一个 is_control（否则 `400 invalid_params`）、share 和 = 1±1e-9、key 唯一；traffic_share 转区间大小 `round(share*10000)`（为 0 → `400 invalid_params`）；`findFreeRange` 无空间 → `409 layer_full`。创建即分配区间（draft 持区间，删除释放）。写 config_versions version=1 snapshot。
  - `experiment.list`：input `{ layer_id? }` → 数组（含 variants 与 config_version 当前值 = max(config_versions.version)）。
  - `experiment.get`：input `{ id }` → 单对象 + variants + 版本历史列表（version, changeSummary, createdAt）。
  - `experiment.update`：input `{ id, name?, traffic_share?, unallocated?, variants? }` → 新版本。区间变更：share 变化 → 重新 findFreeRange 分配全新区间（v1 churn 语义，changeSummary 记录）；variants 变化 → subRanges 重算。每次 config_version+1 + config_versions 行。status 非 draft/paused → `409 experiment_locked`（running 禁止结构性变更；M3 起 running 放量走专门动作——本里程碑保守）。
  - `experiment.delete`：input `{ id }` → `{ ok: true }`；仅 draft 或 archived（否则 409；评审裁决扩展——archived 显式删除级联其 variants/config_versions，保留逐记录破坏性动作语义）；级联删 variants/config_versions，区间随记录消失释放。
  - 版本快照：`snapshot = { experiment: {...}, variants: [...] }` JSON。
- Consumes: Task 3 allocate/resolve、Task 4 layer 实体、M1 命令层。

- [ ] **Step 1: Write the failing test**

`test/experiments.test.ts`：create 分配区间且 configVersion=1；两 control → 400；share 和≠1 → 400；层满 → 409；update 改 share 重分配且版本+1、旧版本快照仍在；running 实验 update → 409；delete draft 释放区间（后续 create 可获同段）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — defineAction 五个动作并注册；事务一致性用 db.batch（实验+变体+版本行）。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: experiment crud with variants and config versions"`

### Task 6: Experiment 状态机动作

**Files:**
- Modify: `packages/worker/src/actions/experiment.ts`（追加状态动作）
- Test: `packages/worker/test/experiment-status.test.ts`

**Interfaces:**
- Produces（permission `[tenant_admin, experimenter]`，entity `"experiment"`，每次迁移 config_version+1 + config_versions 行）：
  - `experiment.start`：input `{ id }` → running。守卫：draft（否则 `409 invalid_status`）、≥2 variants、恰一个 control、share 和=1、区间已分配。
  - `experiment.pause`：`{ id }` running → paused；resolution 立即排除该实验（Task 7 测试联动）。
  - `experiment.resume`：`{ id }` paused → running。
  - `experiment.conclude`：input `{ id, decision: { type: "rollout"|"rollback"|"extend", variant_key?: string, reason: string(1..500) } }`（running|paused → concluded）；rollout 必须给存在于本实验的 variant_key（否则 `400 invalid_params`）；trustDefault `"confirm"`。
  - `experiment.archive`：`{ id }` concluded → archived；archived 实验区间释放（从 layer 区间占用中移除，保留记录）。
- Consumes: Task 5 全部。

- [ ] **Step 1: Write the failing test**

`test/experiment-status.test.ts`：start 缺 control → 409；start 后 resolution 命中（先用 Task 7 待用的 resolve 直接构造数据断言 status 过滤）；pause → resolution 排除；resume 恢复；conclude 无 reason → 400、rollout 无 variant_key → 400、成功写 decision json；archive 释放区间；非法迁移（draft→concluded）→ 409。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — 状态迁移表驱动（{from: [allowed]} map），统一守卫函数。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: experiment status machine actions"`

### Task 7: assignment.config + assignment.assign 动作

**Files:**
- Create: `packages/worker/src/actions/assignment.ts`
- Modify: `packages/worker/src/actions/index.ts`（注册）
- Test: `packages/worker/test/assignment.test.ts`

**Interfaces:**
- Produces：
  - `assignment.config`：input `{ layer_id }`（任意已认证角色）→ `{ salt, experiments: [{ id, name, status, rangeStart, rangeEnd, unallocated, configVersion, variants: [{ key, subStart, subEnd, payload, isControl }] }] }`（仅 status=running 实验，SDK 拉一次即本地分桶）。
  - `assignment.assign`：input `{ layer_id, unit_ids: string[] (1..500) }`（任意已认证角色，`audit.mode: "summary"`）→ `{ assignments: [{ unit_id, bucket, experiment_id, experiment_name, config_version, variant_key, payload, is_control } | null] }`（experiment 未命中 → experiment_id 等为 null；变体未命中且 unallocated=none → variant 字段 null）。
  - 纯读：零写库；响应 bucket 来自 `bucketFor`（Task 1），resolution 来自 Task 3。
- Consumes: Task 1/3/5/6 全部。

- [ ] **Step 1: Write the failing test**

`test/assignment.test.ts`：(1) 建层建实验 start 后 assign 命中正确变体（按 bucketFor 手算断言）；(2) 同 unit 永不命中同层两个实验（两 running 实验区间断言单一命中）；(3) 不同 layer 同 unit 独立身份（正交）；(4) paused 实验不参与；(5) 审计行 detail=null（summary 模式）；(6) 500 上限 → 400；(7) unallocated=control 的实验内未覆盖桶归对照组、none 归 null；(8) 响应含 bucket 与 config_version。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — defineAction 两个动作并注册；批量逐 unit 调 bucketFor + resolveBucket（500 并发 Promise.all）。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: assignment config and assign actions"`

### Task 8: 动作 catalog 端点 + MCP 生成管线骨架

**Files:**
- Create: `packages/worker/src/routes/catalog.ts`（`GET /api/actions-catalog`，requireAuth 任意角色）→ `Array<{ name, description, inputSchema: JsonSchema, sessionOnly: boolean }>`
- Modify: `packages/worker/src/index.ts`（挂载）
- Create: `packages/mcp/src/{config.ts,client.ts,catalog.ts,server.ts,index.ts}`、`packages/mcp/package.json`（@trafficlab/mcp，deps `@modelcontextprotocol/sdk`）、`packages/mcp/README.md`
- Test: `packages/worker/test/catalog.test.ts`、`packages/mcp/test/server.test.ts`

**Interfaces:**
- Produces:
  - worker `GET /api/actions-catalog`：用 `listActions()` + `z.toJSONSchema(action.input)` 组装；sessionOnly 由 permission 提取。
  - mcp `loadConfig(env)`（同 QueryJudge 模式：校验 baseUrl 合法 URL、token `^tl_[0-9a-f]{64}$`、timeout 默认 10000，错误消息附配置示例）；`fetchCatalog(config)`；`buildServer(catalog, config)`：每个非 sessionOnly 动作注册 tool `name.replace(".", "_")`，description 含角色要求，inputSchema 用 catalog 原样；调用 → `POST {baseUrl}/api/actions/{name}` Bearer → 错误信封映射为 MCP error。
- Consumes: M1 命令层 `listActions()`；QueryJudge mcp 包结构参考（`../RelevanceEvaluation/packages/mcp`）。

- [ ] **Step 1: Write the failing test**

`test/catalog.test.ts`：catalog 返回全部注册动作、token.* 标 sessionOnly=true、inputSchema 是合法 JSON Schema（含 required）。`packages/mcp/test/server.test.ts`：mock fetch 假 catalog（2 动作其一 sessionOnly）→ buildServer 只生成 1 个工具、工具名点转下划线；调用该工具 → 断言 POST 路径/Bearer/envelope 错误映射；**生成性证明**：catalog 追加第三个动作 → 工具自动出现（非手写清单）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — catalog 端点 + mcp 包（vitest node 环境）；README 三步接入（建 token → 配置 env → Claude Code/Cursor/Codex 示例，照 QueryJudge 结构）。

- [ ] **Step 4: Run test to verify it passes** — `pnpm --filter worker test test/catalog.test.ts` PASS；`pnpm --filter mcp test` PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: actions catalog endpoint and generated mcp server skeleton"`

### Task 9: SDK 包（规范独立实现）

**Files:**
- Create: `packages/sdk/src/{hash.ts,client.ts,index.ts}`、`packages/sdk/package.json`（@trafficlab/sdk，零依赖）、`packages/sdk/README.md`
- Test: `packages/sdk/test/hash-vectors.test.ts`、`packages/sdk/test/client.test.ts`

**Interfaces:**
- Produces:
  - `export async function bucketFor(unitId: string, layerId: string, salt: string): Promise<number>`（**独立实现**，读 `docs/bucketing-spec.md` 而不 import worker 代码）。
  - `export function initTrafficLab(opts: { baseUrl: string; token: string; layerId: string; timeoutMs?: number }): TrafficLabClient`。
  - `TrafficLabClient.refreshConfig(): Promise<void>`（POST `{baseUrl}/api/actions/assignment.config` `{layer_id}`，Bearer）；`getAssignment(unitId: string): SdkAssignment | null`（本地 hash + 本地 resolve，语义同 Task 3 resolveBucket）；`getAssignments(unitIds: string[]): (SdkAssignment | null)[]`；`SdkAssignment = { bucket, experimentId, experimentName, configVersion, variantKey, payload, isControl }`。未 refreshConfig 调用 → throw `config_not_loaded`。
- Consumes: Task 1 向量文件（test 读取 `../../bucketing-vectors/v1.json`）、Task 7 assignment.config 响应形状、Task 3 resolve 语义（独立重写）。

- [ ] **Step 1: Write the failing test**

`test/hash-vectors.test.ts`：跑同一 v1.json 100 行全中（跨实现一致性防线）。`test/client.test.ts`：mock fetch 返回假 config → getAssignment 本地解析与手算一致；未 refresh → throw；config 中 running 实验区间命中/未命中/对照归组/none 归零四类各一例。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — hash.ts（Web Crypto + Node 20 兼容：`globalThis.crypto.subtle`）；client.ts（零依赖，原生 fetch + AbortController timeout）；README：定位（本地分桶零运行时依赖）、quickstart、与 API/自建分流器的一致性承诺（同一份向量）、refreshConfig 轮询建议。

- [ ] **Step 4: Run test to verify it passes** — `pnpm --filter sdk test` PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: trafficlab sdk with independent bucketing impl and local assignment"`

### Task 10: Web：分层管理页 + Playground

**Files:**
- Create: `packages/web/src/pages/LayersPage.vue`、`packages/web/src/pages/PlaygroundPage.vue`
- Modify: `packages/web/src/router.ts`（注册路由）、`AppLayout.vue`（导航项）、`zh-CN.ts`
- Test: 无组件测试（M1 约定）；`packages/web/src/api/actions.client.test.ts` 可选

**Interfaces:**
- Produces: 路由 `/layers`、`/playground`；LayersPage：层列表（名称、描述、流量分布条 = **所有非 archived 实验区间占用**（running+draft 彩色段、paused/concluded 弱化段）+ 空闲段，评审裁决修订——worker 的 occupiedRanges 排除仅 archived，paused/concluded 仍占位）、建层对话框（name/description → 展示生成的 salt）、层内「新建实验」入口（跳实验创建对话框：名称/流量份额滑杆/变体编辑器（key/name/share/payload JSON textarea/is_control 单选）→ 调 experiment.create）；PlaygroundPage：选层 + textarea 粘贴 unit_id（每行一个，≤500）→ 表格展示 unit/bucket/实验/变体/是否对照/payload 预览（调 assignment.assign）。
- Consumes: Task 4/5/7 动作、M1 api client/ui/i18n。

- [ ] **Step 1: Write the failing test** — 无（web 按 M1 约定以 build + 人工路径验证；`pnpm --filter web build` 必须过）

- [ ] **Step 2: Implement** — 按 M1 页面模式（api client + ui 原语 + t() 全覆盖）；分布条用 div flex 宽度百分比。

- [ ] **Step 3: Verify** — `pnpm --filter web build` PASS + `pnpm -r test` PASS

- [ ] **Step 4: Commit** — `git add -A && git commit -m "feat: layers management page and assignment playground"`

### Task 11: Web：实验列表 + 详情管理页

**Files:**
- Create: `packages/web/src/pages/ExperimentsPage.vue`、`packages/web/src/pages/ExperimentDetailPage.vue`
- Modify: `packages/web/src/router.ts`、`zh-CN.ts`

**Interfaces:**
- Produces: 路由 `/experiments`（按层筛选 + 状态徽标列表）、`/experiments/:id`（变体卡：key/name/share/payload JSON 展示；区间与流量占比；状态按钮：启动/暂停/恢复/归档；conclude 对话框：decision 类型单选 + variant 下拉 + reason textarea；config_version 历史列表：version/changeSummary/时间）。编辑入口仅 draft/paused（running 锁定提示，对齐 Task 5 409 语义）。
- Consumes: Task 5/6 动作、Task 10 页面模式。

- [ ] **Step 1: Implement** — 按 M1 页面模式；状态按钮调对应动作并刷新；conclude 对话框校验 reason 必填、rollout 必选 variant。

- [ ] **Step 2: Verify** — `pnpm --filter web build` PASS + `pnpm -r test` PASS

- [ ] **Step 3: Commit** — `git add -A && git commit -m "feat: experiments list and detail management pages"`

### Task 12: README 更新 + 收尾

**Files:**
- Modify: `README.md`（特性矩阵加分桶规范/assignment API/SDK/Playground/MCP 行；接入指南加 SDK 与 MCP 三节、bucketing-spec.md 链接）

- [ ] **Step 1: Verify locally** — `pnpm -r test` 全绿；`pnpm --filter web build` PASS；`pnpm --filter worker exec wrangler deploy --dry-run` 无错误。

- [ ] **Step 2: Write README sections** — SDK quickstart（init + getVariant）、MCP 三步接入（同 QueryJudge 结构，env 变量 TRAFFICLAB_*）、分桶规范一节（三种用法承诺 + 向量链接）。

- [ ] **Step 3: Commit** — `git add -A && git commit -m "docs: readme m2 sections for sdk, mcp, bucketing spec"`

## Self-Review 记录

- Spec 覆盖：M2 范围逐项 → Task 1（规范+向量）、7（assignment API）、9（SDK）、5/6（实验/分组 CRUD+状态机）、4（layer）、10（Playground）、8（MCP 骨架）全覆盖；salt 移 layer 级的设计修订已写入 spec 与本计划 Global Constraints。
- 类型一致性：`bucketFor`、`ResolvedAssignment`、`findFreeRange`/`subRanges`、动作名（layer.*/experiment.*/assignment.*）、SdkAssignment 在 Task 1-10 间核对一致；assignment.assign 输出字段（snake_case）与 SDK 输出字段（camelCase）的映射在 Task 9 Interfaces 明示。
- Review Focus 五条均映射到对应任务的测试步骤。
- 比例：代码块限于跨任务接口契约与关键测试断言；实现步骤只给签名/路径/钉死值，无函数体 transcript。
- 已知留白（builder 决策）：UI 分布条/编辑器的视觉细节；MCP 错误消息的具体措辞；README 示例文案。
