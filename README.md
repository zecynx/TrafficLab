# TrafficLab · 流量分发与 A/B 实验平台

面向搜索/推荐团队的开源 A/B 实验平台：把「流量怎么分、哪个版本更好」做成一层可自部署的薄壳，让实验从接入到出结论都不必离开自己的系统。

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)

> **当前进度（M1）**：已完成 monorepo 脚手架、以命令层为中心的领域地基、多租户认证、Bearer API token、成员管理、审计日志与最小可用 Web UI。分层/实验/变体、分桶规范、assignment API、TypeScript SDK 与 MCP 生成从 M2 开始落地。当前没有在线 demo，按下方「快速开始」在本地或自己的 Cloudflare 账号运行。

详细设计见 [docs/2026-12-05-traffic-lab-design.md](docs/2026-12-05-traffic-lab-design.md)。

## 产品定位

TrafficLab 只做**一层简单的壳**。各家公司内部实验基建通常已经很成熟，正面硬拼没有胜算；本项目的价值锚点是**接入成本**——搜索/推荐团队几小时内接上自己的业务系统，实验上下文还能透传给 QueryJudge / SearchBadcase，让「分流 → 出结论」不出系统。

产品的核心是**一份确定性分桶规范**：`hash(unit_id + ":" + layer_id + ":" + salt) mod 10000 → bucket ∈ [0, 9999]`，同一层内各实验持有互不重叠的桶区间，变体再在实验区间内切子区间。同一份规范提供三种用法，深浅接入都覆盖：

- **Assignment API**：批量传入 `unit_id`，直接拿变体与 payload；无状态、无副作用，接入门槛最低。
- **轻量 SDK**（v1 为 TypeScript，服务端/浏览器通用）：拉取配置后在本地分桶，运行时零依赖。
- **配置导出**：区间表 + 算法规范 + 跨语言测试向量，团队自己的分流器按规范实现即可。

三种用法共用同一套测试向量钉死口径，保证不会出现「API 分到 A、SDK 分到 B」的漂移。分桶、实验实体与这三种形态在 M2 交付。

## 架构：命令层为中心

所有领域操作都定义为**动作（Action）**，集中在 `packages/worker/src/actions/index.ts` 注册。每个动作声明：

```ts
{
  name: "member.invite",           // 唯一名称，M2 起直接映射为 MCP 工具名
  description: "...",              // 供 MCP / Agent 阅读
  input: z.object({ ... }),        // zod schema，同时用于校验与工具参数
  permission: { kind: "role", roles: [...] },
  trustDefault: "auto" | "confirm",// M4+ 系统 Agent 信任策略元数据
  audit: { entity: "membership" },
  handler: async (ctx, input) => { ... },
}
```

任何状态变更都必须经过 `dispatchAction`（`packages/worker/src/actions/dispatch.ts`），顺序固定为 **Actor 解析 → zod 校验 → 权限 → handler → 审计**。路由层不允许绕过命令层直接写库：

```
Web UI (Vue) ─┐
              ├──▶ POST /api/actions/:name ──▶ dispatchAction ──▶ action handler
未来 MCP ─────┘         （同一动作契约）              │
                                                      ├─ zod 校验
                                                      ├─ 权限（角色 / token）
                                                      └─ 审计（append-only、脱敏）
```

- **Web UI 与未来的 MCP / Agent 是同一动作层的两个客户端**。MCP 工具从 action registry 生成，参数 schema 直接来自 zod，人类与 Agent 的行为天然一致。
- **多租户行级隔离**：所有业务表带 `tenant_id`，`Actor` 携带租户与角色；跨租户访问与不存在统一返回 `404`。
- **审计不可绕过**：审计日志 append-only、无外键，实体删除后仍保留；输入中匹配 `/password|token|secret/i` 的字段值写入前替换为 `[redacted]`。
- **认证**：登录会话存 KV（`tl_session` cookie，7 天滑动过期）；Agent 使用 Bearer API token（`tl_…`，只存哈希，每人上限 20 个有效 token，已撤销的不计入）。
- **M1 已注册动作**：`token.create` / `token.list` / `token.revoke`，`member.invite` / `member.list` / `member.resetPassword` / `member.disable`。

仓库结构：

| 路径 | 职责 |
| --- | --- |
| `packages/worker` | Hono Worker API、命令层、D1 schema/迁移、KV 会话、审计 |
| `packages/web` | Vue 3 + Vite + Pinia + vue-i18n（中文优先）的 Web UI |
| `packages/sdk` | TypeScript 分桶 SDK 占位；M2 实现 |
| `packages/mcp` | stdio MCP server 占位；M2 从动作注册表生成真实工具 |
| `docs` | 设计文档与实施计划 |

## 快速开始

