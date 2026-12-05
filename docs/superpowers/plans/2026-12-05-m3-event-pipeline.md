# M3 事件管线 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付 TrafficLab 的事件管线：事件上报 API（批量校验 + Queue 生产）→ 消费者（event_id 去重 + 归属现算 + 三口径日粒度聚合）→ rollup 表（原始事件不落库）、聚合回传端点（batch_id 覆盖写幂等）、指标定义体系（rate/count/mean + 主指标恰好一个）、webhook 原始流转发（可选）、Cron 去重清理、指标库 UI。

**Architecture:** 事件经动作层 `event.ingest` 校验后整批入 `event-ingest` Queue；消费者先插 event_dedup 抢锁（INSERT-first-wins）再聚合 UPSERT rollup（experiment × variant × metric × day × source），业务失败 ack、系统性异常 retry()。rollup 双累加器（numerator/denominator REAL）覆盖三口径：rate=分子/分母计数、count=计数/曝光计数（v1 近似，文档明示）、mean=数值和/数值行数。报告计算在 M4，本里程碑只产数据。

**Tech Stack:** 同 M1/M2（Cloudflare Workers + Hono 4 + D1 Drizzle + KV + **Queues** + **Cron**；Vitest 4 + @cloudflare/vitest-pool-workers；zod v4；Vue 3 深色 UI 组件层）。

**Spec:** `docs/2026-12-05-traffic-lab-design.md`（M3 范围：事件上报 + Queue 聚合 + 指标定义；Report 计算属 M4）

## Global Constraints

- M1/M2 全部约束沿用：错误信封 `{ error: "<snake_code>" }`（+issues）、所有写操作经命令层 dispatch、审计脱敏、多租户 tenant_id 隔离（跨租户 id → 404）、i18n zh-CN 无硬编码中文、Conventional Commits、迁移 drizzle-kit generate 只含本批表、测试约定（`applyD1Migrations` + SELF.fetch）。
- **事件 schema（钉死）**：`{ unit_id: string, experiment_id: string, variant_id?: string, config_version?: number, event_id?: string, event_name: string, ts: number(ms epoch), props?: Record<string, unknown> }`。`variant_id` 语义 = variant **key**（字段名沿用，文档明示）；缺省或与本实验变体不匹配 → 消费端按 live 配置现算归属（config_version 漂移偏差文档明示）。
- **rollup 语义（钉死）**：行键 `(experiment_id, variant_key, metric_id, day, source)`；day = 事件 ts 的 UTC `YYYY-MM-DD`；双累加器 `numerator REAL, denominator REAL`：rate → 分子事件计数/分母事件计数（分母 = `denominator_event`，默认 `exposure`）；count → 事件计数/曝光计数（**v1 近似**：曝光事件计数近似「曝光 unit 数」，文档明示，distinct-unit 进 backlog）；mean → 数值和/数值行数（数值取 `value_path`，默认 `props.value`，非数值行忽略）。
- **去重（钉死）**：携带 `event_id` 的事件 INSERT-first-wins 抢锁（重复 → 跳过）；无 event_id → at-least-once 重投的极小概率双计（文档明示）。event_dedup 保留 7 天，Cron 每日清理（`crons = ["37 3 * * *"]`）。
- **聚合回传（钉死）**：`event.backfill` 带 `batch_id`；rollup 行 `source = "backfill:<batch_id>"`；同键 UPSERT **覆盖写**（重算重发不双计）；ingest 消费写 `source = "ingest"` **累加写**；报告层跨 source 求和（M4）。
- **高频入口**：`event.ingest` `audit.mode: "summary"`（detail=null）；`POST /api/events` 是 dispatch 同一动作的薄别名（语义等价，文档明示）。
- **指标约束**：unique(tenantId, name)；aggregation 三值；denominatorEvent null → `exposure`；valuePath null → `value`；主指标恰好一个/实验（部分唯一索引 + 动作层双防线）；`metric.attach` 无其他指标时自动 is_primary=true；detach 主指标 → `409 primary_detach_blocked`；`metric.delete` 被引用 → `409 metric_in_use`。
- **队列**：Queue 名 `event-ingest`；wrangler.toml 声明 producer（binding `EVENTS_QUEUE`）+ consumer（max_batch_size 10、max_retries 3）；**部署需 `wrangler queues create event-ingest`**（README 部署节登记）。消费语义：业务失败 ack（行级记录），系统性异常 `message.retry()`。
- **webhook**：`event.setWebhook { url | null }`（tenant_admin 专属）存 eventWebhooks 表；消费端如配置则转发原始事件（10s 超时），失败 console.error 且**聚合不受影响**。
- **webhook/backfill/consumer 均不锁 config_version**（M4 报告按版本对照解读，本里程碑只落数）。
- 角色权限：metric.* 写 `[tenant_admin, experimenter]`；event.ingest 任意已认证角色；event.backfill `[tenant_admin, experimenter]`；event.setWebhook `[tenant_admin]`。

