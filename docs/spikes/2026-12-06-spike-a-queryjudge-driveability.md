# Spike A：QueryJudge API 可驱动性验证（2026-12-06）

目标：验证 QueryJudge 现有 API 能否完整驱动「建轮次 → 完结 → 拉指标」全流程（M5 设计文档要求的小型 spike）。

验证环境：QueryJudge 演示实例 `https://queryjudge.wangzixin1113.workers.dev`（demo-admin/demo-rater 账号）。

## 验证结果（全部实测通过）

| 步骤 | 端点 | 结果 |
| --- | --- | --- |
| 登录 | POST /api/auth/login | ✅ session cookie 驱动全部 API（demo 账号不发 token 是演示守卫，真实部署按设计用 API token） |
| 查询导入 | POST /api/projects/:id/queries/import | ✅ `{format, content}` 信封（注意：是 `content` 不是 `data`），返回 `{imported, duplicates, skipped}` |
| 建轮次 | POST /api/projects/demo-project/rounds | ✅ `{round:{id,status:'draft',judging:{mode:'llm_panel',llm_config_ids:[...]}}}` |
| 结果导入 | POST /api/rounds/:id/import-results | ✅ `{pairs_created, queries_unmatched, reuse:{...}}` |
| 启动 | POST /api/rounds/:id/start | ✅ draft → rating |
| 进度 | GET /api/rounds/:id/progress | ✅ 含 `llm:{total,pending,success,failed}` 队列状态 |
| LLM 降级 | POST /api/rounds/:id/annotate/fallback | ✅ `{demoted:4}`，LLM 失败的 pair 降级为双人盲评 |
| 人工判分 | GET /api/projects/:id/tasks/next + submit | ✅ 演示 rater 账号可直接程序化领题 |
| 指标 | GET /api/rounds/demo-round-1/metrics | ✅ overall NDCG/Precision/MRR @5,10,20 + by_category 完整形状 |

## 关键发现

1. **全流程 API 面无缺口**——TrafficLab 需要的全部端点可用且形状稳定。
2. **完结路径依赖 QJ 侧配置**：llm_panel 完结需要 QJ 实例配置了**真实可用的 LLM provider**（demo 实例的两个 config 指向 demo.invalid 装饰端点，LLM 任务全部 failed，轮次无法经 LLM 完结；fallback 后人工判分可完结）。联动文档必须提示用户这一前置条件。
3. **无 delete-round 端点**——spike 轮次无法清理（demo 每日 03:17 UTC 自动重置，无碍；真实环境建议 TrafficLab 侧只标记不删除）。
4. 响应信封细节已记录：`{projects:[...]}`、`{round:{...}}`、`{configs:[...]}`，集成时按此解析。

## 记入 QueryJudge backlog 的缺口

无阻塞缺口。建议项（非阻塞）：rounds.list 增加 status 过滤便于编排轮询（当前 TrafficLab 用 tracking 表 + progress 端点即可，非必需）。