前置：Node.js ≥ 20（Vite 7 实际要求 20.19+，见 `.nvmrc`）、pnpm 10、[wrangler](https://developers.cloudflare.com/workers/wrangler/) CLI 与 Cloudflare 账号。本地开发使用 Miniflare 模拟的 D1 / KV，不需要联网。

```bash
# 1. 安装依赖
pnpm install

# 2. 创建 Cloudflare 资源（一次性）
pnpm --filter worker exec wrangler d1 create trafficlab                 # → database_id
pnpm --filter worker exec wrangler kv namespace create SESSIONS        # → id
```

把上一步输出的 id 回填到 `packages/worker/wrangler.toml`（`database_name` 保持与远程资源名一致）：

```toml
[[d1_databases]]
binding = "DB"
database_name = "trafficlab"
database_id = "<d1 database_id>"

[[kv_namespaces]]
binding = "SESSIONS"
id = "<kv namespace id>"
```

```bash
# 3. 应用本地迁移（D1 schema）
pnpm --filter worker exec wrangler d1 migrations apply DB --local

# 4. 构建一次前端静态资源（wrangler 的 ASSETS 目录必须存在）
pnpm --filter web build

# 5. 启动 Worker API（本地 D1/KV）→ http://localhost:8787
pnpm --filter worker dev
```

此时打开 <http://localhost:8787> 即可使用构建好的 UI。若要前端热更新，另开一个终端：

```bash
pnpm --filter web dev   # http://localhost:5173，/api 代理到 8787
```

首次打开会跳转到 `/setup`：**首个注册用户自动成为该租户的 `tenant_admin`**，此后公开注册关闭，新成员由管理员在「成员」页邀请。M1 没有任何 secrets，本地开发无需创建 `.dev.vars`；后续里程碑引入姐妹项目连接器后再用 `wrangler secret put` 配置加密主密钥。

## 部署

生产部署按「先迁移、再构建、最后发布」的顺序执行，保证代码与 schema 一起上线：

```bash
bash packages/worker/scripts/deploy.sh
```

`packages/worker/scripts/deploy.sh` 依次执行：

1. `wrangler d1 migrations apply DB --remote` —— 远程 D1 迁移必须先于新代码；
2. `pnpm --filter web build` —— 构建前端，产物由 `ASSETS` binding 一并上传；
3. `wrangler deploy` —— 发布 Worker 与静态资源。

不要单独运行 `wrangler deploy`（或根 `pnpm deploy`）：那样会跳过远程迁移与前端构建。部署前请确认 `packages/worker/wrangler.toml` 中已填入真实的 D1 / KV id，并已 `wrangler login`（CI 中则使用 API token）。

### 资源清单

| 资源 | 绑定 / 名称 | 用途 | 创建方式 |
| --- | --- | --- | --- |
| D1 数据库 | `DB` / `trafficlab` | 业务数据（Drizzle ORM，迁移在 `packages/worker/drizzle`） | `wrangler d1 create trafficlab` |
| KV namespace | `SESSIONS` | 登录会话（7 天滑动过期） | `wrangler kv namespace create SESSIONS` |
| Workers Assets | `ASSETS` | `packages/web/dist` 静态资源 | `wrangler.toml` 已声明，部署时自动上传 |

### CI 自动部署

`.github/workflows/ci.yml` 的 `deploy` job 在以下条件同时满足时运行：

- 推送的是 **tag**（如 `v0.1.0`），普通分支 push / PR 不部署；
- `test` 与 `build-web` 两个 job 均已通过；
- 仓库配置了 secrets `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`。缺失时 job 会打印提示并跳过部署，不会让 CI 变红。

部署 job 复用 `packages/worker/scripts/deploy.sh`，因此同样保证远程迁移在 `wrangler deploy` 之前执行。tag 部署直接使用 `packages/worker/wrangler.toml` 中**已提交**的配置，因此真实的（非 secrets 的）D1 `database_id` 与 KV namespace `id` 必须回填并提交到该文件（或在 CI 中注入覆盖）；secrets（如 API token）仍只走 `wrangler secret`。发版示例：

```bash
git tag v0.1.0
git push origin v0.1.0
```

## 开发与验证

```bash
pnpm -r test                                         # worker + web 全量测试
pnpm --filter web build                              # 前端产物
pnpm --filter worker exec wrangler deploy --dry-run  # 检查 worker 打包与 bindings
```

## 已知限制（M1）

- 本里程碑只交付地基：分层、实验、变体、分桶规范、assignment API、SDK、事件统计、MCP 生成与姐妹项目联动分别在 M2–M6 落地。
- `member.resetPassword` 不会吊销目标用户已登录的会话；现有会话最多仍可存活 7 天（会话 TTL）。后续里程碑将引入按用户的 session versioning，使密码重置立即失效所有已签发会话。

## 与 QueryJudge / SearchBadcase 的三姐妹关系

三个项目拼成搜索质量工作流的完整闭环——**分发 → 评估 → 归因修复**：

- **QueryJudge**（工作区中的 `../RelevanceEvaluation`）回答「整体好不好」：组织双盲双评、专家仲裁、LLM 评分员与 NDCG 指标回归，面向离线相关性测评轮次。
- **SearchBadcase**（工作区中的 `../SearchBadcase`）回答「具体 case 修没修好」：把 badcase 收进结构化台账，跟踪上报 → 归因 → 修复 → 验证 → 复发检测。
- **TrafficLab**（本项目）回答「流量怎么分、哪个版本更好」：确定性分桶 + A/B 实验 + 内置轻量统计层，让「分流 → 出结论」留在同一个系统里。

三者相互独立、松耦合，不做彼此的功能替代；共享同一套技术选型与安全模式（pnpm monorepo、Cloudflare Workers + Hono、D1 + Drizzle、KV 会话、多租户行级隔离、AGPL v3）。M5 将提供可选连接器：对实验各变体触发 QueryJudge 测评、按变体对比 SearchBadcase 的 badcase；未配置时对应区块优雅降级。

## 许可证

本项目采用 **GNU Affero General Public License v3.0（AGPL v3）** 发布，完整许可证文本见 [LICENSE](LICENSE)。

Copyright (c) 2026 TrafficLab contributors。

AGPL v3 要求：如果你修改本程序并通过网络向用户提供服务，必须向这些用户提供对应的完整源代码。详见许可证第 13 节。
