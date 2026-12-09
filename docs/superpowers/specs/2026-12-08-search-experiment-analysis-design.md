# TrafficLab · 搜索实验与实验分析优化 — 设计文档

日期：2026-12-08
状态：待批准
范围：长期方案；按能力依赖分阶段，不按工期/实现成本切分。首版实施计划覆盖 Phase 0–4；Phase 5 为可选后续，但保留实体与接口位。
关联文档：

- `docs/2026-12-05-traffic-lab-design.md`（TL 原始定位与 v1 非目标）
- `docs/2026-12-08-qj-architecture-parity-design.md`（QJ 边界与 M8/M9）
- `README.md` M1–M7 能力矩阵
- `docs/bucketing-spec.md`（分桶规范）

---

## 1. 意图与 Why

### 1.1 TL 今天能回答什么

TrafficLab 现在能回答的是**整体层面**的问题：

- 实验怎么分层、怎么分桶、怎么放量；
- 某个变体的主指标相对对照有没有显著 uplift；
- 整体 SRM 是否异常、guardrail 是否越线；
- QueryJudge 的 NDCG@10 是多少。

对应实现：

- 分桶与分配：`packages/worker/src/actions/assignment.ts`、`packages/worker/src/bucketing/`
- 事件与日聚合：`packages/worker/src/actions/event.ts`
- 报告与结论：`packages/worker/src/reports/compute.ts`、`reports/analyze.ts`
- QJ 联动：`packages/worker/src/links/orchestrate.ts`、`cron/qj-sync.ts`
- 报告 UI：`packages/web/src/pages/ExperimentDetailPage.vue`

它**不能**回答搜索团队真正关心的问题：

- 这个改动对头部词、长尾词、某个类目、某种意图分别如何？
- 线上指标变化，是否伴随相关性回退？
- 实验实际覆盖了哪些 query？触发率多少？结论能外推到哪些流量？
- 某个类目的收益，是不是被流量结构变化掩盖了？
- QJ 的离线结论和线上结论不一致时，应该信谁、下一步查什么？

### 1.2 搜索团队的决策现实

搜索实验有三个和普通 UI 实验不同的地方：

1. **query 是长尾、稀疏、异质的**。整体 uplift 可能由少数头部词驱动；长尾/类目/意图可能反向。
2. **实验影响面往往很小**。一个卡片、一个改写策略、一个类目专属排序，可能只影响千分之一到百分之一的 query。按大盘分流会被稀释，按 query 词表圈选更常见。
3. **线上业务指标和离线相关性不是同一条因果链**。线上 CTR/GMV 受价格、库存、促销、UI 影响；QJ 的 NDCG 是离线 LLM 判断。两者要互相解释，不能互相替代。

因此，搜索实验的分析不能停在“overall 显著/不显著”，而要能回答：

- **对谁有效**：query set / 类目 / 意图 / 频次分层 / 品牌词；
- **为什么有效**：相关性变化、结果集变化、badcase 变化、guardrail 变化；
- **结论能不能用**：覆盖了多少流量、触发率多少、切片是否预注册、是否多重比较、QJ 覆盖是否对齐。

### 1.3 为什么现在做

- M7 已完成，TL 的 CRUD、事件、报告、QJ link 已经稳定，下一步的自然瓶颈是**分析深度**，不是更多 CRUD。
- QJ spike A 已经确认轮次、进度、metrics 契约；QJ 的 `by_category` 已经在同步层落库，只是报告层没有用。
- demo 场景是电商搜索；搜索 pack 是第一个最值得做的 domain pack。
- 原始设计文档把“多维下钻 / CUPED / Bayesian”明确放进了 backlog；现在要**有意识地撤销这个非目标**，把它升级为正式能力。

### 1.4 核心判断

**同意“固定查询集 + QJ 相关性诊断”是搜索实验分析的组成部分，但要加两个限定：**

- 固定查询集（尤其头部词）适合做**高灵敏度探针、触发集、预注册分析集**，不适合单独作为上线决策的全部证据。头部收益可能掩盖长尾/类目回退；固定集会被过拟合。必须有随机/长尾对照集和整体 guardrail。
- QJ 相关性数据适合做**机制诊断 / 预注册 guardrail**，不是在线因果结论的替代品。它要能解释实验，前提是 **query set 对齐**：QJ 评的 query 必须是实验实际触发/覆盖的子集，否则只能做旁证。

---

## 2. 目标、非目标、反目标

### 2.1 目标

1. **通用维度化实验模型**：任何实验都能按预注册维度做 targeting、trigger、measurement、analysis。
2. **搜索 domain pack**：query set、类目、意图、频次分层、品牌词；query 级 assignment 模式；query 级 exposure/trigger。
3. **QJ 相关性桥**：导入/冻结 query set，逐变体发起 QJ 轮次，拉取 overall/by_category/by_intent，映射到 TL 切片，输出相关性诊断和可选 guardrail。
4. **统计严谨性**：预注册、power/MDE、序贯、CUPED、多重比较、per-slice SRM、triggered analysis、加权口径、cluster-robust SE。
5. **决策工作流**：建议结论 + 证据链；`investigate_relevance` 成为一等结论；决策记录可追溯。
6. **数据质量与治理**：覆盖率、taxonomy 漂移、QJ 同步健康、审计、导出、文档。
7. **向后兼容**：现有实验、报告、SDK、MCP、导出契约不回归；新能力 opt-in。

