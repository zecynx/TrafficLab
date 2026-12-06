# M7 运营报表/导出 + demo 模式 + 打磨 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付 M7 收尾三块：运营报表（租户级运营概览 ops.summary + 实验报告导出 report.export）、demo 模式（QJ 同款 DEMO_MODE + demoGuard + 每日重置 + 演示数据种子）、打磨（backlog 正确性残留清尾）。

**Architecture:** 运营报表是只读聚合作物（实验状态计数、当日事件量、活跃告警、最近结论），全部从既有表读，无新表。报告导出复用 report.get 的 computeReport 唯一权威入口（CSV/JSON 两格式，同一份数据两种渲染，杜绝两口径）。demo 模式照搬 QJ 先例：`DEMO_MODE` env 开关（wrangler [env.demo] 环境）+ demoGuard 中间件（演示账号破坏性端点 403 demo_guarded）+ Cron 每日重置（03:17 UTC）+ 种子脚本（电商搜索演示场景全链路数据）。

**Tech Stack:** 同 M1–M6；无新依赖。

**Spec:** `docs/2026-12-05-traffic-lab-design.md`（M7 范围：运营报表/导出 + demo 模式（可选，参照 QueryJudge）+ 打磨）；demo 先例：`../RelevanceEvaluation/packages/core/src/demo/` + `middleware/demo-guard.ts`

## Global Constraints

- M1–M6 全部约束沿用。
- **运营报表（钉死）**：`ops.summary`（任意已认证角色，audit summary）→ `{ experiments: { total, by_status: Record<status, number> }, layers: { total }, events_today: { accepted: number }（rollups 当日 numerator+denominator 按 exposure 指标近似——口径写明是近似）、alerts: { active: number }（最新快照 alerts 非空计数）、recent_conclusions: [{ experiment_id, name, concluded_at, decision: { type, variant_key?, reason } }]（最多 10 条，按 concluded_at 倒序）}`。
- **报告导出（钉死）**：`report.export`（任意已认证角色）：input `{ experiment_id, format: "csv" | "json" }` → json 格式直接返回 report.get 载荷；csv 格式返回 `{ csv: string }`（行 = variant × metric，列头钉死 `experiment_id,variant_key,is_control,metric_id,metric_name,aggregation,value,numerator,denominator,uplift_abs,uplift_rel,p_value,significant` + 尾部 meta 行注释 SRM/结论）——**与 report.get 同一 computeReport 数据源**。跨租户/不存在 → 404；无指标 → 400 no_metrics（同 report.get）。
- **demo 模式（钉死，QJ 同款）**：`DEMO_MODE` env 仅经 wrangler `[env.demo]` 环境设置（非 "true" 时一切 demo 特性惰性）；demo 账号（demo-admin@trafficlab.dev / demo-experimenter@trafficlab.dev）对破坏性端点（experiment.delete、layer.delete、link.delete、token.* 管理、member.disable、trust.set）403 `demo_guarded`；每日 03:17 UTC Cron 重置（清租户数据 + 重跑种子）；种子场景（电商搜索）：2 layer（排序、UI）+ 3 实验（1 running 带显著正向数据、1 concluded 带 rollout 结论、1 draft）+ 指标组（CTR rate、人均点击 count、护栏退出率）+ 14 天合成 rollup 历史 + 报告快照。
- **打磨钉死语义**：update↔update nextConfigVersion 竞态修复（UPDATE 版本槽谓词，M6 Task 7 同形）；其余 backlog 仅补测试（transition↔update 邻接回归、queue 守卫边界值 ==128KiB、跨租户 catalog 隔离、qjFail 写回谓词加固）。
- 角色权限、i18n、Conventional Commits、迁移顺延（本里程碑无新表）。

## Review Focus