## Review Focus

1. **双计**：queue 重投/重复请求致事件重复聚合——event_id 必须先插抢锁再聚合，重复投递只计一次（→ Task 5 consumer 去重测试）。
2. **归属漂移**：variant_id 缺省时消费端现算归属与上报方携带不一致——两种路径必须产出同 variant_key 或明确 fallback（→ Task 5 归属测试：缺省现算、不匹配 fallback、匹配直接用）。
3. **backfill 双计**：同 batch_id 重算重发必须覆盖写而非累加——重发后 rollup 值等于最后一次（→ Task 6 覆盖写测试）。
4. **三口径混淆**：rate/count/mean 的 numerator/denominator 语义错配则报表全错——三口径各一例手算断言（→ Task 5 聚合测试）。
5. **高频副作用**：event.ingest 必须 audit summary（detail=null）、不写业务表、alias 与 action 语义等价（→ Task 4 测试）。

---

### Task 1: D1 schema：metric_definitions / experiment_metrics / rollups / event_dedup / event_webhooks

**Files:**
- Modify: `packages/worker/src/db/schema.ts`（追加五表）
- Create: `packages/worker/drizzle/0002_*.sql`（生成）
- Test: `packages/worker/test/metrics-schema.test.ts`

**Interfaces:**
- Produces: `metricDefinitions`（id, tenantId, name, eventName, aggregation enum(rate,count,mean), denominatorEvent nullable, valuePath nullable, direction enum(higher_better,lower_better), isGuardrail bool default false, createdAt；unique(tenantId, name)）、`experimentMetrics`（id, experimentId FK, metricId FK, isPrimary bool default false, createdAt；unique(experimentId, metricId)；部分唯一索引 `exp_metrics_one_primary_idx ON experiment_metrics(experiment_id) WHERE is_primary = true`）、`rollups`（id, experimentId FK, variantKey, metricId FK, day text, source text, numerator real default 0, denominator real default 0；unique(experimentId, variantKey, metricId, day, source)）、`eventDedup`（eventId text PK, createdAt）、`eventWebhooks`（tenantId text PK, url, createdAt）；类型 `MetricAggregation`、`MetricDirection`。
- Consumes: M2 schema（experiments/variants）。

- [ ] **Step 1: Write the failing test**

`test/metrics-schema.test.ts`：(1) unique(tenantId, name) 撞指标名 → throw；(2) experimentMetrics 部分唯一索引：同实验两条 isPrimary=true → throw；(3) rollups unique(experiment,variant,metric,day,source) 撞 → throw；(4) rollup 默认值 0 与 real 累加 roundtrip；(5) eventDedup 同 eventId 二次 insert 冲突可捕获。

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/metrics-schema.test.ts` → FAIL

- [ ] **Step 3: Implement** — schema 追加 + `drizzle-kit generate`，检查 SQL 只含五表及索引。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: d1 schema for metric definitions, experiment links, rollups, dedup, webhooks"`

### Task 2: 指标定义动作