### 2.2 非目标

- 不做通用 BI/OLAP 平台；不提供任意 SQL 探索；不做实时流式大盘（rollup + Cron 的近实时足够）。
- 不替代 QJ 的 query library、round、judging、LLM config、search-source 领域。TL 只保存实验作用域的 query set 快照和相关性指标。
- 不做 feature flag 全生命周期；payload 仍是实验配置的副产品。
- 不做自动决策；建议结论 + 人类/信任策略决定。
- 不在核心阶段做 interleaving；它是 Phase 5 的可选高级搜索实验模式。
- 不改变既有确定性分桶规范和桶区间语义。
- 不强制事件接入；没有事件的实验仍可分流、下发 payload、人工结论，统计层降级为空状态。
- 不承诺所有切片亚秒级刷新；明确新鲜度 SLO。

### 2.3 反目标（即使“能用”也算失败）

- **维度爆炸**：每个维度一列、无上限高基数切片，撑爆 D1 或拖垮报告。
- **post-treatment 切片**：用 treatment 影响后的标签（点击后的商品类目、treatment 后的意图分类）做分析维度。
- **cherry-picking**：事后挑 query/切片，却当成 confirmatory 结论。
- **把 QJ 当 ground truth**：用离线 NDCG 替代在线因果结论，或未经预注册就自动回滚。
- **重复建设 QJ**：TL 变成第二个 query/judging 系统。
- **破坏旧契约**：`/api` 别名、SDK/MCP、报告导出 schema、既有测试回归。
- **虚假置信**：在样本不足的切片上展示 p 值；隐藏 SRM/覆盖率问题。
- **报告变慢**：切片查询扫原始事件，而不是走预聚合。

---

## 3. 核心原则

1. **三层分离**：圈选/触发（targeting/trigger）、分流（assignment）、分析（analysis）是三件事，不能混成一个“分桶维度”。
2. **先预注册，再分析**：confirmatory 结论必须来自 launch 前写好的 analysis plan；事后切片只能是 exploratory。
3. **trigger-aware**：只分析 treatment 真正能作用的请求；同时保留 all/eligible/assigned/triggered 四个口径。
4. **pre-treatment only**：所有用于 targeting 和 confirmatory slicing 的标签，必须是 treatment 前可确定的；treatment 后的标签只能当指标，不能当分层。
5. **通用核心 + domain pack**：核心拥有实验语义；搜索 pack 拥有 query set/类目/意图/QJ bridge；QJ 拥有 judgment。
6. **QJ 是 oracle，不是 truth**：QJ 提供相关性证据，不替代线上因果；不一致时进入 `investigate_relevance`，不是二选一。
7. **先数据质量，后统计**：SRM、覆盖率、taxonomy 漂移、QJ 同步健康不过关，不展示“显著”。
8. **可复现**：query set 版本、taxonomy 版本、analysis plan 版本、config version 全部随报告快照冻结。
9. **向后兼容**：新能力 additive；旧实验默认 legacy/exploratory，不被新规则阻塞。
10. **证据链**：每个结论都能下钻到切片、QJ 轮次、badcase、guardrail 和决策记录。

---

## 4. 方案取舍

| 方案 | 内容 | 取舍 | 结论 |
| --- | --- | --- | --- |
| A. 薄集成 | TL 只加通用 event prop 维度和 QJ 诊断卡片，不拥有 query set/category/intent 语义 | 快、不耦合；但做不了 query 级 targeting/trigger，QJ 对不齐 | 排除（满足不了搜索实验主路径） |
| B. 通用核心 + 搜索 pack | 核心保持通用（dimension / analysis plan / targeting / trigger / assignment unit），搜索作为可选 pack（query set/category/intent/taxonomy + QJ bridge） | 不复制 QJ；能支持 query 级实验；复杂度可控 | **选定** |
| C. 搜索原生 | TL 吸收 query/judging/query library，QJ 变可选 | 最强搜索产品；和现有 QJ 边界冲突，重复建设 | 排除（违反 QJ 边界与反目标） |

**选定 B 的理由**：TL 的定位是通用实验平台，QJ 是相关性评测的权威。B 让 TL 拥有“实验上下文 + 分析”，QJ 拥有“相关性 judgment”，两者通过 query set snapshot 对齐。A 太薄，C 会把两个系统做重。

---

## 5. 目标架构

### 5.0 实施基线（已定：A）

**决策（2026-12-09）：M9 先做，Phase 0 契约并行。**

- Phase 0 是契约/规范/测试向量工作，运行时无关，可立即开始，与 M9 并行。
- Phase 1+ 在 M9 完成后直接落在 `packages/core`；worker/server 只做适配。
- **不在当前 `packages/worker` 上实现搜索 pack**，避免 M9 时二次迁移、扩大 47 files / 432 tests 的回归基线。
- M9 的既有计划 `docs/superpowers/plans/2026-12-08-m9-core-server-decoupling.md` 作为前置，本设计不重复 M9 任务；本设计的实施计划从 Phase 0 开始，Phase 1 以 M9 完成为前置。
- 如果 M9 延期，Phase 0 仍可独立交付；搜索实现等待 M9，不做临时 worker 分支。

### 5.1 分层视图