1. **导出口径漂移**：report.export 若不复用 computeReport 则 CSV 与报告页数字不一致 → Task 2 同数据双格式断言。
2. **demoGuard 误伤**：demo 账号应能完整体验读+实验流程（start/pause/conclude 不拦），只拦破坏性操作 → Task 4 允许清单测试。
3. **种子数据真实性**：demo 实验数据必须能产生真实报告（显著性/SRM/结论非空）而非空壳 → Task 5 种子后 report.get 断言。
4. **重置幂等与隔离**：Cron 重置只清 demo 租户、失败可重跑 → Task 5 测试。
5. **update 竞态修复回归**：版本槽谓词不能误伤正常 update（M2 既有测试必须全绿）→ Task 7 全量套件。

---

### Task 1: ops.summary 运营概览动作

**Files:**
- Create: `packages/worker/src/actions/ops.ts`
- Modify: `packages/worker/src/actions/index.ts`（注册）
- Test: `packages/worker/test/ops.test.ts`

**Interfaces:**
- Produces: `ops.summary`（Global Constraints 钉死形状；permission 任意已认证角色；audit mode summary；trustDefault "auto"）。
- Consumes: M2 experiments/layers、M3 rollups、M4 reportSnapshots、config_versions（concluded 决策读 decision payload）。

- [ ] **Step 1: Write the failing test**

`test/ops.test.ts`：空租户 → 全零形状；构造 3 实验（running/concluded/draft）→ by_status 正确；concluded 实验进 recent_conclusions（decision payload 正确解析）；构造当日 rollup → events_today 计数；构造带 alerts 快照 → alerts.active 计数；跨租户隔离。

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/ops.test.ts` → FAIL

- [ ] **Step 3: Implement** — ops.ts 只读聚合 + 注册。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: ops summary action for tenant overview"`

### Task 2: report.export 报告导出

**Files:**
- Modify: `packages/worker/src/actions/report.ts`（追加 report.export）、`packages/worker/src/actions/index.ts`
- Test: `packages/worker/test/report-export.test.ts`

**Interfaces:**
- Produces: `report.export`（Global Constraints 钉死形状与 CSV 列头；任意已认证角色；audit summary；trustDefault "auto"）。
- Consumes: M4 computeReport（唯一权威入口，禁止另起口径——Review Focus #1）。

- [ ] **Step 1: Write the failing test**

`test/report-export.test.ts`：json 格式 === report.get 载荷（逐字段相等，同数据双格式断言）；csv 格式列头钉死 + 行数 = variants × metrics + 值与 json 一致；CSV 注入安全（以 `=`/`+`/`-`/`@` 开头的单元格加前缀）；跨租户 404；no_metrics 400。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — report.ts 追加动作（CSV 渲染为纯函数）。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: report export action with csv and json formats"`

### Task 3: Web：运营概览页 + 报告导出入口

**Files:**
- Create: `packages/web/src/pages/OverviewPage.vue`
- Modify: `packages/web/src/router.ts`（`/overview` 或替换首页）、`AppLayout.vue`、`ExperimentDetailPage.vue`（报告区导出入口：下载 CSV/JSON 按钮）、`zh-CN.ts`

**Interfaces:**
- Produces: OverviewPage（状态计数卡、当日事件量、活跃告警数、最近结论列表——全部 t()）；ExperimentDetailPage 报告区 CSV/JSON 下载按钮（JSON 用 Blob 下载，CSV 同）。
- Consumes: Task 1/2、M2–M6 web 模式。

- [ ] **Step 1: Implement** — 按既有页面模式；viewer 只读（导出对全角色开放）。

- [ ] **Step 2: Verify** — `pnpm --filter web build` PASS + `pnpm -r test` PASS

- [ ] **Step 3: Commit** — `git add -A && git commit -m "feat: ops overview page and report export buttons"`

### Task 4: demo 模式基座（env 开关 + demoGuard + 演示账号）