**Files:**
- Create: `packages/worker/src/actions/metric.ts`
- Modify: `packages/worker/src/actions/index.ts`（注册）
- Test: `packages/worker/test/metrics.test.ts`

**Interfaces:**
- Produces（写 `[tenant_admin, experimenter]`、读任意已认证；entity `"metric"`）：
  - `metric.create`：input `{ name(1..64), event_name(1..64), aggregation: "rate"|"count"|"mean", denominator_event?: string, value_path?: string, direction: "higher_better"|"lower_better", is_guardrail?: boolean }` → `{ id, ... }`；mean 时 value_path 缺省存 null（语义 = props.value）；rate/count 时 denominator_event 缺省存 null（语义 = exposure）。重名 → `409 metric_name_taken`。
  - `metric.list`：input `{}` → 数组（含 attached_count 便于 UI）。
  - `metric.get`：input `{ id }` → 单对象 + attached experiments 列表；不存在/跨租户 → 404。
  - `metric.update`：input `{ id, name?, direction?, is_guardrail? }` → `{ ok: true }`（事件映射字段不可改——event_name/aggregation/denominator/value_path 改动会污染存量 rollup 口径，v1 禁止，文档明示）。
  - `metric.delete`：input `{ id }` → `{ ok: true }`；被 experiment_metrics 引用 → `409 metric_in_use`。
- Consumes: Task 1 schema、M1 命令层。

- [ ] **Step 1: Write the failing test**

`test/metrics.test.ts`：create 三口径各一；重名 409；update 改 name/direction/is_guardrail 成功、改 event_name → 400；delete 被引用 409、未引用 200；跨租户 id 404。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — defineAction 五个动作并注册。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: metric definition crud actions"`

### Task 3: 实验指标挂载动作

**Files:**
- Modify: `packages/worker/src/actions/metric.ts`（追加挂载动作）
- Test: `packages/worker/test/experiment-metrics.test.ts`

**Interfaces:**
- Produces（permission `[tenant_admin, experimenter]`，entity `"experiment"`）：
  - `metric.attach`：input `{ experiment_id, metric_id, is_primary?: boolean }` → `{ ok: true }`。校验：实验与指标同租户（跨租户 → 404）；重复挂载 → `409 already_attached`；实验无其他挂载时自动 is_primary=true（首个挂载强制主指标）；is_primary=true 时同批次把旧主指标置 false（swap 原子）。
  - `metric.detach`：input `{ experiment_id, metric_id }` → `{ ok: true }`；detach 主指标 → `409 primary_detach_blocked`（先 attach+primary 别的再 detach）。
  - `experiment.get`（M2 已有）响应补 `metrics: [{ metric_id, name, aggregation, direction, is_guardrail, is_primary }]` 块（Task 3 顺带扩展，M4 报告页依赖）。
- Consumes: Task 1/2、M2 experiment actions。

- [ ] **Step 1: Write the failing test**

`test/experiment-metrics.test.ts`：首挂载自动主指标；第二挂载 is_primary=true 时旧主指标让位；重复挂载 409；detach 主指标 409；detach 后主指标计数校验（部分唯一索引不炸）；跨租户挂载 404；experiment.get 响应含 metrics 块。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — 两个动作 + experiment.get 扩展（db.batch 保证 swap 原子）。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: experiment metric attach detach with primary swap"`

### Task 4: event.ingest 动作 + /api/events 别名 + Queue 生产

**Files:**
- Create: `packages/worker/src/actions/event.ts`
- Create: `packages/worker/src/routes/events.ts`（`POST /api/events` 薄别名 → dispatch 同一动作）
- Modify: `packages/worker/src/actions/index.ts`（注册）、`packages/worker/src/index.ts`（挂载别名路由）、`packages/worker/wrangler.toml`（queues producer/consumer 声明）、`packages/worker/src/env.ts`（`EVENTS_QUEUE: Queue`）
- Test: `packages/worker/test/event-ingest.test.ts`