```
Web / SDK / MCP
      │
      ▼
Actions（现有注册表：权限 / 校验 / 审计 / trust）
      │
      ├── Experiment domain
      │     ├─ targeting rules（圈选）
      │     ├─ trigger definition（触发）
      │     ├─ assignment unit（user/session/query/request）
      │     ├─ variants + payload
      │     └─ analysis plan（预注册）
      │
      ├── Measurement
      │     ├─ request context envelope
      │     ├─ dimension registry / dimension sets
      │     └─ rollup facts（overall + slices）
      │
      ├── Analysis
      │     ├─ overall
      │     ├─ confirmatory / exploratory slices
      │     ├─ triggered vs all
      │     ├─ statistics（CUPED/序贯/多重比较/…）
      │     └─ QJ relevance diagnostic / guardrail
      │
      └── Governance
            ├─ pre-registration / approval
            ├─ decision records
            ├─ data quality alerts
            └─ audit / export
      │
      ▼
D1（star schema + additive migrations）
      │
      ▼
QueryJudge（query library / judging / relevance oracle）
```

### 5.2 三层分离

| 层 | 回答的问题 | 输入 | 输出 | 不是 |
| --- | --- | --- | --- | --- |
| 圈选/触发 | 哪些请求“可能”进入实验？treatment 是否真的生效？ | query set、类目、意图、设备、市场、触发表达式 | eligible / triggered 标记与覆盖率 | 不是随机化 |
| 分流 | 谁进 A/B？ | unit_id + layer salt + 桶区间 | variant_key、config_version | 不是分析 |
| 分析 | 对谁有效、为什么？ | 指标、维度、预注册切片、QJ 数据 | uplift/CI/p、相关性诊断、结论 | 不是事后找显著 |

### 5.3 四个人群口径

所有搜索实验报告必须同时给出：

| 口径 | 定义 | 用途 |
| --- | --- | --- |
| eligible | 命中 targeting 的请求/单元 | 判断实验覆盖面 |
| assigned | 被哈希分入实验的 eligible 单元 | ITT 分析 |
| triggered | treatment 真正改变了结果的 assigned 单元 | triggered analysis、效果解释 |
| exposed | 实际看到 treatment 的单元 | 线上曝光/埋点校验 |

派生指标：`eligible_rate = eligible / context`、`assignment_rate = assigned / eligible`、`trigger_rate = triggered / assigned`、`coverage = triggered / target_population`。触发率低时，overall 效果会被稀释；报告必须显示并解释。

**分母来源与计数单位：**

- `context` 分母不能只来自实验事件（现有事件强制带 `experiment_id`，天然只覆盖实验流量）。Phase 2 要求接入方额外上报**采样的 request context 事件**（可 1%–10% 采样，不含原始 query 文本，按日/维度聚合），用于计算 `eligible_rate` 和 `coverage`。没有 context 事件时，覆盖率显示 `unknown`，不能显示 0。
- 计数单位跟随 assignment unit：
  - `user`：按 `user_id + day` 去重；
  - `session`：按 `session_id` 去重；
  - `query`：按 `query_hash + day` 去重；
  - `request`：按 `request_id` 去重。
- 事件数（event count）和单元数（unit count）必须分开展示；SRM 用单元数，不能把同一用户的多次曝光重复计为独立样本。
- `triggered` / `exposed` 由 exposure fact 上报，不靠 click 反推；触发定义必须是 pre-treatment 可判定。

### 5.4 通用核心实体（概念模型）

> 物理 schema、索引、迁移顺序留给计划阶段；这里钉死语义。

#### AnalysisDimension

- `key`：稳定标识（如 `query_set`、`category_l1`、`intent_type`、`frequency_bucket`、`device`）。
- `kind`：categorical / numeric_bucket / boolean / time_bucket。
- `source`：event_prop / request_context / unit_attribute / derived。
- `cardinality`：low / medium / high。
- `taxonomy_id` + `taxonomy_version`：可选，用于类目/意图/频次。
- `status`：active / deprecated。
- 约束：高基数维度（query）不直接进 rollup 的列；用 query_hash + 预聚合/采样。

#### DimensionSet

- 一次请求/一个 rollup 事实对应的维度取值元组。
- 规范化 JSON + 稳定 hash；`dimension_sets` 表按 hash 去重。
- 好处：避免 rollup 宽表列爆炸；新增维度不需要改表。
- 约束：单 dimension set 的维度数量、JSON 大小、基数上限要有硬限制。

#### RollupFact

- 键：`experiment_id + variant_key + metric_id + day + source + dimension_set_id`。
- 值：`numerator`、`denominator`、`sum_squares`、`event_count`、`exposure_count`、`triggered_count`。
- overall 用保留的 `__all__` dimension set，保证现有报告零改动能继续读。
- 现有 `rollups` 表保留兼容；新表/新列为 additive，迁移期双写或回填。

#### UnitFact / ClusterFact（Phase 3）

CUPED、cluster-robust SE、query-weighted 指标需要**单元级或簇级**的观测，而不只是聚合 rollup。Phase 3 新增：

- `unit_facts`：`experiment_id`、`unit_id_hash`、`day`、`metric_id`、`numerator`、`denominator`、`sum_squares`、`period`（pre / experiment）。
- `cluster_facts`：`experiment_id`、`cluster_type`（query / category / market）、`cluster_id_hash`、`day`、`metric_id`、聚合值。
- 默认保留 90 天、可配置；高流量实验可采样；只存哈希 ID，不存原始 query 文本；受租户隐私策略与导出权限控制。
- 没有 unit facts 时，CUPED/cluster-robust/query-weighted 必须显示 `not available` 并降级，不能伪造方差或显著性。Phase 1–2 只用聚合 rollup，不阻塞主路径。

