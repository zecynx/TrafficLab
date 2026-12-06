# TrafficLab · 流量分发与 AB 实验平台 — 设计文档

日期：2026-12-05
状态：待批准

## 意图与 Why

搜索工具链三姐妹的第三块：QueryJudge（../RelevanceEvaluation）回答"整体好不好"（离线相关性测评），SearchBadcase（../SearchBadcase）回答"具体 case 修没修好"（badcase 闭环），TrafficLab 回答"流量怎么分、哪个版本更好"（流量分发 + AB 实验）。三者拼成"分发 → 评估 → 归因修复"的完整闭环。

定位是**一层简单的壳**。各厂内部实验基建成熟，正面硬拼没有胜算；本项目的价值锚点是**接入成本**——搜索/推荐团队几小时内接入自己的业务系统，实验上下文透传给两个姐妹项目，让"分流 → 出结论"不出系统。SearchBadcase 设计文档把流量分发列为非目标的理由（"需要嵌入线上分流链路"）正是本项目要解决的问题：把"嵌入"做到最薄。

产品的核心是**一份确定性分桶算法规范**：同一份规范三种用法——服务端 assignment API（最低门槛）、轻量 SDK（本地分桶、无运行时依赖）、纯配置导出（团队自己的分流器按规范实现）。规范文档化、版本化、附测试向量，保证三种用法口径永不漂移。

## 目标

1. **确定性分桶规范作为产品核心**：`hash(unit_id, experiment_id, salt) → bucket ∈ [0, 9999]`，变体占桶区间；规范文档化 + 测试向量，API / SDK / 自建分流器三处实现用同一套测试钉死一致性。
2. **三种接入形态**：
   - Assignment API：传 unit_id 列表批量返回变体与 payload（无状态、无需持久化，Worker 就近响应）；
   - 轻量 SDK（v1 提供 TypeScript，服务端/浏览器通用）：拉取配置后本地分桶，运行时零依赖；
   - 配置导出：区间表 + 算法规范 + 测试向量，用户自己的分流器按规范实现。
3. **轻量统计层内置**：事件上报 schema（曝光/点击/自定义转化）→ 日粒度预聚合 → uplift + 显著性检验 + SRM 检查 + guardrail 指标，输出"建议结论"。实验决策不出系统。
4. **姐妹项目联动**：实验上下文（experiment_id / variant_id）透传；可选触发 QueryJudge 逐版本测评并拉取指标、按版本对比 SearchBadcase 的 badcase；均沿用 QueryJudge M6 连接器模式（endpoint + token + test 端点），未配置时优雅降级。
5. **Agent 一等公民**：动作注册表架构（同 SearchBadcase 方案 C），MCP 工具自动生成；人类 UI 与 Agent 能力对等由结构保证。
6. **通用产品**：任何搜索/推荐团队自部署即可接入；用户身份体系不做假设，壳只接受外部传入的 unit_id。

## 非目标

- 不做完整实验分析平台：多维下钻、实时大盘、CUPED / Bayesian 等高级统计方法进 backlog，不在 v1。
- 不做 feature flag 的全生命周期管理：payload 下发是实验配置的副产品，不替代专业 flag 平台。
- 不替代 QueryJudge / SearchBadcase 的能力；三者 API 互通、松耦合，未配置联动时各自独立可用。
- 不做用户身份解析 / ID 体系：unit_id 由接入方保证质量，壳只约定其字符串语义。
- v1 不做多语言 SDK：只出 TypeScript，其他语言按规范自实现（测试向量保证可实现性）。

## 反目标（即使"能用"也算失败）

- **分流口径漂移**：三种用法对同一 unit_id 分出不同桶，即失败。一份规范 + 测试向量 + 跨实现一致性测试从结构上保证。
- **事件上报成为强依赖**：不接事件时实验仍应可用（分流、payload 下发、人工结论），统计层降级为空状态而非报错。
- **与某家公司内部基建强耦合**：换一个团队接入需要改源码，即失败。
- **Agent 能力做成外挂**：人类 UI 能做的 Agent 做不到（或行为不一致），即失败。

## 约束

- 技术栈复用姐妹项目已验证的模式（详见 ../RelevanceEvaluation/README.md）：
  - pnpm monorepo，Node ≥ 20，pnpm 10；`packages/worker`（Cloudflare Workers + Hono，D1 via Drizzle ORM，KV 会话，Queues 异步，Cron 定时，zod 校验）、`packages/web`（Vue 3 + Vite + Pinia + vue-i18n 中文优先，深色"AI-first"自研组件层风格，参考 QueryJudge v2 的 src/ui 与 SearchBadcase，独立实现不做依赖共享）、`packages/mcp`（stdio MCP server）、`packages/sdk`（TypeScript 分桶 SDK，npm 发布）。
  - 凭据安全：联动 QueryJudge / SearchBadcase 的 token AES-256-GCM 加密落库，fail-closed（沿用 QueryJudge M6 模式，`CREDENTIAL_KEY` 未配置时带凭据写入 503）。