**Interfaces:**
- Produces:
  - `event.ingest`（任意已认证角色，`audit.mode: "summary"`）：input `{ events: EventInput[] (1..500) }` → `{ accepted: number }`。校验：experiment_id 存在且同租户（逐条校验，含不存在事件的行计入 `invalid` 计数并从 accepted 剔除？——**裁决：行级容错**：无效行（未知实验、非法 ts、缺 event_name/unit_id）计入响应 `invalid: number` 并附前 3 条样例 `invalid_samples: [{index, reason}]`，其余行照常入队）；整批一条 queue 消息（含全部有效事件）send 到 `EVENTS_QUEUE`。
  - `POST /api/events`（requireAuth）：body 同 action input → dispatch `event.ingest` → 同响应；文档明示与 actions 桥语义等价。
  - Env 增 `EVENTS_QUEUE: Queue`；wrangler.toml `[[queues.producers]] binding = "EVENTS_QUEUE", queue = "event-ingest"` + `[[queues.consumers]] queue = "event-ingest", max_batch_size = 10, max_retries = 3`。
  - 响应：`{ accepted: number, invalid: number, invalid_samples: [{index, reason}] }`。
- Consumes: Task 1 schema、M1 命令层与中间件、M2 experiments。

- [ ] **Step 1: Write the failing test**

`test/event-ingest.test.ts`（mock EVENTS_QUEUE binding：send = vi.fn）：(1) 合法批量 → accepted=n、send 被调 1 次且消息含全部有效行；(2) 含未知 experiment_id 的行 → invalid 计数 + 样例，有效行仍入队；(3) 501 行 → 400 invalid_params；(4) audit 行 detail=null（summary）；(5) POST /api/events 与 actions 桥同响应；(6) viewer 可调。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — action + 别名路由 + wrangler/env 声明；行级容错按裁决语义。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: event ingest action, /api/events alias, queue producer wiring"`

### Task 5: Queue 消费者：去重 + 归属现算 + 三口径聚合

**Files:**
- Create: `packages/worker/src/queues/event-ingest.ts`
- Modify: `packages/worker/src/index.ts`（export default 增 queue handler）
- Test: `packages/worker/test/event-consumer.test.ts`

**Interfaces:**
- Produces：`export async function handleEventIngestBatch(batch: MessageBatch, env: Env): Promise<void>`（index.ts 的 `queue` 入口委托给它）。消费语义：逐消息 try/catch——业务处理（见下）出错属系统性 → `message.retry()`；正常完成即 ack（默认返回）。
  - 逐事件处理管线：event_id 存在 → `INSERT event_dedup` 抢锁（冲突 → 跳过该行）；variant_id 存在且匹配本实验某 variant.key → 用之；否则 `bucketFor(unit_id, layer_id, layer.salt)` + `resolveBucket`（live running 配置）现算归属（实验非 running → 跳过该行，计入 skipped）；按实验挂载指标匹配聚合（event_name === metric.eventName → 分子贡献；rate/count 时分母事件 === denominator_event ?? "exposure" → 分母贡献；mean 时数值行（typeof props[valuePath ?? "value"] === "number"）→ numerator += 值、denominator += 1，非数值行忽略）；day = ts UTC YYYY-MM-DD；UPSERT additive：`INSERT … ON CONFLICT(experiment_id, variant_key, metric_id, day, source) DO UPDATE SET numerator = numerator + excluded.numerator, denominator = denominator + excluded.denominator`，source="ingest"。实验无挂载指标的行跳过（计入 skipped）。
  - webhook：eventWebhooks 有配置 → fetch POST 原始事件（10s AbortController），失败 console.error 不影响聚合（Task 7 接线，本任务预留钩子函数签名 `forwardWebhook(env, tenantId, events)`）。
- Consumes: Task 1-4、M2 bucketFor/resolveBucket/schema。

- [ ] **Step 1: Write the failing test**