#### ExperimentAnalysisPlan

- `experiment_id`、`version`、`status`（draft/approved/amended）。
- `primary_metric_id`、`guardrail_metric_ids`、`secondary_metric_ids`。
- `analysis_unit`（user/session/query/request）。
- `confirmatory_slices`（最多 5 个）、`exploratory_slices`（不限，但标记）。
- `alpha`、`power`、`mde`、`sample_size`、`duration_days`。
- `stopping_rule`（fixed / group_sequential / always_valid）。
- `multiple_testing`（holm / bonferroni / bh / none）。
- `weighting`（impression / query / unit）。
- `triggered_analysis`（none / both / triggered_only）。
- `qj_relevance_plan`（可选）。
- `approved_by`、`approved_at`、`change_reason`。
- 约束：confirmatory 实验 launch 前必须 approved；launch 后修改生成新版本并标记 amended。

#### TargetingRule

- 布尔表达式：`all` / `any` / `not` / `eq` / `in` / `range` / `exists`。
- 可引用维度：query_set、category、intent、frequency_bucket、branded、device、market、locale、app_version。
- 求值时机：assignment 前；必须是 pre-treatment 可确定。
- 规则版本化，随 config version 冻结。

**求值位置（Phase 2 钉死）：**

- 服务端 `assignment.resolve` 是权威路径：请求携带 `context`（query / category / intent / device / market / unit ids），服务端编译 targeting rule、判断 eligible、做哈希分配、返回 `eligible / assigned / variant_key / triggered / config_version`。
- SDK 本地模式只支持低基数维度（device/market/category/intent 等）；**query-set membership 默认不下发到客户端**，避免把大 query set 塞进配置包、破坏零网络本地分桶。query 级实验走服务端 resolve，或由服务端签发一个短期 `eligibility_token`，SDK 只验证 token。
- 配置包携带规则与 taxonomy 引用，不携带完整 query 列表；如果未来要做本地 query-set 匹配，用压缩结构（Bloom/roaring）并单独评估体积。
- 这样可以保证 `eligible` 分母在服务端可观测，不依赖客户端自报。

#### TriggerDefinition

- `type`：`always`（assign 即触发）/ `result_diff`（top-K 结果集变化）/ `feature_active`（开关真正打开）/ `custom`（接入方上报）。
- `params`：topK、diff 阈值、feature key 等。
- 无定义时，triggered = assigned（显式记录，不隐式假设）。
- 触发判定必须在 treatment 侧可观测；不要用事后 click 行为反推触发。

#### ExposureFact

- 每次 eligible/assigned/triggered/exposed 的计数，按 experiment/variant/day/dimension set 聚合。
- 用于 SRM、覆盖率、trigger rate、ITT/triggered 分析。
- 以 unit（或 query+day）去重，避免同一用户多次曝光被重复计为独立样本；报告里区分“事件数”和“单元数”。

#### ExperimentDecision

- `experiment_id`、`decision`（rollout / rollback / extend / investigate_relevance）、`variant_key`、`rationale`、`evidence`、`decided_by`、`created_at`。
- `evidence` 引用 report snapshot id、analysis plan version、QJ run id、关键切片。
- 现有 `experiments.decision` JSON 保留兼容，新表承载结构化证据。

### 5.5 搜索 pack 实体

#### QuerySet

- `id`、`tenant_id`、`name`、`source`（manual / qj / import）、`status`（draft / frozen / archived）、`version`、`query_count`、`taxonomy_versions`、`frozen_at`、`created_by`。
- 实验引用的是 **frozen version**，不是可变 query 库。
- 修改 query set 产生新 version；已 launch 的实验不受影响。
- `holdout` 策略：`none` / `random` / `long_tail`。冻结时切分并记录；confirmatory 实验 launch 时，如果没有 holdout，必须显式 waiver；waiver 会降低结论置信度并在报告标记。默认建议 `random 10%`（头部/固定集）或 `long_tail`（类目/意图实验）。holdout 作为独立切片分析，不混入 primary。

#### QuerySetEntry

- `query_set_id`、`query_hash`、`query_text`（可选/脱敏/加密）、`category_id`、`intent_types`（多标签）、`intent_confidence`、`frequency_bucket`、`brand_flag`、`weight`、`attributes`。
- **canonical query identity（Phase 0 钉死）**：`query_hash = SHA-256(normalized_text)`；normalization = Unicode NFKC → trim → 合并连续空白 → 小写（locale-independent）。TL 在导入时计算；服务端 resolve 接受原始 query 或 hash，但必须先做同一套 normalization；SDK 必须使用同一规范；如果接入方已有 query_id，存为 `external_query_id`，但 `query_hash` 仍是跨系统 join 的 canonical id。Phase 0 发布跨语言测试向量；normalization 变更必须版本化。
- **隐私**：query 文本可能含个人信息；默认存 hash + 脱敏文本，原文按租户策略保留/不保留；导出/API 受权限控制。
- **高基数**：单 query 不作为默认 rollup 维度；按 query set / category / intent / frequency bucket 聚合；单 query 只对 top-N 或诊断集保留。

#### Taxonomy