**Files:**
- Create: `packages/worker/src/demo/gate.ts`、`packages/worker/src/middleware/demo-guard.ts`
- Modify: `packages/worker/src/env.ts`（DEMO_MODE）、`packages/worker/wrangler.toml`（[env.demo] 环境 + 注释）、`packages/worker/src/index.ts`（中间件挂载——挂在命令层路由，判定目标动作名）、`.dev.vars.example`
- Test: `packages/worker/test/demo-guard.test.ts`

**Interfaces:**
- Produces: `isDemoMode(env): boolean`；`demoGuard` 中间件（QJ 同款：demo 账号 + 破坏性动作清单 → 403 demo_guarded，非 demo 模式惰性）；破坏性清单钉死：`experiment.delete`、`layer.delete`、`link.delete`、`token.create`、`token.revoke`、`member.disable`、`member.invite`、`trust.set`（experiment 生命周期 start/pause/conclude **不拦**——演示核心流程）。
- Consumes: QJ 先例、M1 中间件。

- [ ] **Step 1: Write the failing test**

`test/demo-guard.test.ts`：非 demo 模式全部放行；demo 模式 demo 账号调 experiment.delete → 403 demo_guarded；demo 账号调 experiment.start → 放行（允许清单）；非 demo 账号在 demo 模式不受限。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — gate + 中间件 + env。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: demo mode gate and vandalism guard"`

### Task 5: demo 种子 + 每日重置

**Files:**
- Create: `packages/worker/src/demo/seed.ts`、`packages/worker/src/cron/demo-reset.ts`
- Modify: `packages/worker/src/index.ts`（scheduled 接线）、`packages/worker/wrangler.toml`（[env.demo] triggers 追加 `\"17 3 * * *\"`）
- Test: `packages/worker/test/demo-seed.test.ts`

**Interfaces:**
- Produces: `seedDemo(db): Promise<void>`（Global Constraints 钉死场景：2 layer + 3 实验 + 指标组 + 14 天合成 rollup + 快照；running 实验数据构造为 treatment 主指标显著优于对照——种子后 report.get 返回非空显著性/结论，Review Focus #3）；`handleDemoReset(env): Promise<void>`（清 demo 租户全部领域数据 + 重跑种子；只动 demo 租户；幂等可重跑）。
- Consumes: M1 schema、Task 4 gate、M3 rollups、M4 computeReport/快照。

- [ ] **Step 1: Write the failing test**

`test/demo-seed.test.ts`：种子后 3 实验/2 layer/指标组存在；running 实验 report.get 返回显著性非空 + 建议结论非 extend（数据构造保证）；快照行存在；重置后再种子幂等（行数不变）；非 demo 租户数据不动。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — seed.ts（合成数据：确定性伪随机，14 天 × 多变体 × 多指标 rollup 行）+ demo-reset.ts + 接线。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: demo seed scenario and daily reset cron"`

### Task 6: Web：demo 模式适配

**Files:**
- Modify: `packages/web/src/App.vue`（或 AppLayout——demo banner）、`error-message.ts`（demo_guarded 映射）、受限按钮隐藏逻辑（experiment/layer/link 删除按钮、token 管理、信任页切换——demo 账号下禁用 + tooltip）
- Modify: `packages/web/src/locales/zh-CN.ts`

**Interfaces:**
- Produces: demo 模式横幅（「演示实例 · 每日 03:17 UTC 重置」）；demo_guarded → 「演示实例不允许此操作」；受限按钮对 demo 账号禁用（以错误兜底为准，禁用为 UX 增强——user 身份判定读现有 auth store）。
- Consumes: Task 4、既有 web 模式。

- [ ] **Step 1: Implement** — banner + 错误映射 + 按钮禁用。

- [ ] **Step 2: Verify** — `pnpm --filter web build` PASS + `pnpm -r test` PASS

- [ ] **Step 3: Commit** — `git add -A && git commit -m "feat: demo mode banner and guarded action affordances"`

