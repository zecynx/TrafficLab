# Spike B：CaseLoop（SearchBadcase）集成点验证（2026-12-06）

目标：验证 CaseLoop（原 SearchBadcase，已更名）现有 API 能否支撑 TrafficLab 的「逐版本 badcase 对比」联动。

验证方式：本地源码检查（../CaseLoop，无运行实例）。

## 实现现状

- 已交付 M1–M3（命令层、认证/token scopes、信任策略强制执行、连接器、webhook 上报端点、补全 Agent 队列）；M4（巡检引擎）在计划阶段。
- Case 模型字段（`packages/worker/src/db/schema.ts` cases 表）：`query(text)`、`title`、`description`、`source(manual|webhook|patrol)`、`status(new→…→closed|reopened)`、`severity(low|medium|high|critical)`、`assigneeId`、`currentAttributionId`、`recurrenceCount`、时间戳。
- `case.list`（actions/case.ts）过滤：status / source / severity + 游标分页。

## 关键发现（阻塞缺口）

1. **Case 模型无 variant 标签字段**——无法把 badcase 关联到 TrafficLab 的 experiment/variant。设计文档中的「关联 query 集标签」未实现。
2. **case.list 无 variant/标签过滤**——按版本拉取无从谈起。
3. 按 query 文本关联是理论退路，但 TrafficLab 侧同样没有 per-experiment query 集（query 集是 QJ 联动的配置物），该退路在本里程碑不可行。

## 结论与处置

- **缺口记入 CaseLoop backlog**（docs/backlog.md 新增条目）：cases 增 `variant_id`/`variant_key` 标签字段（上报/webhook 时可携带）+ `case.list` 增 variant 过滤 + 按 variant 的计数/严重度聚合端点。
- **TrafficLab 侧 sb 联动按合同降级**：endpoint + token + test 可用；逐版本 badcase 对比区块在 M5 降级隐藏（明示原因），待 CaseLoop 补齐后启用。