- 租户模型：多租户，tenant_id 行级隔离 + 租户中间件 + 首个用户自动成为 tenant_admin（沿用姐妹项目模式）。
- 许可证：AGPL v3。
- 全程 Agent 驱动开发：参考 ../RelevanceEvaluation/docs/superpowers/model-strategy.md 的两模型策略与 superpowers SDD 流程。

## 方案（Approaches）

三个维度的取舍，均已确认：

- **分流边界**：A 纯服务端 assignment API（集成最快但引入运行时依赖，违背嵌入链路最忌讳的点）；B 纯配置下发（最薄但接入门槛最高，口径易漂移）；**C 混合：确定性算法 + 三种用法（选定）**——一份规范三处复用，深浅接入都覆盖，壳最薄。
- **分析层深度**：**轻量统计层内置（选定）**——事件 schema + 预聚合 + 显著性检验 + guardrail，建议结论不出系统；纯出口（用户手动拼结论，卖点打折）与完整分析平台（违背壳定位）均排除。
- **构建方式**：**动作注册表（选定，同 SearchBadcase 方案 C）**——动作 `{ name, input(zod), handler, permission, audit }` 集中在注册表，Web 路由为薄封装，MCP 工具从注册表生成；三项目架构一致，Agent 对等由结构保证。QueryJudge 的经典 route/service 分层在这里没有优势。

## 领域模型（核心设计）

### 命令层

与 SearchBadcase 方案 C 同构：所有领域操作定义为动作，集中在动作注册表；任何状态变更必须经动作层 dispatch，禁止 UI/路由层直接写库；动作层统一权限、校验、审计（actor 为人类用户或 Agent token）；MCP server 从注册表自动生成工具。

### 分桶规范（产品的心脏）

- **两级分配**（builder 检查修订，我的决定）：
  - **第一级·实验互斥**：`bucket = hash(unit_id + ":" + layer_id + ":" + salt) mod 10000`，**salt 为 layer 级属性**（建层时随机生成；互斥要求同层实验共享同一桶空间，实验级 salt 会破坏"一个桶决定归属"的结构语义——M2 计划裁决修订）。改 layer salt 全层重洗（文档化、低频操作）。分层（Layer）是一等实体——用户先建层（如 UI / 排序 / 召回），再在层内建实验。同一层内各实验持有互不重叠的桶区间（即实验声明占用的该层流量份额），一个 unit 的桶至多落入一个实验的区间——**同层多实验并行的互斥由区间不重叠结构性保证**，不靠调度约束；未被任何实验覆盖的桶 = 正常流量（不在任何实验中），层的区间无需占满。不同 layer 各自独立哈希空间（正交，可叠加：一个 unit 在 UI 层和排序层各有独立身份）。
  - **第二级·分组分配**：分组（变体）区间是所属实验区间内部的子区间（分组份额相对实验区间归一化）。组间调比只调整实验自身区间内的子区间边界——桶迁移不波及其他实验。
- **放量语义**：两类调整分离——实验级放量 = 调整实验在层中的区间占比（影响 unit 在实验间的归属，区间扩张从未分配的层空间或按用户确认从邻居实验划入）；组间调比 = 调整实验区间内部子区间。v1 接受区间变化导致的桶迁移并在文档明示；一致性保持分配（churn 最小化）进 backlog。
- **未分配桶**：实验区间内部未被变体覆盖的桶按实验配置 `unallocated: control`（默认）| `none` 处置——`control` 即并入对照组，`none` 即"不在实验中"（不下发任何变体）。
- **哈希函数**：选型留给 builder，约束不变：主流语言（TS/Java/Go/Python）均有成熟实现或可用标准库简单实现（倾向 SHA-256 截断方案，避免 murmur/xxhash 的实现差异坑）；规范发布附**跨语言测试向量**（约 100 组 unit_id + layer_id → bucket 对），SDK、assignment API、文档三方共用。
- **无状态**：分桶是纯函数，不落库；assignment API 不产生副作用，曝光记录走事件上报、与分桶解耦。
- **配置版本**：每次变更（变体、区间、状态、layer salt、layer 归属）config_version + 1；assignment 响应与 SDK 配置包均携带版本号（响应含桶号，便于 Playground 调试），事件上报建议携带 config_version。版本历史记录每次变更的精确时间戳，供报告解读时对照（版本切片语义见 Report 实体）。