- `kind`：category / intent / frequency。
- `version`、`source`、`status`、`definition`（JSON）、`hash`。
- Category：树节点（parent_id、level、path），支持一级/叶子。
- Intent：可配置 taxonomy，不硬编码 Broder 或购物任务；支持多标签 + unknown + confidence。
- Frequency：head/torso/tail 阈值与计算窗口；用实验前流量，不用实验期流量。
- 约束：taxonomy 版本随 query set 和 analysis plan 冻结；变更产生新版本并触发漂移告警。

#### SearchExperimentSettings

- `experiment_id`、`assignment_unit`（user/session/query/request）、`query_set_id`、`category_filter`、`intent_filter`、`frequency_filter`、`trigger_definition`、`qj_relevance_plan_id`。
- 与通用 targeting 的关系：search pack 提供搜索专用 UI/校验/默认值，底层仍编译成通用 TargetingRule。

#### QjRelevancePlan

- `experiment_id`、`query_set_id`、`metrics`（ndcg@10、by_category、by_intent）、`mode`（diagnostic / guardrail）、`threshold`、`min_coverage`、`pre_registered`。
- 约束：guardrail 模式必须在 launch 前 approved；diagnostic 模式可事后查看，但必须标记 exploratory。

#### QjRelevanceRun

- `experiment_id`、`batch`、`variant_key`、`qj_round_id`、`query_set_id`、`metrics` JSON、`status`、`fetched_at`。
- 现有 `qjRounds` 扩展 `query_set_id` / `analysis_plan_id`；旧行允许为空。
- 一个 batch 对应一次 launch；报告默认取最新 batch，可切换历史 batch。

### 5.6 QJ 相关性桥

#### 数据流：离线配对回放

```
TL 实验 launch
  → 冻结 query set snapshot（文本/类目/意图/频次）
  → 每个变体用离线回放产出「完整 frozen query set」的 ranked results
  → 逐变体发起 QJ 轮次（现有 orchestrate）
  → QJ 完成
  → cron 拉取 metrics（overall + by_category + by_query_type + 可选 per_query）
  → 映射到 TL 维度（category_id / intent_type / frequency_bucket）
  → 生成 relevance diagnostic
  → 进入报告 + 决策证据
```

**关键口径：QJ 评测是离线配对，不是线上流量回放。**

- 两个变体必须对**同一份 frozen query set** 的每一条 query 都产出结果；QJ 在同一批 query 上分别判 NDCG，delta 才是可比的。
- query 级线上分流会让同一条 query 只进一个 arm，直接用线上流量算 NDCG delta 是未配对、且和分流策略混淆的；因此 **QJ 相关性结论不来自线上 arm 的 NDCG**。
- 线上 assignment 和 QJ 评测是两条独立路径：线上用于业务指标；QJ 用于离线相关性诊断。报告必须明确标注两者的 query 集与覆盖率。
- 如果某个变体无法产出完整 frozen set 的结果，relevance verdict 直接 `insufficient_data`，不能静默用部分 query 算一个“看起来显著”的 delta。
- **谁产出结果**：Phase 2 沿用现有模式，由实验 owner / 接入方为每个变体提交覆盖完整 frozen set 的 results CSV；TL 只做校验、编排和映射。Phase 5 可加「回放适配器」，由 TL 调用搜索服务的离线 replay 接口生成两臂结果；这需要新的接入合同，不阻塞 Phase 2。

#### 契约

- 现有 queries CSV：`text,category,query_type,frequency`。
- **语义澄清**：`query_type` 当前示例是 `head`，按频次分层理解；**不等于意图类型**。意图类型新增可选列 `intent_type`（多值用 `|` 或 JSON），旧 CSV 不带该列时视为 `unknown`，不阻塞导入。
- 结果 CSV 不变：`query,product_id,title,category,image_url,price,rank,attrs`。
- **Phase 2 以当前 QJ 契约为目标，不要求改 QJ 源码**：使用 CSV import、`overall.ndcg`、`precision`、`mrr`、`by_category`；如果当前 QJ 暴露 `by_query_type` / `per_query`，优先使用；没有 `by_intent` 时，用 `per_query` + TL 的 query metadata 聚合；如果 `per_query` 也不可用，intent 相关性显示 `insufficient_data`，不伪造。
- **QJ 改动是独立工作流**：`by_intent`、方差/置信区间、`query_set_id` 支持放到 Phase 5 或单独的 QJ 计划；TL 计划不依赖它。
- **多实验/租户隔离**：Phase 2 增加 per-link QJ project 选择与 query set 命名空间，不再长期依赖“第一个 project”；如果暂时只能共享 query library，必须在报告中标注 dedupe/碰撞风险。
- 映射失败/未知类目/未知意图进入 `unknown` 桶，不静默丢弃；覆盖率单独统计。

#### 诊断语义

- 对每个变体：NDCG@10 overall、by category、by intent、by frequency bucket；相对 control 的 delta。
- `relevance_verdict`：`improved` / `unchanged` / `regressed` / `insufficient_data`。
- **两个覆盖率分开**：
  - `relevance_coverage = QJ 实际评测 query 数 / frozen query set query 数`；
  - `online_coverage = 实验 triggered query 数 / 目标 query 总数`（来自 context/exposure）。