### Task 7: 打磨 backlog 清尾（update 竞态 + 回归测试补强）

**Files:**
- Modify: `packages/worker/src/actions/experiment.ts`（update 版本槽谓词）
- Test: `packages/worker/test/transition-guard.test.ts`（补 transition↔update 邻接回归）、`packages/worker/test/polish-batch.test.ts`（queue ==128KiB 边界）、`packages/worker/test/trust-enforcement.test.ts`（跨租户 catalog 隔离）、`packages/worker/test/qj-launch.test.ts` 或 `qj-sync.test.ts`（qjFail 与在途 launch 谓词加固——orchestrate 写回 rating 的 UPDATE 加状态谓词）

**Interfaces:**
- Produces: experiment.update 的 config_versions 插入带版本槽谓词（M6 Task 7 同形：并发 update 只有一个成功，败者 409）；四个回归/加固测试。
- Consumes: M6 Task 7 先例、M5 qj 编排。

- [ ] **Step 1: Write the failing test**

并发 update（非结构性，同一实验）→ 一个成功一个 409（不再 500 撞唯一索引）；transition↔update 邻接（update 在 transition 批前注入）→ 干净 409；queue 消息 ==128KiB 精确边界 → 投递、>128KiB → invalid；catalog 跨租户：租户 B 覆盖不影响租户 A 的 requiresHuman；qjFail 在 launch 写回后 → rating 写回被状态谓词拒（行保持 failed）。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — 谓词化 + 测试。

- [ ] **Step 4: Run test to verify it passes** — → PASS（含 M2 既有测试全绿，Review Focus #5）

- [ ] **Step 5: Commit** — `git add -A && git commit -m "fix: close update-update config version race and backlog test hardening"`

### Task 8: README 更新 + 收尾

**Files:**
- Modify: `README.md`（特性矩阵 M7 行（运营概览、报告导出、demo 模式）；接入指南增「报告导出」（report.export 形状、CSV 列头、注入安全说明）；「demo 模式」节（DEMO_MODE 开启方式、演示账号、重置节奏、受限操作清单、种子场景描述）；限制节更新（update↔update 竞态关闭、剩余 backlog 明示））

- [ ] **Step 1: Verify locally** — `pnpm -r test` 全绿；`pnpm --filter web build` PASS；`pnpm --filter worker exec wrangler deploy --dry-run` 无错误（含 [env.demo] 环境校验）。

- [ ] **Step 2: Write README sections** — 按上表。

- [ ] **Step 3: Commit** — `git add -A && git commit -m "docs: readme m7 sections for ops reporting, export, demo mode"`

## Self-Review 记录

- Spec 覆盖：M7 三块逐项 → Task 1/3（运营报表）、2/3（导出）、4/5/6（demo 模式）、7（打磨）全覆盖；设计文档 line 20「配置导出」三种用法已在 M2 交付（assignment.config + bucketing-spec），M7 导出特指报告导出（无重复）。
- 类型一致性：ops.summary/report.export 形状钉死在 Global Constraints；demo_guarded 错误码与 QJ 先例一致；DEMO_RESET_CRON 与 QJ 同时刻（03:17 UTC）便于运维心智一致。
- Review Focus 五条均映射到对应任务的测试步骤。
- 裁决记录（计划内）：demo 演示账号不拦 start/pause/conclude（演示核心流程必须可走通，破坏性操作才拦——QJ 同款取舍）；events_today 口径明示近似（rollups 当日和，非精确去重计数）；种子数据用确定性伪随机（重置后可复现，测试可断言）；重置 Cron 与 QJ demo 同刻（03:17 UTC，运维一致）。
- 已知留白（builder 决策）：运营概览是否入首页替换（v1 独立 /overview 路由，nav 增量）；CSV meta 行的具体格式（注释行以 `#` 前缀）；demo 实例是否实际部署（本里程碑只交付能力，部署由用户决定）。
