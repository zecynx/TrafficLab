# M5 姐妹项目联动 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付 TrafficLab 与两个姐妹项目的联动：QueryJudge 逐版本相关性测评（编排建轮次 → 状态同步 → NDCG 对比进实验报告）+ CaseLoop 合同降级联动（凭据配置可用、逐版本 badcase 对比按 spike 结论降级隐藏、缺口记入对方 backlog）。

**Architecture:** Link 凭据配置（endpoint + token，AES-256-GCM fail-closed 加密落库、输出恒脱敏）复用 QueryJudge M6 模式。QJ 编排以「共享查询集 + 逐变体结果集」为数据契约（业务系统本地产出各变体结果，TrafficLab 编排轮次），qjRounds 追踪表 + Cron 30min 状态同步。SB 按 spike B 结论合同降级：无 variant 标签字段则对比区块隐藏并明示原因。

**Tech Stack:** 同 M1–M4；新增 Web Crypto AES-256-GCM；QJ HTTP client（Bearer + 10s 超时 + 错误脱敏）。

**Spec:** `docs/2026-12-05-traffic-lab-design.md`（M5 范围：姐妹项目联动）；Spikes: `docs/spikes/2026-12-06-spike-a-queryjudge-driveability.md`（全流程 API 面无缺口，llm_panel 完结需真实 provider）、`docs/spikes/2026-12-06-spike-b-caseloop-integration.md`（Case 无 variant 标签，按合同降级）

## Global Constraints

- M1–M4 全部约束沿用。
- **凭据安全（钉死）**：link token AES-256-GCM 加密落库（格式 `enc:v1:<base64(iv)>:<base64(ct+tag)>`，主密钥 `CREDENTIAL_KEY` secret）；**fail-closed**：CREDENTIAL_KEY 未配置时带凭据写入 `503 encryption_not_configured`；API 输出恒脱敏 `••••`（连密文不出 Worker）；PATCH 省略/置空保留旧密文、提供新值重加密（单向门：已存 token 不可清除只能覆盖）；解密只在内存，明文不落库/日志/错误消息。`.dev.vars.example` 增补 CREDENTIAL_KEY 占位。
- **QJ 数据契约（钉死，spike 实测）**：查询导入 `{format:"csv", content}`（CSV 头 `text,category,query_type,frequency`）；结果导入 `{format:"csv", content}`（CSV 头 `query,product_id,title,category,image_url,price,rank,attrs`）；轮次创建 `{name, judging:{mode:"llm_panel", llm_config_ids:[两个 enabled config]}}`；启动 POST /api/rounds/:id/start；进度 GET /api/rounds/:id/progress（含 `llm:{total,pending,success,failed}`）；指标 GET /api/rounds/:id/metrics（overall ndcg/precision/mrr @k + by_category）。信封 `{projects|rounds|configs:[...]}`、`{round:{...}}`。
- **编排幂等（钉死）**：link.qjLaunch 对已有非终态（creating/rating）追踪行的实验 → `409 launch_in_progress`；launch 创建 round 失败即清理已建轮次标记 failed（不半截）；追踪行唯一键 (experiment_id, variant_key, batch)。
- **同步自愈（钉死）**：qj-sync 对不可达/被删轮次标记 `failed`（附错误摘要）而非楔死；连续失败重试下轮周期。
- **SB 合同降级（钉死，spike B 结论）**：sb link 的 endpoint+token+test 可用；「逐版本 badcase 对比」区块在 report.get 与 UI 统一输出 `{ enabled: false, reason: "caseloop_pending_variant_tag" }` 隐藏语义，待 CaseLoop 补齐 variant 字段后启用。缺口已记录于 `docs/spikes/*` 与本计划，执行时写入 CaseLoop `docs/backlog.md`。
- **llm_panel 前置提示（spike A 结论）**：文档明示轮次完结需要 QJ 实例配置了真实可用的 LLM provider（demo 装饰 config 不可完结），否则轮次停在 rating，用户可用 fallback 人工完结。
- 角色权限：link 写 `[tenant_admin]`，读 `[tenant_admin, experimenter]`；experiment.qj.configure/sb.configure `[tenant_admin, experimenter]`；link.qjLaunch `[tenant_admin, experimenter]`。