- 不能用 `online_coverage` 冒充 `relevance_coverage`；如果 frozen set 不是实验触发集，要明确说明“QJ 是旁证/固定探针”。
- 低于 `min_coverage` 时结论降级为 `insufficient_data`。
- `mode=diagnostic`：只展示，不改变结论。
- `mode=guardrail`：预注册阈值；若显著回退，结论优先级高于 primary win，输出 `investigate_relevance`。
- **可靠性**：QJ LLM judgment 有方差；优先使用重复评测/置信区间；没有方差信息时，只展示点估计 + 覆盖率，不把 0.5% NDCG 波动当结论。
- **禁止**：用同一 query set 既做 targeting 又做唯一评估集而不留 holdout；事后挑 query；把 QJ 当线上因果的替代。

### 5.7 统计引擎

#### 估计量

- rate：双比例 z / 逻辑回归（带协变量）。
- count：Poisson / 负二项（按曝光做 offset）。
- mean：Welch t / 线性回归（带协变量）。
- 所有估计量输出：effect、CI、p、n、method、assumptions。
- 分析单元与分流单元不一致时：delta method 或 cluster-robust SE。

#### 方差缩减

- CUPED：用实验前同指标/相关指标做协变量；报告 variance reduction；只在 pre-period 数据可用且相关性足够时启用。
- 分层：category/intent/device/market 作为 strata 或回归协变量；报告加权/未加权口径。
- 聚类：query/category 级随机化时，按 cluster 计算稳健方差。

#### 序贯与多重比较

- 固定样本：默认。
- Group sequential：O'Brien-Fleming alpha spending；预注册 information times。
- Always-valid：可选，适合长期监控；计算成本更高。
- Confirmatory slices：Holm/Bonferroni；exploratory：BH 或不做校正但明确标记。
- 报告必须显示“校正前/校正后”或至少显示方法。

#### SRM 与数据质量

- 整体 SRM：现有卡方逻辑。
- 每个 confirmatory slice：单独 SRM；切片 SRM 失败时该切片结论置为 `investigate`。
- 覆盖率：trigger rate、QJ coverage、missing dimension rate、taxonomy drift。
- 数据质量优先级高于统计显著性：数据质量失败时，不输出 rollout 建议。

#### 触发分析

- 同时报告 `all` 和 `triggered`。
- 触发率低时，用 dilution formula 估计整体效果，或明确说明 overall 被稀释。
- 触发定义必须 pre-treatment 可判定；不能用 click 反推。

#### 异质性与加权

- 切片级 effect + CI 是基线；CATE/causal forest 是 Phase 5 可选。
- 搜索指标默认给两种权重：impression-weighted（业务影响）和 query-weighted（相关性/体验）；报告必须标注口径。
- 类目/意图 mix 变化时，用 stratified/regression 分解，避免 Simpson's paradox。

### 5.8 决策语义

建议结论优先级：

1. 数据质量失败（SRM/覆盖率/维度缺失）→ `investigate`
2. guardrail 显著恶化 → `rollback`
3. QJ relevance guardrail 显著回退 → `investigate_relevance`
4. 主指标显著 win 且无 guardrail → `rollout`
5. 所有非对照变体显著 worse → `rollback`
6. 其他 → `extend`

`investigate_relevance` 的语义：线上结果和离线相关性冲突，或相关性显著回退；需要查 query 集、badcase、结果集 diff、类目/意图切片，不能直接放量。

每个结论带证据链：

- report snapshot id / computed_at
- analysis plan version
- query set version / taxonomy version
- QJ batch / round id / coverage
- 关键切片（最多 5 个）
- 数据质量状态

### 5.9 API / MCP 表面（概念）

新增动作（名称可在计划阶段调整）：

- `dimension.list` / `dimension.upsert`
- `analysisPlan.get` / `analysisPlan.set` / `analysisPlan.approve`
- `targeting.set` / `targeting.get`
- `querySet.import` / `querySet.freeze` / `querySet.list` / `querySet.get`
- `taxonomy.list` / `taxonomy.upsert` / `taxonomy.freeze`
- `relevance.plan` / `relevance.get` / `relevance.refresh`
- `report.slices`（或 `report.get` 的 additive `slices` block）
- `decision.record`

兼容策略：

- `report.get` 保持现有字段不变，新增 `populations`、`slices`、`relevance` 可选块。
- `report.export` CSV 保持现有列；新增切片/QJ 导出走新格式或 JSON，不破坏旧解析。
- SDK/MCP：新增可选参数/工具；旧调用不变。

### 5.10 UI 表面

#### 实验创建向导

1. 基础：层、名称、流量、变体。
2. 圈选与触发：domain pack（generic/search）、query set、类目、意图、频次、设备、市场；trigger 类型。
3. 分析计划：主指标/guardrail、分析单元、confirmatory/exploratory 切片、alpha/power/MDE、停止规则、QJ relevance plan。
4. 复核：预注册清单、覆盖率预估、冻结版本、launch。

#### 实验详情

- Header：状态、config version、day range、数据质量 badge（SRM/coverage/taxonomy drift/QJ sync）。
- 人群漏斗：eligible → assigned → triggered → exposed。
- Overall 报告：现有表格 + 新增口径切换。
- Slice explorer：维度选择、confirmatory/exploratory 分 tab、n/CI/uplift/p/insufficient_data、导出。
- QJ 相关性面板：overall/by category/by intent、delta、coverage、verdict、QJ round 链接、diagnostic/guardrail badge。
- 决策面板：建议结论 + 证据链 + `investigate_relevance` 操作 + 决策记录。

#### 管理页

