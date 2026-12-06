# M4 统计报告 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付 TrafficLab 的「谁赢」判定层：统计数学库（z 检验/Welch t/卡方）、报告计算服务（跨 source 汇总 → 逐变体指标 → uplift/显著性/SRM/guardrail/建议结论）、report.get 实时报告 + Cron 30min 快照刷新、信任策略表、实验报告 UI，以及 **M2 ledger 裁决的 allocation 竞态修复**（optimistic layer allocation_version + status 谓词原子化）。

**Architecture:** 纯函数统计数学库（含 regularized incomplete beta/gamma 自实现，教科书临界值钉死）被报告服务复用；`computeReport(db, experimentId)` 是唯一权威计算入口，report.get 实时调用、report.refresh 写快照（列表告警徽标与 Cron 共用）。SRM 观测值取曝光分母事件计数、期望取变体子区间归一化（unallocated=control 并入对照组）。Allocation 竞态修复采用 optimistic per-layer version：分配批次内含 layers 行版本守卫 UPDATE，冲突 → `409 allocation_conflict`。

**Tech Stack:** 同 M1–M3（Cloudflare Workers + Hono + D1 Drizzle + KV + Queues + Cron；Vitest + @cloudflare/vitest-pool-workers；zod v4；Vue 3 深色 UI）。

**Spec:** `docs/2026-12-05-traffic-lab-design.md`（M4 范围：统计报告 + 决策流 + Cron 刷新 + M2 ledger allocation 竞态修复）

## Global Constraints

- M1–M3 全部约束沿用：错误信封、命令层 dispatch、审计脱敏、租户隔离、i18n、Conventional Commits、迁移只含本批表、测试约定。
- **M2 ledger 强制项**：allocation check-then-act 竞态必须在 M4 修复（optimistic per-layer version 或等价原子守卫）；status 守卫谓词含 status 原子化。
- **显著性方法（钉死）**：rate/count 类双侧 z 检验（pooled SE）；mean 类 Welch t（Welch–Satterthwaite df，t 分布生存函数经 regularized incomplete beta 自实现）；显著阈值 `p < 0.05` 双侧；分母为 0 → value=null、显著性 null；基准 = is_control 变体。
- **SRM（钉死）**：观测值 = 各变体的曝光分母事件计数（denominator_event null→"exposure" 的 rate/count 指标分母之和；无此类指标 → `available: false`）；期望份额 = 变体子区间长度归一化（`unallocated: control` 时未覆盖段并入对照组，`none` 时不计且期望/观测只对命中变体集合归一）；卡方 df = 变体数−1，breached = p < 0.05。
- **Guardrail（钉死）**：is_guardrail 指标显著（p<0.05）且方向违背（higher_better 显著下降 / lower_better 显著上升）→ breached。
- **建议结论（钉死优先级）**：① SRM breached → `investigate`「数据异常：分流比例与期望不符，建议排查分流与埋点」；② 任一 guardrail breached → `rollback`「护栏指标 <name> 显著恶化，建议回滚」；③ 存在非对照变体显著更优（p<0.05 且方向 better）且 guardrail 无 breach → `rollout <best_variant>`（best = uplift_rel 最大者）「变体 <key> 主指标显著优于对照（uplift rel x%），建议放量」；④ 主指标全部非对照变体显著更差 → `rollback`「主指标显著恶化，建议回滚」；⑤ 其余 → `extend`「证据不足，建议延长实验/继续观察」。
- **报告语义**：rollup 跨 source 求和；rollup 键不含 config_version（v1 不逐版本切片，报告标注当前 config_version，文档明示）；日边界 UTC 固定；report.get 实时计算（权威），report.refresh 写快照供列表告警与 Cron；**信任策略 v1**：trustPolicies 表 + trust.get/set（tenant_admin），Cron 刷新尊重 `report.refresh` 策略（confirm → 跳过）；默认映射 `{"report.refresh": "auto", "assignment.assign": "auto", "experiment.conclude": "confirm", "experiment.start": "confirm", "experiment.pause": "confirm", "experiment.resume": "confirm", "experiment.archive": "confirm"}`，全量强制 enforcement 进 M6 backlog。
- **Cron**：wrangler triggers 追加 `"13,43 * * * *"`（每 30 分）；与 M3 `"37 3 * * *"` 共存。
- 角色权限：report.get/refresh 任意已认证角色可读（refresh 手动触发 `[tenant_admin, experimenter]`）；trust.get 任意已认证，trust.set `[tenant_admin]`。