## Review Focus

1. **凭据安全**：fail-closed、恒脱敏、内存解密、错误消息不泄 token → Task 1/2 测试。
2. **launch 幂等**：重复 launch → 409、失败清理不半截 → Task 4 测试。
3. **数据契约错误面**：QJ import 返回 unmatched/invalid 必须透传可见 → Task 3/4 测试。
4. **同步自愈**：QJ 不可达/轮次被删 → 追踪行 failed 不楔死 → Task 5 测试。
5. **降级一致**：sb 区块在 report.get 与 UI 的隐藏语义一致 → Task 6/8。

---

### Task 1: 凭据加密基元 + linkConfigs schema + 迁移

**Files:**
- Create: `packages/worker/src/crypto/credential.ts`
- Modify: `packages/worker/src/db/schema.ts`（追加 linkConfigs）、`packages/worker/drizzle/0008_*.sql`（生成）、`packages/worker/wrangler.toml`（注释 CREDENTIAL_KEY）、`packages/worker/.dev.vars.example`（增补）
- Test: `packages/worker/test/credential.test.ts`

**Interfaces:**
- Produces: `encryptCredential(key: string, plaintext: string): Promise<string>`（`enc:v1:<b64(iv)>:<b64(ct+tag)>`）、`decryptCredential(key: string, ciphertext: string): Promise<string>`、`isEncrypted(value: string): boolean`、`class CredentialKeyMissingError`（→ 503 encryption_not_configured）；`linkConfigs`（id, tenantId, type enum(queryjudge,caseloop), name(1..64), endpoint, tokenCiphertext nullable, createdAt）。
- Consumes: M1 schema 模式。

- [ ] **Step 1: Write the failing test**

`test/credential.test.ts`：encrypt/decrypt roundtrip；同明文两次加密密文不同（随机 iv）；错误 key 解密抛错；isEncrypted 判定；CREDENTIAL_KEY 缺失 → CredentialKeyMissingError；schema：unique 无重复约束外字段 roundtrip、nullable tokenCiphertext。

- [ ] **Step 2: Run test to verify it fails** — `pnpm --filter worker test test/credential.test.ts` → FAIL

- [ ] **Step 3: Implement** — Web Crypto AES-256-GCM（96-bit iv，key 为 CREDENTIAL_KEY hex/base64 解码的 32 字节）；schema 追加 + drizzle-kit generate（只含 link_configs）。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: credential encryption primitives and link configs table"`

### Task 2: link.create/list/get/test/delete 动作

**Files:**
- Create: `packages/worker/src/actions/link.ts`
- Modify: `packages/worker/src/actions/index.ts`（注册）
- Test: `packages/worker/test/links.test.ts`

**Interfaces:**
- Produces（写 `[tenant_admin]`、读 `[tenant_admin, experimenter]`、entity `"link"`）：
  - `link.create`：input `{ type: "queryjudge"|"caseloop", name(1..64), endpoint(url), token?: string(1..) }` → `{ id, type, name, endpoint, has_token: boolean }`；CREDENTIAL_KEY 缺失且带 token → `503 encryption_not_configured`（fail-closed）。
  - `link.list`：input `{}` → 数组（**恒脱敏**：无 token/密文字段，仅 `has_token`）。
  - `link.get`：input `{ id }` → 同脱敏单对象；跨租户 → 404。
  - `link.update`：input `{ id, name?, endpoint?, token?: string | null }` → `{ ok: true }`（省略/置空保留旧密文、新值重加密）。
  - `link.delete`：input `{ id }` → `{ ok: true }`；被实验联动配置引用 → `409 link_in_use`。
  - `link.test`：input `{ id }` → `{ ok: true, status: number } | { ok: false, error: { code, message } }`（均 HTTP 200；用解密后 token 调 `GET {endpoint}/api/auth/me`（Bearer），网络失败/401/其他状态分类映射；**错误消息已脱敏**）。
  - 内部供 Task 3+ 使用：`resolveLinkToken(db, linkId): Promise<string | null>`（内存解密，明文不出 Worker）。