`test/event-consumer.test.ts`（直接调用 handler，fabricated MessageBatch stub `{ messages: [{ id, timestamp, body, ack: vi.fn(), retry: vi.fn() }] }`）：
(1) rate 口径：3 次 purchase + 10 次 exposure → rollup numerator=3/denominator=10（手算）；(2) count 口径：5 click + 10 exposure → 5/10；(3) mean 口径：props.value 数值行聚合、非数值行忽略 → sum/n；(4) 同一 event_id 两次投递（两条消息）→ 只计一次（Review Focus #1）；(5) variant_id 缺省 → 按 live config 现算归属与手算 bucketFor 一致（Review Focus #2）；variant_id 不匹配 → fallback 现算；(6) 系统性异常（如 DB 故障注入）→ message.retry() 被调；(7) 无挂载指标实验的行跳过不写 rollup。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — 消费管线；rollup UPSERT 用 drizzle `onConflictDoUpdate` 或 raw sql（二选一，注释语义）；webhook 钩子留空实现（Task 7 填）。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: event queue consumer with dedup, attribution, three-mode aggregation"`

### Task 6: event.backfill 聚合回传动作

**Files:**
- Modify: `packages/worker/src/actions/event.ts`（追加 backfill 动作）
- Test: `packages/worker/test/event-backfill.test.ts`

**Interfaces:**
- Produces：`event.backfill`（permission `[tenant_admin, experimenter]`，`audit.mode: "summary"`）：input `{ batch_id: string(1..64), rows: [{ experiment_id, variant_key(1..32), metric_id, day: "YYYY-MM-DD", numerator: number, denominator: number }] (1..1000) }` → `{ written: number }`。校验：experiment/metric 存在且同租户（否则 `400 invalid_params`，行级容错同 Task 4 裁决：无效行计入 invalid + 样例）；`source = "backfill:<batch_id>"`；UPSERT **覆盖写**（`DO UPDATE SET numerator = excluded.numerator, denominator = excluded.denominator`）。
- Consumes: Task 1/5 rollup 语义。

- [ ] **Step 1: Write the failing test**

`test/event-backfill.test.ts`：(1) 写入 → rollup source=backfill:<batch_id> 值正确；(2) **同 batch_id 重发不同值 → 覆盖写**（Review Focus #3）；(3) 不同 batch_id 各行独立（报告层跨 source 求和的语义注释）；(4) 未知 experiment/metric → invalid + 样例；(5) 与 ingest 同键各行共存（source 不同不互踩）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — defineAction 一个动作并注册。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: aggregate backfill with batch overwrite semantics"`

### Task 7: Webhook 配置 + 消费端转发

**Files:**
- Modify: `packages/worker/src/actions/event.ts`（追加 setWebhook/getWebhook）、`packages/worker/src/queues/event-ingest.ts`（填 forwardWebhook）
- Test: `packages/worker/test/event-webhook.test.ts`

**Interfaces:**
- Produces：`event.setWebhook`（permission `[tenant_admin]`）：input `{ url: string url | null }` → `{ ok: true }`（null 即关闭）；`event.getWebhook`（同权限）→ `{ url: string | null }`。`forwardWebhook(env, tenantId, events)`：有配置 → POST webhook url，body = 原始事件数组 JSON，10s AbortController，失败 console.error 不抛。
- Consumes: Task 1/4/5。

- [ ] **Step 1: Write the failing test**

`test/event-webhook.test.ts`：set/get 往返；消费端有配置时 fetch 被调（vi.stubGlobal fetch 断言 url/body）、失败时聚合照常落 rollup；无配置时不调 fetch。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — 两个动作 + 消费端转发。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: tenant event webhook config and consumer forwarding"`

### Task 8: Cron 去重清理

**Files:**
- Create: `packages/worker/src/cron/cleanup.ts`
- Modify: `packages/worker/src/index.ts`（export scheduled）、`packages/worker/wrangler.toml`（`[triggers] crons = ["37 3 * * *"]`）
- Test: `packages/worker/test/cron-cleanup.test.ts`