## Review Focus

1. **统计数学正确性**：z/t/卡方 p 值与教科书临界值偏差（自实现 incomplete beta/gamma 精度风险）→ Task 1 参考值测试（z=1.4293→p≈0.1529、Φ(1.96)=0.975、t(2.228,10)≈0.05、t(1.812,10)≈0.10、t(2.086,20)≈0.05、chi2(3.841,1)≈0.05、chi2(7.815,3)≈0.05、chi2(11.070,5)≈0.05）。
2. **SRM 期望份额归一化错误**（含 unallocated 归宿）会把正常实验误报异常 → Task 4 构造区间测试。
3. **双轨求和遗漏/重复**：ingest + backfill 跨 source 汇总错配则报告全错 → Task 3 双 source 测试。
4. **allocation 竞态**：并发 create 必须恰一个成功、另一个 409 → Task 2 并发测试。
5. **建议结论优先级**：SRM > guardrail > primary 的判定顺序错位会给出错误动作建议 → Task 4 规则测试。

---

### Task 1: 统计数学纯模块

**Files:**
- Create: `packages/worker/src/stats/special.ts`（regularized incomplete beta/gamma + normal CDF）、`packages/worker/src/stats/tests.ts`（z 检验、Welch t、卡方）、`packages/worker/src/stats/uplift.ts`
- Test: `packages/worker/test/stats.test.ts`

**Interfaces:**
- Produces:
  - `normalCdf(z: number): number`
  - `zTestTwoProps(p1: number, n1: number, p2: number, n2: number): { z: number; p: number }`（pooled SE，双侧）
  - `welchTTest(m1: number, s1: number, n1: number, m2: number, s2: number, n2: number): { t: number; df: number; p: number }`（双侧）
  - `chiSquare(observed: number[], expected: number[]): { chi2: number; df: number; p: number }`（df = 数组长度−1）
  - `uplift(variantValue: number | null, controlValue: number | null): { abs: number | null; rel: number | null }`（control=0 → rel=null）
- Consumes: 无（纯函数）。

- [ ] **Step 1: Write the failing test**

`test/stats.test.ts`：参考值钉死——z 检验 p1=0.10/p2=0.12 n=1000/1000 → z≈1.4293、p≈0.1529；normalCdf(1.96)=0.975；welchTTest 临界值三点：t(2.228,10)→p∈[0.049,0.051]、t(1.812,10)→p∈[0.099,0.101]、t(2.086,20)→p∈[0.049,0.051]；chi2(3.841,1)、(7.815,3)、(11.070,5) → p∈[0.049,0.051]；uplift(0.12,0.10) → abs=0.02、rel=0.2；control=0 → rel=null。

```ts
it("z test matches reference", () => {
  const r = zTestTwoProps(0.10, 1000, 0.12, 1000);
  expect(r.z).toBeCloseTo(1.4293, 3);
  expect(r.p).toBeCloseTo(0.1529, 3);
});
```

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/stats.test.ts` → FAIL

- [ ] **Step 3: Implement** — special.ts：regularized incomplete beta（continued fraction，Numerical Recipes betacf）与 lower incomplete gamma（series/continued fraction 双分支）；tests.ts 与 uplift.ts 按契约。容差迭代 1e-10、最大迭代 200。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: stats math module with z, welch t, chi-square, uplift"`

### Task 2: Allocation 竞态修复（M2 ledger 强制项）

**Files:**
- Modify: `packages/worker/src/db/schema.ts`（layers 加 `allocationVersion` int default 0）、`packages/worker/drizzle/0003_*.sql`（生成）
- Modify: `packages/worker/src/actions/experiment.ts`（create/update 分配路径版本守卫、update/delete status 谓词）
- Test: `packages/worker/test/allocation-guard.test.ts`