- Consumes: Task 1 crypto/linkConfigs、M1 命令层。

- [ ] **Step 1: Write the failing test**

`test/links.test.ts`：create/list/get 输出无 token 字段且 has_token 正确；CREDENTIAL_KEY 缺失带 token → 503；update 省略 token 保留（再次 test 解密一致）、新值重加密；delete 引用中 409；test 端点三类结果（vi.stubGlobal fetch：200 ok / 401 / 网络错误）；错误消息不含 token 明文。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — defineAction 六个动作并注册。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: link crud actions with fail-closed credential handling"`

### Task 3: QJ API client + 实验联动配置

**Files:**
- Create: `packages/worker/src/links/qj-client.ts`
- Modify: `packages/worker/src/db/schema.ts`（追加 experimentLinks、variantQjData）、`packages/worker/drizzle/0008_*.sql`（与 T1 合并批次或顺延）
- Create: `packages/worker/src/actions/experiment-link.ts`（experiment.qj.configure、experiment.sb.configure）
- Test: `packages/worker/test/experiment-link.test.ts`

**Interfaces:**
- Produces:
  - `qjClient(endpoint: string, token: string)`：`get(path)`/`post(path, body)`（Bearer + 10s AbortController；错误分类 `network_error|http_error|invalid_json`，**消息不含 token**）；类型 `QjRound`、`QjProgress`、`QjMetrics`（spike 实测信封：`{round:{...}}`、progress `{status,total,pending,llm:{...}}`、metrics `{overall:{ndcg:{"10":number}}})。
  - `experimentLinks`（experimentId PK, qjEnabled bool default false, qjQueriesCsv text nullable, sbEnabled bool default false）、`variantQjData`（experimentId+variantKey PK, resultsCsv text）。
  - `experiment.qj.configure`（permission `[tenant_admin, experimenter]`）：input `{ experiment_id, enabled: boolean, queries_csv?: string(1..), variant_data?: [{ variant_key, results_csv }] }` → `{ ok: true }`（enabled=true 时 queries_csv 与每个 variant 的 results_csv 必填校验；variant_key 必须属于本实验）。
  - `experiment.sb.configure`：input `{ experiment_id, enabled: boolean }` → `{ ok: true }`。
- Consumes: Task 1/2、M2 experiments/variants。

- [ ] **Step 1: Write the failing test**

`test/experiment-link.test.ts`：configure 保存与重读；enabled=true 缺 queries_csv → 400、variant_data 缺变体行 → 400、variant_key 不属于本实验 → 400；sb.configure 往返；qjClient 三类错误映射（stub fetch）且不泄 token。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — client + 两个动作 + schema。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: qj client and experiment link configuration"`

### Task 4: link.qjLaunch 编排动作 + qjRounds 追踪表

**Files:**
- Modify: `packages/worker/src/db/schema.ts`（追加 qjRounds）
- Create: `packages/worker/src/links/orchestrate.ts`
- Modify: `packages/worker/src/actions/experiment-link.ts`（追加 link.qjLaunch）
- Test: `packages/worker/test/qj-launch.test.ts`

**Interfaces:**
- Produces: `qjRounds`（id, experimentId FK, variantKey, batch int, qjRoundId, qjProjectId, status enum(creating,rating,done,failed), metrics json nullable, error nullable, createdAt；unique(experimentId, variantKey, batch)）。
  - `link.qjLaunch`（permission `[tenant_admin, experimenter]`）：input `{ experiment_id }` → `{ batch: number, rounds: [{ variant_key, round_id, status }] }`。守卫：experiment running|paused、qjEnabled=true、link 存在且 has_token、每个 variant 有 results_csv、**已有非终态追踪行 → `409 launch_in_progress`**；batch = max(batch)+1；逐变体：建 round（name = `{experiment.name} · <variant_key> · batch <n>`）→ 导共享 queries → 导该变体 results → start → 写追踪行（status=creating 即入 rating 由同步确认）；**单变体失败即该变体标记 failed 且继续其余**（错误摘要落行）；QJ import 返回的 unmatched/invalid 透传进错误摘要（Review Focus #3）。