**Interfaces:**
- Produces：`export async function handleScheduledCleanup(env: Env): Promise<void>`：删除 event_dedup 中 createdAt 早于 7 天的行（D1 batch 分块删除防超时）；写审计（system actor，`detail` 含删除计数，best-effort）。
- Consumes: Task 1 eventDedup、M1 auditLog。

- [ ] **Step 1: Write the failing test**

`test/cron-cleanup.test.ts`：插入 8 天前与 1 小时前两行 → 清理后旧行删、新行存；审计行 detail 含计数。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — 清理函数 + scheduled 导出 + wrangler triggers。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: cron dedup cleanup with audit"`

### Task 9: Web：指标库页 + 实验详情指标区

**Files:**
- Create: `packages/web/src/pages/MetricsPage.vue`
- Modify: `packages/web/src/pages/ExperimentDetailPage.vue`（增指标区块）、`packages/web/src/router.ts`（`/metrics`）、`AppLayout.vue`（导航）、`zh-CN.ts`

**Interfaces:**
- Produces: MetricsPage `/metrics`：指标列表（name/event_name/aggregation/direction/is_guardrail/引用数）、创建对话框（三口径表单，denominator_event/value_path 高级字段默认折叠）、编辑（name/direction/is_guardrail）、删除（被引用报错提示）；ExperimentDetailPage 指标区：已挂载列表 + attach 对话框（下拉选指标 + is_primary 勾选）+ detach + 设主按钮（swap 语义），主指标徽标。
- Consumes: Task 2/3 动作、M2 web 模式（canWrite viewer 只读）。

- [ ] **Step 1: Implement** — 按 M2 页面模式；全部 t()；viewer 隐藏写按钮。

- [ ] **Step 2: Verify** — `pnpm --filter web build` PASS + `pnpm -r test` PASS

- [ ] **Step 3: Commit** — `git add -A && git commit -m "feat: metrics library page and experiment metric attachment ui"`

### Task 10: README 更新 + 收尾

**Files:**
- Modify: `README.md`（特性矩阵加事件管线/指标/Playground 已就绪行；接入指南加「事件上报」（schema 表 + variant_id=key 语义 + event_id 去重 + 500 上限 + curl 示例）、「聚合回传」（batch_id 覆盖写示例）、「指标口径」（rate/count/mean 表 + count v1 近似声明）；部署节加 `wrangler queues create event-ingest` 步骤与 Cron 说明）

- [ ] **Step 1: Verify locally** — `pnpm -r test` 全绿；`pnpm --filter web build` PASS；`pnpm --filter worker exec wrangler deploy --dry-run` 无错误。

- [ ] **Step 2: Write README sections** — 按上表；QuickStart 行级容错响应示例（accepted/invalid/invalid_samples）。

- [ ] **Step 3: Commit** — `git add -A && git commit -m "docs: readme m3 sections for event pipeline and metrics"`

## Self-Review 记录

- Spec 覆盖：M3 范围逐项 → Task 4（事件上报）、5（Queue 聚合）、2/3（指标定义+挂载）、6（backfill）、7（webhook）、8（Cron 清理）、9（指标库 UI）全覆盖；Report 计算明确留 M4，未夹带。
- 类型一致性：MetricAggregation/MetricDirection、rollup 行键、EventInput 字段、动作名（metric.*/event.*）在 Task 1-9 间核对一致；variant_id=key 语义与 M2 assignment 输出（variant_key）对齐并写入 Global Constraints。
- Review Focus 五条均映射到对应任务的测试步骤。
- 裁决记录（计划内）：count 分母 v1 近似（曝光事件计数近似 unit 数，backlog 精确口径）；event ingest 行级容错（accepted/invalid/invalid_samples 响应）；mean 非数值行忽略（设计既定）；首个挂载强制主指标、detach 主指标 409。
- 已知留白（builder 决策）：webhook 重试策略（v1 失败仅日志）；rollup 查询端点（M4 报告消费时定）；dedup 7 天窗口的运维参数化。