**Interfaces:**
- Produces: layers.`allocationVersion`；`allocateWithGuard(ctx, layerId, size)` 语义：读 occupied+version → 计算区间 → 批次内含 `UPDATE layers SET allocation_version = allocation_version + 1 WHERE id=? AND tenant_id=? AND allocation_version=<read>`，changes=0 → `409 allocation_conflict`；experiment.update/delete 的 UPDATE/DELETE 谓词含 status，changes=0 → 按查询区分 409/404。
- Consumes: M2 experiment actions、Task 1 无依赖。

- [ ] **Step 1: Write the failing test**

`test/allocation-guard.test.ts`：(1) 并发 create：`Promise.all([createA, createB])` 同层同 size → 恰一个 200、另一个 409 allocation_conflict（或两者成功但区间不重叠——**裁决语义：守卫保证区间不重叠，版本冲突重试一次后仍冲突才 409**；实现者可选「重试一次」或「直接 409」，测试钉区间不重叠这一不变量）；(2) update 谓词：并发 update+start → 结构性 update 不落 running 实验；(3) delete 谓词：delete 谓词含 status，running delete → 409；(4) 迁移后 allocationVersion 默认 0 且递增。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — schema 加列 + 生成迁移（检查只含 ALTER layers）；experiment.ts 分配路径加守卫批次；status 谓词原子化。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "fix: optimistic layer allocation guard and atomic status predicates"`

### Task 3: report_snapshots 表 + 报告数据读数层

**Files:**
- Modify: `packages/worker/src/db/schema.ts`（追加 reportSnapshots）、`packages/worker/drizzle/0003_*.sql`（与 Task 2 合并生成或独立——合并为一个迁移批次）
- Create: `packages/worker/src/reports/data.ts`
- Test: `packages/worker/test/report-data.test.ts`

**Interfaces:**
- Produces: `reportSnapshots`（id, experimentId FK, computedAt timestamp, payload json text, alerts json text）；`loadVariantSums(db, experimentId): Promise<Map<variantKey, Map<metricId, { numerator: number; denominator: number }>>>`（跨 source GROUP BY variant_key, metric_id SUM）；`metricValue(aggregation, numerator, denominator): number | null`（rate/count/mean 三口径，denominator=0 → null）。
- Consumes: M3 schema（rollups/experimentMetrics/metricDefinitions/variants）。

- [ ] **Step 1: Write the failing test**

`test/report-data.test.ts`：(1) ingest + backfill 双 source 求和（Review Focus #3：同键 ingest 5 + backfill 7 → 12，不遗漏不重复）；(2) rate/count/mean 三口径 value 计算与 denominator=0 → null；(3) variant 隔离（同实验两个变体各自汇总）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — schema + data.ts。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: report snapshots table and cross-source rollup read layer"`

### Task 4: SRM 检查 + guardrail 判定 + 建议结论规则引擎

**Files:**
- Create: `packages/worker/src/reports/analyze.ts`
- Test: `packages/worker/test/report-analyze.test.ts`

**Interfaces:**
- Produces：
  - `computeSrm(variants: Array<{ key; subStart; subEnd; isControl }>, rangeStart: number, rangeEnd: number, unallocated: "control" | "none", observed: Map<variantKey, number>): { available: boolean; chi2: number | null; df: number; p: number | null; breached: boolean; expected: Array<{ variant_key; share: number }>; observed: Array<{ variant_key; count: number }> }`（期望归一化语义见 Global Constraints；无任何曝光分母 → available=false）
  - `evaluateGuardrail(metric: { direction; isGuardrail: true }, control: { value; denominator }, variant: { value; denominator }, p: number | null): boolean`（breached 判定）
  - `suggestConclusion(input: { srmBreached: boolean; guardrailBreaches: Array<{ name: string }>; primary: { controlValue: number | null; variants: Array<{ key; value: number | null; p: number | null; direction: string; upliftRel: number | null }> } }): { type: "investigate" | "rollback" | "rollout" | "extend"; variant_key?: string; text: string }`（优先级见 Global Constraints）
- Consumes: Task 1 stats、Task 3 data。

- [ ] **Step 1: Write the failing test**