- Consumes: Task 1/2/3。

- [ ] **Step 1: Write the failing test**

`test/qj-launch.test.ts`（stub fetch 模拟 QJ API）：完整 launch → 两变体各建轮次 + 追踪行 batch=1；重复 launch → 409；单变体结果导入失败 → 该变体 failed、其余成功；guard：非 running/paused → 409、未配置 → 409；unmatched_queries 透传进错误摘要。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — orchestrate.ts + 动作注册。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: qj launch orchestration with round tracking"`

### Task 5: Cron qj-sync 状态同步 + metrics 拉取

**Files:**
- Create: `packages/worker/src/cron/qj-sync.ts`
- Modify: `packages/worker/src/index.ts`（scheduled 接线）、`packages/worker/wrangler.toml`（triggers 追加 `"23,53 * * * *"`）
- Test: `packages/worker/test/qj-sync.test.ts`

**Interfaces:**
- Produces：`handleQjSync(env): Promise<void>`：对所有 status ∈ (creating, rating) 的追踪行——GET progress：done → 拉 metrics 落行（status=done）+ rating 保持；progress 404 → `failed`（轮次被删）；网络错误 → 本轮跳过（下轮重试，**连续错误摘要落 error 字段**）；QJ 不可达的整体故障 → 整轮跳过日志（Review Focus #4）。
- Consumes: Task 2 resolveLinkToken、Task 3 qjClient、Task 4 qjRounds。

- [ ] **Step 1: Write the failing test**

`test/qj-sync.test.ts`（stub fetch 按轮次 id 分支）：rating → done 且 metrics 落行；progress 404 → failed；网络错误 → 行保持 rating、error 落摘要；两批并发行各自独立。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — qj-sync.ts + 接线。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: cron qj sync with metrics pull and self-healing"`

### Task 6: report.get 扩展（qj 区块 + sb 降级区块）

**Files:**
- Modify: `packages/worker/src/reports/compute.ts`、`packages/worker/src/actions/report.ts`
- Test: `packages/worker/test/report-links.test.ts`

**Interfaces:**
- Produces: report.get 响应增两个可选区块：
  - `qj: { enabled: boolean; batch?: number; variants: [{ variant_key, round_status: "creating"|"rating"|"done"|"failed", ndcg: { "10": number | null }, error: string | null }] } | null`（qjEnabled=false → null）。
  - `sb: { enabled: false, reason: "caseloop_pending_variant_tag" }`（sbEnabled=true 时也按合同降级——CaseLoop 缺 variant 字段（spike B 结论）；sbEnabled=false → null）。
- Consumes: Task 4/5、M4 report.get。

- [ ] **Step 1: Write the failing test**

`test/report-links.test.ts`：qjEnabled + 追踪行（一 done 一 rating）→ qj 区块逐变体状态与 NDCG@10 正确；qjEnabled=false → qj=null；sbEnabled=true → sb 降级块 reason 正确；sbEnabled=false → sb=null；report.get 既有字段不受影响。

- [ ] **Step 2: Run test to verify it fails** — → FAIL

- [ ] **Step 3: Implement** — compute.ts 扩展 + report.get 组装。

- [ ] **Step 4: Run test to verify it passes** — → PASS

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: report get qj section and sb contract-degraded block"`

### Task 7: CaseLoop backlog 缺口记录

**Files:**
- Create（外部仓库）：`/Users/blacexo/Vibe Coding Projects/CaseLoop/docs/backlog.md`

**Interfaces:**
- 无代码产出；一次性文档提交。**工作区外副作用**：用户另一仓库，设计文档既定授权「缺口记入对方 backlog」，完成后在 M5 汇总中明示。