- Query set manager：导入/预览/冻结/版本 diff/覆盖率预估。
- Taxonomy manager：类目树、意图码表、频次桶；版本与 diff。
- 数据质量 dashboard：SRM、覆盖率、缺失维度、QJ 同步失败、taxonomy 漂移。
- 分析计划模板：按团队/场景复用。

### 5.11 数据质量与治理

- **预注册**：confirmatory 实验 launch 前 analysis plan 必须 approved；draft 可 exploratory。
- **冻结**：query set、taxonomy、analysis plan、config version 随 launch 冻结；变更生成新版本并标记。
- **告警**：SRM、coverage、missing dimension、QJ sync failure、taxonomy drift。
- **审计**：所有配置/计划/冻结/决策动作进 audit log。
- **隐私**：query 文本默认 hash + 脱敏；原文保留策略按租户配置；导出/API 权限控制。
- **文档**：方法论文档、指标口径、切片政策、QJ relevance 指南、实验评审 checklist。

### 5.12 向后兼容

- 新表/新列 additive；现有 `rollups`、`report_snapshots`、`qjRounds` 保留。
- 旧实验没有 analysis plan → 标记 `legacy`，报告仍可用，切片默认 exploratory。
- 旧 QJ 轮次没有 query_set_id → 允许为空，报告按旧逻辑展示。
- 旧 CSV 没有 `intent_type` → `unknown`，不阻塞。
- 现有 `report.get`/`report.export` 字段不变；新增字段可选。
- 现有分桶规范、assignment API、SDK/MCP 行为不变。

### 5.13 规模与新鲜度目标

这些是**设计目标**，部署时可调；计划阶段据此选择索引、采样、top-N 和快照策略。

| 维度 | 目标 |
| --- | --- |
| 单个 query set | ≤ 100k query；默认 head/torso/tail 分层采样 |
| 单租户事件量 | ≤ 10M events/day（峰值 50M 可降级采样） |
| 单日 distinct query | ≤ 1M；单 query 明细只保留 top-N（默认 10k）或诊断集 |
| 实验维度数 | 单实验 ≤ 20 个 dimension；confirmatory slices ≤ 5 |
| 报告延迟 | overall + 5 个切片的 p95 < 2s（D1/SQLite 本地） |
| 数据新鲜度 | rollup ≤ 15 min；QJ metrics ≤ 24h（以 QJ 轮次完成为准） |
| 迁移/回填 | 单次 ≤ 30 min，可分批、可回滚 |

如果实际规模超出，优先降级：高基数 query 采样、切片预计算、报告快照，而不是牺牲 overall 准确性。

---

## 6. 分阶段路线

> 阶段按依赖排序，不按工期/成本排序；每阶段可独立交付，但允许为长期正确性做较大重构。

### Phase 0 — 契约与地基

**目标**：把领域模型、维度/分析计划/query set/taxonomy/QJ bridge 的契约钉死，避免后期返工。

**交付**：

- 本设计文档批准。
- 事件 context envelope 规范（向后兼容 `props`，新增 `context`）。
- Dimension/Taxonomy/QuerySet/AnalysisPlan/QJ relevance 的 JSON schema 与版本策略。
- 数据迁移策略与兼容性测试清单。
- 安全/隐私策略（query 文本、导出、角色）。

**退出标准**：契约评审通过；现有测试不变；迁移可回滚。

### Phase 1 — 维度化测量

**前置**：M9 完成；代码落在 `packages/core`。

**目标**：让现有实验能按低/中基数维度切片，不改变 overall 语义。

**交付**：

- `dimension_sets` + `rollup_facts`（overall 用 `__all__`）。
- 事件 context 解析与维度校验。
- 切片查询 API、per-slice SRM、样本量/CI。
- 报告 Slice explorer（device/market/query_set/category/intent，取决于接入方上报）。
- 数据质量 badge：missing dimension、coverage。

**退出标准**：至少 3 个维度可切片；overall 数字与旧报告一致；D1 查询在 SLO 内；旧实验不回归。

### Phase 2 — 搜索 pack + QJ bridge

**目标**：支持一个完整的搜索实验路径：圈选 → 触发 → query 级/用户级分流 → 切片 → QJ 相关性诊断。

**交付**：

- Query set 导入/冻结/版本；category/intent/frequency taxonomy。
- Targeting/trigger 配置与校验；query 级 assignment 模式；query 级 exposure。
- 搜索实验创建向导；人群漏斗。
- QJ 全量 metrics 拉取与映射；**离线配对回放**（两个变体覆盖同一 frozen query set）；relevance diagnostic；两个覆盖率。
- Holdout 策略（random / long_tail）+ launch 校验/waiver。
- Context 采样事件与 eligible/triggered 分母。
- 可选 relevance guardrail；`investigate_relevance` 结论。
- 搜索报告 UI + 导出。

**退出标准**：用一个 frozen query set 完成端到端实验；报告能按 category/intent 看 uplift；QJ 能按变体/类目/意图展示相关性 + 两个覆盖率；holdout/waiver 可追溯；旧 QJ 实验不回归。

### Phase 3 — 实验科学层

**目标**：把“看数字”升级为“可信的统计结论”。

**交付**：

- 预注册/审批工作流；power/MDE 计算器。
- 序贯/always-valid；CUPED；多重比较；加权口径。
- Triggered analysis + dilution；cluster-robust SE。
- 切片级异质性（CI；CATE 可选）。
- 报告显示 method、assumptions、校正、variance reduction。