`test/report-analyze.test.ts`：(1) SRM 期望归一化（Review Focus #2：50/50 变体、unallocated=control 有 20% 未覆盖段 → 对照期望 0.6 处理；observed 与期望一致 → breached=false；人为偏斜 → breached=true）；(2) unallocated=none 时未覆盖段不计、归一仅命中变体；(3) guardrail higher_better 显著下降 → breached、lower_better 显著上升 → breached、不显著 → 不 breach；(4) 建议结论优先级（Review Focus #5：SRM breach 压制一切；guardrail breach 压制 rollout；显著更优 + 无 breach → rollout best；显著更差 → rollback；其余 extend）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — analyze.ts 按契约。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: srm check, guardrail evaluation, conclusion rule engine"`

### Task 5: report.refresh 动作 + Cron 快照刷新 + 信任策略

**Files:**
- Create: `packages/worker/src/reports/compute.ts`（`computeReport(db, experimentId)` 唯一权威入口，组装 Task 3/4）
- Create: `packages/worker/src/actions/report.ts`（report.refresh、trust.get、trust.set）
- Modify: `packages/worker/src/db/schema.ts`（追加 trustPolicies）、`packages/worker/src/actions/index.ts`（注册）、`packages/worker/src/cron/cleanup.ts` 或新 `packages/worker/src/cron/report-refresh.ts`（Cron 处理）、`packages/worker/wrangler.toml`（triggers 追加 `"13,43 * * * *"`）
- Test: `packages/worker/test/report-refresh.test.ts`

**Interfaces:**
- Produces：
  - `computeReport(db, experimentId): Promise<ReportPayload>`（Task 6 report.get 直接复用；payload = Global Constraints 响应形状的 variants/srm/guardrails/alerts/suggested_conclusion/computed_at 全集）
  - `report.refresh`（permission `[tenant_admin, experimenter]`，trustDefault `"auto"`）：input `{ experiment_id?: string }` → `{ refreshed: number, failed: number }`（fix round 1 修订——手动 refresh-all 逐实验错误隔离，失败计数而非中止）；无 id 时刷新全部 running 实验；写 reportSnapshots（payload + alerts）。
  - trustPolicies（tenantId, action, mode enum(auto,confirm)，PK(tenant_id, action)）；`trust.get`（任意已认证）→ `{ policies: Record<action, mode> }`（默认映射合并租户覆盖）；`trust.set`（`[tenant_admin]`）input `{ action: string, mode: "auto"|"confirm" }` → `{ ok: true }`。
  - Cron `report-refresh`：每 30 分对所有 running 实验执行 refresh；`report.refresh` 策略 = confirm → 跳过并日志。
- Consumes: Task 3/4、M1 命令层、M3 Cron 模式。

- [ ] **Step 1: Write the failing test**

`test/report-refresh.test.ts`：(1) 建实验+挂指标+造 rollup → refresh → snapshot 落库且 payload 含 variants/srm/guardrails/suggested_conclusion/alerts；(2) 无 id 刷新全部 running（paused 不刷）；(3) trust.set confirm → Cron 路径跳过、trust.get 返回合并映射；(4) 快照 alerts 含 srm_breached 标志（构造偏斜数据）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — compute.ts + 三个动作 + Cron；默认策略映射常量与租户覆盖合并。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: report refresh action, cron snapshots, trust policy"`

### Task 6: report.get 动作（实时完整报告）

**Files:**
- Modify: `packages/worker/src/actions/report.ts`（追加 report.get）
- Test: `packages/worker/test/report-get.test.ts`

**Interfaces:**
- Produces：`report.get`（任意已认证角色，`audit.mode: "summary"`）：input `{ experiment_id }` → Global Constraints 响应形状全集（experiment_id/status/config_version/day_range/primary_metric_id/variants[].metrics[]（value, numerator, denominator, uplift_abs, uplift_rel, p_value, significant）/srm/guardrails/alerts/suggested_conclusion/computed_at）；实时调用 `computeReport`（Task 5），不依赖快照；实验不存在/跨租户 → 404；无挂载指标 → `400 no_metrics`。
- Consumes: Task 5 computeReport。