- [ ] **Step 1: Write backlog entry** — 内容：cases 增 `variant_id`/`variant_key` 标签字段（webhook/上报可携带）+ `case.list` 增 variant 过滤 + 按 variant 的计数/严重度聚合端点（TrafficLab M5 spike B 缺口，引用 `../TrafficLab/docs/spikes/2026-12-06-spike-b-caseloop-integration.md`）。

- [ ] **Step 2: Commit** — CaseLoop 仓库 `git add docs/backlog.md && git commit -m "docs: backlog variant tagging gap for trafficlab integration"`（不推送，推送与否留给用户决定）。

### Task 8: Web：links 设置页 + 实验详情联动区块

**Files:**
- Create: `packages/web/src/pages/LinksPage.vue`
- Modify: `packages/web/src/pages/ExperimentDetailPage.vue`（增联动区块）、`packages/web/src/router.ts`（`/links`）、`AppLayout.vue`、`zh-CN.ts`

**Interfaces:**
- Produces: LinksPage `/links`：link 列表（type/name/endpoint/has_token）、创建对话框（type 下拉 + endpoint + token 一次性输入）、test 按钮（结果展示 ok/error code）、删除；ExperimentDetailPage 联动区：qj 配置（enable 勾选、queries CSV textarea、逐变体 results CSV 编辑器）+ launch 按钮（launch_in_progress 提示）+ 轮次状态 chips（creating/rating/done/failed）+ NDCG@10 逐变体对比表；sb 降级块（原因文案）。
- Consumes: Task 2/3/4/6、M4 web 模式。

- [ ] **Step 1: Implement** — 按既有页面模式；全部 t()；viewer 只读。

- [ ] **Step 2: Verify** — `pnpm --filter web build` PASS + `pnpm -r test` PASS

- [ ] **Step 3: Commit** — `git add -A && git commit -m "feat: links settings page and experiment link section"`

### Task 9: README 更新 + 收尾

**Files:**
- Modify: `README.md`（特性矩阵加姐妹联动行；接入指南加「QueryJudge 联动」（link 配置、数据契约：共享 queries CSV 头 `text,category,query_type,frequency` 与逐变体 results CSV 头 `query,product_id,title,category,image_url,price,rank,attrs`、llm_panel 前置提示（spike A）、编排语义（batch、launch_in_progress、失败标记）、轮次完结与指标拉取）与「CaseLoop 联动」（当前合同降级状态、spike B 结论链接、启用条件）；部署节加 `wrangler secret put CREDENTIAL_KEY` 与 `.dev.vars` 说明；spike 文档链接）

- [ ] **Step 1: Verify locally** — `pnpm -r test` 全绿；`pnpm --filter web build` PASS；`pnpm --filter worker exec wrangler deploy --dry-run` 无错误。

- [ ] **Step 2: Write README sections** — 按上表。

- [ ] **Step 3: Commit** — `git add -A && git commit -m "docs: readme m5 sections for sister project links"`

## Self-Review 记录

- Spec 覆盖：M5 范围逐项 → Task 2（连接器模式）、3/4（QJ 编排：建轮次/导数据/启动/追踪）、5（状态同步+指标拉取）、6（report 联动区块）、6/7（SB 合同降级+缺口记录）、8（UI）、9（文档）全覆盖；两个 spike 的结论（QJ 无 API 缺口、SB 缺 variant 字段）已直接塑形任务边界。
- 类型一致性：QjRound/QjProgress/QjMetrics 信封形状按 spike 实测钉死；动作名 link.*/experiment.qj.configure/experiment.sb.configure/link.qjLaunch 全文一致；qjRounds 状态枚举与 report 区块复用一致。
- Review Focus 五条均映射到对应任务的测试步骤。
- 裁决记录（计划内）：SB 按 spike B 合同降级（不伪造 variant 关联）；launch 幂等语义（非终态追踪行 → 409）；QJ 侧轮次只标记不删除（无 delete-round API，文档化）；batch 递增语义（最新 batch 进 report）。
- 已知留白（builder 决策）：错误摘要的截取长度；NDCG 对比表展示的 k 值集合（v1 展示 @10）；CaseLoop backlog 提交后是否推送（留给用户）。