### 实体

- **Layer（分层）**：一等实体（用户确认的领域顺序：先建层 → 层内建实验 → 实验内分组）。名称（如 UI / 排序 / 召回）、说明；持有 10000 桶空间；同层实验区间互不重叠、区间和 ≤ 10000；层删除需层内**零实验**（任何状态，M2 Task 4 评审裁决修订——杜绝隐藏级联）；archived 实验保留历史，仅可经显式 `experiment.delete` 删除（级联其 variants/config_versions，审计含 experiment id）。
- **Experiment**：id、名称、所属 layer、占用该层流量比例（决定桶区间大小）、状态机（`draft → running → paused → concluded → archived`，paused ↔ running 可往返）、分组集、config_version、负责人、guardrail 配置、最终决策（`rollout <variant>` / `rollback` / `extend` + 理由，concluded 时必填）。concluded 是终态动作，默认必须人类执行（信任策略可放宽）。（salt 随 M2 裁决移至 Layer 实体。）
- **Variant**：key、名称、payload（JSON，下发给调用方的配置，如搜索参数）、桶子区间、`is_control` 标志位（每实验恰好一个对照组，builder 检查修订——uplift / 显著性 / SRM 的基准由此明确，不依赖隐式约定）。payload 校验为合法 JSON，内容语义由接入方自定。
- **MetricDefinition**：名称、事件映射、方向（higher_better / lower_better）、is_guardrail。三种聚合口径（builder 检查修订，我的决定）：
  - `rate`：分子 = 本指标 event_name 计数，分母 = `denominator_event` 计数（默认 `exposure`，可配置为任一约定事件）；
  - `count`：event_name 计数本身（人均值 = count / 曝光计数——M3 计划裁决：v1 分母用曝光事件计数近似「曝光 unit 数」，同一 unit 多次曝光会重复计数，distinct-unit 精确口径进 backlog，文档明示）；
  - `mean`：对事件的数值取平均，数值取 `value_path`（默认 `props.value`，可配置 props 内路径），非数值事件行忽略；**方差累加**：rollups 增 `sum_squares` 累加器（数值行同时累加 x²，供 Welch t 计算样本方差，M4 Task 5 评审裁决修订——原 schema 只存 sum/count 致 mean 显著性不可算，为计划缺陷）。
  指标挂实验级（主指标恰好一个）+ 项目级可复用。
- **EventIngestion**：`POST /api/events` 批量接收 `{unit_id, experiment_id, variant_id?, config_version?, event_id?, event_name, ts, props}`，先进 Queue，消费者按日聚合进 rollup 表。归属与口径（builder 检查修订，我的决定）：
  - `variant_id` 语义 = assignment API/SDK 返回的 variant **key**（M3 计划裁决：字段名沿用 variant_id，内容为变体 key）；缺省或携带值与本实验变体不匹配时，消费者按分桶规范对该 unit 现算归属（确定性规范保证与 SDK/API 口径一致，现算基于当前 live 配置——config_version 漂移的归属偏差文档明示）；建议上报方始终携带 variant_id 与 config_version（SDK 自动填充）。
  - `event_id` 可选去重：携带时消费端按 event_id 去重（窗口内幂等）；不携带时接受 at-least-once 重投的极小概率双计（文档明示）。
  - **原始事件不落库**（D1 规模约束），可选配置 webhook 转发原始流给外部数仓。
  - **聚合回传端点**：接入方自行从日志计算后回传，必须带 `batch_id`；rollup 行键含 `source`（`ingest` / `backfill:<batch_id>`），同 batch_id 重发为**覆盖写**（幂等），报告对各 source 求和——重算重发不双计（builder 检查修订，我的决定）。
  - 事件端点仍经动作注册表（统一校验与权限），但动作声明 `audit: "summary"`——只写汇总审计（批次计数），不逐批写明细，避免高频写撑爆审计表（builder 检查修订，我的决定）。