- [ ] **Step 1: Write the failing test**

`test/report-get.test.ts`：(1) 端到端：running 实验（50/50 两变体）+ 手算 rollup → 响应变体指标值/uplift/p 值/显著性与手算一致；(2) SRM 与 guardrail 块构造断言；(3) 建议结论类型按构造数据命中 rollout；(4) config_version 标注 = 当前 max version；(5) 无挂载指标 → 400 no_metrics；(6) viewer 可调、audit detail=null。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — report.get 动作注册。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: live report get action with significance, srm, guardrails, conclusion"`

### Task 7: Web：实验报告区 + 列表告警徽标

**Files:**
- Modify: `packages/web/src/pages/ExperimentDetailPage.vue`（增报告区块）、`packages/web/src/pages/ExperimentsPage.vue`（告警徽标）
- Modify: `zh-CN.ts`

**Interfaces:**
- Produces: ExperimentDetailPage 报告区：主指标表（逐变体 value、uplift_rel 红绿徽标、p_value、significant 徽标）、guardrail 表（breached 红标）、SRM 横幅（breached 红底警示）、建议结论卡（类型着色 + 文案）、computed_at + 手动「刷新」按钮（调 report.refresh 后重拉 report.get）；ExperimentsPage 列表行 SRM/护栏告警徽标（读快照 alerts）。
- Consumes: Task 5/6 动作、M2/M3 web 模式（canWrite、apiErrorMessage）。

- [ ] **Step 1: Implement** — 按既有页面模式；告警徽标红色变体沿用 UiBadge。

- [ ] **Step 2: Verify** — `pnpm --filter web build` PASS + `pnpm -r test` PASS

- [ ] **Step 3: Commit** — `git add -A && git commit -m "feat: experiment report section and alert badges"`

### Task 8: README 更新 + 收尾

**Files:**
- Modify: `README.md`（特性矩阵加统计报告/建议结论行；接入指南加「报告口径」（显著性方法表：rate/count→双侧 z、mean→Welch t、阈值 p<0.05；SRM 定义与期望归一化；guardrail 判定；建议结论五规则表；count v1 近似提醒；v1 不逐版本切片声明）、report.get 响应示例、刷新机制（Cron 30min 快照 + report.get 实时）、信任策略说明（默认映射 + trust.set））

- [ ] **Step 1: Verify locally** — `pnpm -r test` 全绿；`pnpm --filter web build` PASS；`pnpm --filter worker exec wrangler deploy --dry-run` 无错误。

- [ ] **Step 2: Write README sections** — 按上表。

- [ ] **Step 3: Commit** — `git add -A && git commit -m "docs: readme m4 sections for stats report and conclusions"`

## Self-Review 记录

- Spec 覆盖：M4 范围逐项 → Task 1（统计数学）、3/4（报告计算：uplift/显著性/SRM/guardrail/建议结论）、5（决策流支撑 + Cron 刷新 + 信任策略）、6（report.get）、7（报告 UI）、2（M2 ledger allocation 强制项）全覆盖；conclude 动作 M2 已交付，本里程碑只补「建议结论」输入，不重复。
- 类型一致性：ReportPayload 形状在 Task 5/6/7 间核对一致；computeReport 是唯一计算入口（refresh 与 get 共用，杜绝两口径）；动作名 report.refresh/report.get/trust.get/trust.set 全文一致。
- Review Focus 五条均映射到对应任务的测试步骤，参考值已经 Python 复核（z=1.4293→p≈0.1529、Φ(1.96)=0.975）或教科书临界值（t/chi2）。
- 裁决记录（计划内）：allocation 竞态修复选 optimistic per-layer version（备选 lock table，成本更低且与 layer.delete 守卫同族）；SRM 观测值取曝光分母事件计数（无此类指标 → available=false）；Cron 30min 快照 + report.get 实时双轨（事件消费触发的 debounce 触发进 backlog）；信任策略 v1 仅 report.refresh 强制，其余 informational（M6 enforcement backlog）。
- 已知留白（builder 决策）：建议结论文案措辞细节；UI 图表取舍（v1 表格为主）；快照保留策略（v1 每实验最新一条，历史不进 backlog）。