**退出标准**：confirmatory 结论都能追溯到 approved plan；报告不会在 underpowered slice 上给“显著”；triggered/all 双口径可用。

### Phase 4 — 决策与治理

**目标**：让结论可执行、可追溯、可运营。

**交付**：

- `investigate_relevance` 工作流；决策记录与证据链。
- 数据质量 dashboard + 告警。
- 实验评审/预注册 checklist；分析计划模板。
- 导出/备份/审计完善；文档与培训。
- Trust policy 扩展（哪些动作可自动，哪些必须人类）。

**退出标准**：每个 concluded 实验都有决策记录；SRM/coverage/QJ sync 异常有告警；导出与审计通过验收。

### Phase 5 — 高级搜索实验（可选）

**目标**：覆盖更复杂的搜索实验方法。

**交付**：

- Interleaving 实验类型（独立分析、独立报告，不与普通 A/B 混算）。
- 类目/市场 cluster randomization 支持（pre-period 协变量、cluster-robust SE）。
- CATE/uplift 模型；长期 holdout；跨实验干扰检测。
- 多臂/bandit 可选（需单独设计，不默认）。

**退出标准**：interleaving 作为独立实验类型可运行；cluster randomization 有预注册和稳健方差；不破坏普通 A/B。

---

## 7. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| D1 高基数切片性能 | 报告慢/超时 | star schema + dimension set hash；query 只保留 top-N/诊断集；预聚合；采样；SLO 告警 |
| QJ 指标与线上切片对不齐 | 相关性诊断误导 | query set snapshot；coverage；taxonomy 映射；unknown 桶；min_coverage |
| QJ LLM 判断方差 | 把小波动当结论 | 重复评测/CI；点估计 + 覆盖率；阈值保守；diagnostic 优先 |
| post-treatment 标签 | 切片结论有偏 | 冻结 pre-treatment 标签；treatment 后标签只当指标；UI 警告 |
| 多重比较/切片挖矿 | 假阳性 | 预注册；confirmatory/exploratory 分离；Holm/BH；underpowered 显示数据不足 |
| query 级分流测不到用户长期效果 | 低估/高估 | 用户级 holdback；interleaving/长期实验；报告标注 |
| 类目 mix 变化 | Simpson's paradox | stratified/regression；mix shift 指标；pre-period 协变量 |
| 范围蔓延/重复 QJ | 系统臃肿 | B 方案边界；QJ 只做 oracle；非目标清单 |
| 旧契约回归 | 客户/测试失败 | additive schema/API；feature flag；契约测试；旧实验 legacy 模式 |
| query 文本隐私 | 合规风险 | hash + 脱敏；原文策略；权限；导出审计 |

---

## 8. 留给 Builder 的问题

以下是设计阶段不钉死、计划阶段需要决定的：

- `dimension_sets` 的物理实现：JSON + hash，还是部分展开列；D1 索引/查询性能取舍。
- 是否用 `rollup_facts` 替换 `rollups`，还是双写/视图兼容；迁移顺序与回填策略。
- `unit_facts` / `cluster_facts` 的保留窗口、采样率、隐私策略。
- Query 文本保留策略（默认 hash + 脱敏；原文是否加密、保留多久、租户可否关闭）。
- Intent taxonomy 的 owner：TL 维护、QJ 导入，还是接入方传入；默认值。
- Relevance guardrail 的默认阈值/min_coverage；是否按租户可配。
- 高基数 query 的 top-N 规则、采样率、保留窗口。
- Context 事件的默认采样率与上报方式。
- Phase 5 interleaving 的算法选型（balanced / team-draft）与统计口径。
- 现有 `report_snapshots` 是否扩展为多版本/多维度快照，还是保持单快照 + 切片实时查询。
- 权限模型是否新增 `experiment_reviewer` 角色，还是复用 `tenant_admin`。
- QJ 当前实例是否真的暴露 `by_query_type` / `per_query`；若没有，Phase 2 的 intent 相关性降级到什么程度。

---

## 9. 验收标准

1. 一个搜索实验可以配置：frozen query set、category/intent/frequency 圈选、trigger、user/query 分流单元、analysis plan、QJ relevance plan。
2. 报告能展示：eligible/assigned/triggered/exposed 漏斗、overall、confirmatory/exploratory 切片、per-slice SRM、n/CI/uplift/p、数据质量 badge。
3. QJ 面板能展示：基于**同一 frozen query set 的离线配对回放**的 overall/by category/by intent NDCG delta、`relevance_coverage`、`online_coverage`、verdict、QJ round 链接；guardrail 模式能触发 `investigate_relevance`。
4. 每个结论有证据链和决策记录；confirmatory 结论必须来自 approved analysis plan。
5. 旧实验、旧 QJ 轮次、旧 CSV、SDK/MCP、`/api` 别名、报告导出不回归。
6. 文档、测试、迁移、回滚、审计、隐私策略齐全。

---

## 10. 本设计刻意不决定的事

- 具体数据库迁移文件与索引。
- 具体 API 请求/响应字段名（除兼容契约外）。
- 具体 UI 布局/组件。
- 具体统计阈值默认值（alpha/power/MDE/relevance threshold）。
- Phase 5 是否真的要做 interleaving/bandit；先留能力位。
- 里程碑工期与人力排期。

这些留给 `writing-plans` 阶段的实施计划逐项决定。