- **Report**：按 experiment × variant × metric × day × source 粒度 rollup 实时计算——uplift（相对/绝对）、显著性（rate/count 类用双侧 z 检验、mean 类用 Welch t 检验，基准均为 `is_control` 变体）、SRM 检查（卡方检验：观测分流比例 vs 期望比例，期望按有效份额——变体子区间加未分配桶归宿——归一化计算）、guardrail 越线告警、**建议结论**（"变体 B 主指标显著提升且 guardrail 无异常，建议放量"——建议而非自动动作）。版本语义（builder 检查修订，我的决定）：rollup 键**不含** config_version（不做逐版本切片，避免基数翻倍）；报告标注区间内活跃的版本号，版本历史带精确时间戳供人工对照解读——这是 v1 的明示限制。日边界固定 **UTC**（v1 不做租户时区，进 backlog；前端展示按本地时区仅影响展示层，不影响分桶口径）。
- **Link（姐妹项目连接器）**：QueryJudgeLink / SearchBadcaseLink 各一份项目级配置（endpoint + token，AES-256-GCM、test 端点、响应恒脱敏，沿用 QueryJudge M6 模式）。实验级开关：
  - QueryJudge：对实验各变体发起一轮相关性测评（复用其轮次 API），轮次完结后拉指标进实验报告对比；未配置时该区块降级隐藏。
  - SearchBadcase：按 variant_id 过滤拉取 badcase 计数/严重度对比；未配置时降级隐藏。
- **User / Token / Audit**：沿用姐妹项目——KV session、argon2id、Bearer API token（继承角色、上限 20、管理端点仅 session）、全动作审计日志。角色简化为三档（我的决定，同 SearchBadcase）：tenant_admin / experimenter（创建与操作实验）/ viewer（只读）。

### Agent 的实现方式

- **系统 Agent**（Worker 内 Queue/Cron 驱动）：统计报告刷新（Cron 定时重算 + 事件消费触发）、SRM 告警、guardrail 越线告警（默认仅告警；自动 pause 为信任策略可选项）。
- **外部 Agent**：全部能力经 MCP 暴露——建实验、调流量、查报告、拉取待决实验列表、记录结论。Agent 可作为"远程实验操作员"参与。
- **信任策略**（逐动作布尔配置，不做通用策略引擎）：默认自动执行 {report_refresh、assignment、srm_check}；默认必须人类 {conclude（决策）、rollout/pause 等状态变更}。默认值即配置，可逐动作修改。`trust.set` 自身默认 `confirm`：token 默认不能修改信任策略，需先由人类（cookie 会话）将 `trust.set` 放宽为 `auto`。

### Web UI（主要页面）

- 实验列表：按状态分组的看板视角（draft / running / paused / concluded）。
- 实验详情：变体卡（payload 编辑器 + 区间滑杆）、配置版本历史、报告区（uplift 曲线、显著性、SRM/guardrail 告警条、建议结论卡）、决策记录、联动区块（QueryJudge 指标对比 / SearchBadcase badcase 对比，未配置时隐藏）。
- **分流 Playground**（差异化亮点）：粘贴 unit_id 实时显示桶号与变体，用于接入调试与口径验证。
- 分层管理页（层列表、层内实验的流量占比分布条、剩余空间可视）、指标库页。
- 设置页：连接器、token、成员、信任策略。

## 里程碑草图（顺序供计划阶段细化）

M1 脚手架 + 动作注册表骨架 + 认证/token + 审计 + 租户；M2 分桶规范（算法 + 测试向量）+ assignment API + TS SDK + 实验/变体 CRUD + layer + Playground + **MCP 生成管线骨架**（随首批动作落地，尽早验证"注册表 → MCP tool"生成机制）；M3 事件上报 + Queue 聚合 + 指标定义；M4 统计报告（显著性/SRM/guardrail/建议结论）+ 决策流 + Cron 刷新；M5 姐妹项目联动（QueryJudge 逐版本测评 + SearchBadcase 逐版本 badcase，各以一个小型 spike 验证对方 API 驱动全流程开始，缺口记入对方 backlog）；M6 MCP 工具全覆盖 + SDK 打磨 + 打磨；M7 运营报表/导出 + demo 模式（可选，参照 QueryJudge）+ 打磨。

## 事件规模与保留策略（我的决定）

原始事件不落库——Queue 消费后即聚合成日粒度 rollup（experiment × variant × metric × day × source），rollup 无限期保留（单行极小）。接入方需要原始流时配置 webhook 转发或自行从日志聚合回传。按预期规模（数十个并行实验、每日数十万事件）Queue + rollup 足够；D1 行数与行大小均无压力。

## 留给 Builder 的

- ~~产品显示名与品牌~~（已定：**TrafficLab**，用户确认；GitHub 仓库与本地目录同名 TrafficLab）。
- 哈希函数最终选型与测试向量发布格式（设计层约束：主流语言可实现、附约 100 组测试向量）。
- 动作层 REST 路由形态（动作风格 vs RESTful 映射）。
- UI 组件层具体取舍（参考姐妹项目风格，独立实现）。
- 建议结论的具体文案与阈值规则。
- 数据库 schema 细节、索引、迁移策略。
- 里程碑划分与每里程碑验收标准细化（计划阶段处理）。
