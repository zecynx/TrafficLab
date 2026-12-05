# TrafficLab · 流量分发与 A/B 实验平台

面向搜索/推荐团队的开源 A/B 实验平台：把「流量怎么分、哪个版本更好」做成一层可自部署的薄壳，让实验从接入到出结论都不必离开自己的系统。

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)

> **当前进度（M2）**：M1 交付 monorepo 脚手架、以命令层为中心的领域地基、多租户认证、Bearer API token、成员管理、审计日志与最小可用 Web UI；M2 在此基础上交付分层/实验/变体 CRUD 与状态机、确定性分桶规范与冻结测试向量、assignment API、TypeScript SDK、分配 Playground，以及从动作目录动态生成工具的 MCP server 骨架。事件上报、统计报告与姐妹项目联动依次在 M3–M5 落地。当前没有在线 demo，按下方「快速开始」在本地或自己的 Cloudflare 账号运行。

详细设计见 [docs/2026-12-05-traffic-lab-design.md](docs/2026-12-05-traffic-lab-design.md)。

## 产品定位

TrafficLab 只做**一层简单的壳**。各家公司内部实验基建通常已经很成熟，正面硬拼没有胜算；本项目的价值锚点是**接入成本**——搜索/推荐团队几小时内接上自己的业务系统，实验上下文还能透传给 QueryJudge / SearchBadcase，让「分流 → 出结论」不出系统。

产品的核心是**一份确定性分桶规范**：`hash(unit_id + ":" + layer_id + ":" + salt) mod 10000 → bucket ∈ [0, 9999]`，同一层内各实验持有互不重叠的桶区间，变体再在实验区间内切子区间。同一份规范提供三种用法，深浅接入都覆盖：

- **Assignment API**：批量传入 `unit_id`，直接拿变体与 payload；无状态、无副作用，接入门槛最低。
- **轻量 SDK**（v1 为 TypeScript，服务端/浏览器通用，但 token 建议只放服务端）：拉取配置后在本地分桶，运行时零依赖。
- **配置导出**：区间表 + 算法规范 + 跨语言测试向量，团队自己的分流器按规范实现即可。

三种用法共用同一套测试向量钉死口径，保证不会出现「API 分到 A、SDK 分到 B」的漂移。分桶、实验实体与这三种形态已在 M2 交付。

## 特性矩阵

| 能力 | 状态 | 入口 / 说明 |
| --- | --- | --- |
| 多租户认证、成员与角色 | M1 已交付 | `tenant_admin` / `experimenter` / `viewer`；KV 会话 + Bearer API token |
| API token 与审计日志 | M1 已交付 | `/admin/tokens`、`/admin/audit`；token 只存哈希，审计 append-only |
| 分层 / 实验 / 分组管理 | M2 已交付 | `/layers`、`/experiments`；CRUD + `draft → running → paused → concluded → archived` 状态机与配置版本 |
| 分桶规范 + 测试向量 | M2 已交付 | [docs/bucketing-spec.md](docs/bucketing-spec.md)、[bucketing-vectors/v1.json](bucketing-vectors/v1.json) |
| Assignment API | M2 已交付 | `assignment.assign`（单批 ≤500 个 unit）/ `assignment.config`（SDK 配置包） |
| TypeScript SDK | M2 已交付 | `@trafficlab/sdk`（`packages/sdk`），拉取配置后本地分桶、零运行时依赖 |
| 分配 Playground | M2 已交付 | `/playground`：粘贴 unit_id，批量预览桶号/实验/变体/payload |
| MCP server | M2 已交付（骨架） | `@trafficlab/mcp`（`packages/mcp`），启动时从动作目录动态生成工具 |
| 事件上报、统计报告 | M3–M4 计划 | 曝光与指标、显著性/SRM/guardrail、决策流 |
| 姐妹项目联动 | M5 计划 | QueryJudge 逐变体测评、SearchBadcase 逐变体 badcase 对比 |

## 架构：命令层为中心

所有领域操作都定义为**动作（Action）**，集中在 `packages/worker/src/actions/index.ts` 注册。每个动作声明：

```ts
{
  name: "member.invite",           // 唯一名称，M2 起映射为 MCP 工具名（. → _）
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
MCP server ───┘         （同一动作契约）              │
                                                      ├─ zod 校验
                                                      ├─ 权限（角色 / token）
                                                      └─ 审计（append-only、脱敏）
```

- **Web UI 与 MCP / Agent 是同一动作层的两个客户端**。MCP 工具从 action registry 生成，参数 schema 直接来自 zod，人类与 Agent 的行为天然一致。
- **多租户行级隔离**：所有业务表带 `tenant_id`，`Actor` 携带租户与角色；跨租户访问与不存在统一返回 `404`。
- **审计不可绕过**：审计日志 append-only、无外键，实体删除后仍保留；输入中匹配 `/password|token|secret/i` 的字段值写入前替换为 `[redacted]`。
- **认证**：登录会话存 KV（`tl_session` cookie，7 天滑动过期）；Agent 使用 Bearer API token（`tl_…`，只存哈希，每人上限 20 个有效 token，已撤销的不计入）。
- **已注册动作**：M1 交付 `token.create` / `token.list` / `token.revoke` 与 `member.invite` / `member.list` / `member.resetPassword` / `member.disable`；M2 增加 `layer.create` / `layer.list` / `layer.get` / `layer.delete`、`experiment.create` / `experiment.list` / `experiment.get` / `experiment.update` / `experiment.delete` / `experiment.start` / `experiment.pause` / `experiment.resume` / `experiment.conclude` / `experiment.archive`，以及 `assignment.config` / `assignment.assign`。

仓库结构：

| 路径 | 职责 |
| --- | --- |
| `packages/worker` | Hono Worker API、命令层、D1 schema/迁移、KV 会话、审计 |
| `packages/web` | Vue 3 + Vite + Pinia + vue-i18n（中文优先）的 Web UI，含分层、实验与分配 Playground |
| `packages/sdk` | `@trafficlab/sdk`：零运行时依赖的 TypeScript 本地分桶 SDK |
| `packages/mcp` | `@trafficlab/mcp`：stdio MCP server，启动时从动作目录生成工具 |
| `bucketing-vectors` | 冻结的跨语言测试向量（`v1.json`，100 组） |
| `docs` | 设计文档、分桶规范与实施计划 |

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

首次打开会跳转到 `/setup`：**首个注册用户自动成为该租户的 `tenant_admin`**，此后公开注册关闭，新成员由管理员在「成员」页邀请。M1–M2 没有 secrets，本地开发无需创建 `.dev.vars`；后续里程碑引入姐妹项目连接器后再用 `wrangler secret put` 配置加密主密钥。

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

## 接入指南

### 分桶规范

分桶的全部语义钉死在 [docs/bucketing-spec.md](docs/bucketing-spec.md)：`bucket = uint32(SHA-256(unit_id + ":" + layer_id + ":" + salt)[0..4]) % 10000`。本仓库的 Worker、`@trafficlab/sdk` 与第三方自建分流器共用同一份 [bucketing-vectors/v1.json](bucketing-vectors/v1.json)（100 组），任何实现差异都必须修复实现，不能修改 v1 向量。

**两级分配语义：层 → 实验 → 分组**

1. **层（Layer）** 是独立桶空间。`salt` 在创建层时生成并由同层所有实验共享，因此一个 unit 在某一层内只有一个桶；不同层的 `salt` 相互独立，同一 unit 在各层拥有正交的分桶身份，可以叠加。
2. **实验（Experiment）** 在层内声明互不重叠的 `[rangeStart, rangeEnd)` 区间。只有 `status = "running"` 的实验参与解析，一个桶至多命中一个实验；未被任何实验覆盖的桶是正常流量。
3. **分组（Variant）** 在实验区间内切连续、不重叠的 `[subStart, subEnd)` 子区间。命中分组返回 `variantKey` / `payload` / `isControl`；实验内未被分组覆盖的桶按实验的 `unallocated` 配置归入对照组（`control`）或视为不在实验中（`none`）。

**三种用法，同一口径**

- **Assignment API**：`POST /api/actions/assignment.assign`，请求体 `{ "layer_id": "<layer-id>", "unit_ids": ["user-42"] }`，单批最多 500 个 unit；响应包含每个 unit 的 `bucket`、`experiment_id`、`variant_key`、`payload`、`is_control` 与 `config_version`。`assignment.config` 返回层的 `salt` 与 running 实验的区间/变体，供本地解析使用。
- **TypeScript SDK**：用 `initTrafficLab` 拉取一次 `assignment.config`，之后在进程内完成哈希与归属解析，每个分配请求零网络调用。
- **自建分流器**：按 [docs/bucketing-spec.md](docs/bucketing-spec.md) 实现，并用 [bucketing-vectors/v1.json](bucketing-vectors/v1.json) 做 100/100 校验；`salt` 原样参与拼接，不要生成、解析或规范化它。

```bash
curl -sS https://trafficlab.example.com/api/actions/assignment.assign \
  -H "Authorization: Bearer tl_..." \
  -H "Content-Type: application/json" \
  -d '{"layer_id":"<layer-id>","unit_ids":["user-42","user-43"]}'
```

### SDK（TypeScript）

包位于 `packages/sdk`，包名 `@trafficlab/sdk`，`dependencies` 为空；构建后输出 ESM 与 `.d.ts`。当前它是 workspace 私有包（`private: true`），尚未发布到 npm，可直接从 workspace 引用或使用 `dist/` 产物。

```bash
pnpm --filter @trafficlab/sdk build   # 输出 packages/sdk/dist/
```

```ts
import { initTrafficLab } from "@trafficlab/sdk";

const trafficlab = initTrafficLab({
  baseUrl: "https://trafficlab.example.com",
  token: process.env.TRAFFICLAB_TOKEN!, // tl_...
  layerId: "<layer-id>",
});

// 启动时拉取 salt + running 实验配置。
await trafficlab.refreshConfig();

// 本地哈希 + 本地解析，无网络请求；不在实验中返回 null。
const assignment = await trafficlab.getAssignment("user-42");
if (assignment !== null) {
  console.log(assignment.bucket);      // 0..9999
  console.log(assignment.experimentId);
  console.log(assignment.variantKey);
  console.log(assignment.payload);
  console.log(assignment.isControl);
}

// 批量解析，保持输入顺序，未命中项为 null。
const batch = await trafficlab.getAssignments(["user-1", "user-2", "user-3"]);
```

`getAssignment` / `getAssignments` 在桶未命中任何 running 实验、`unallocated = "none"` 且无分组覆盖、或 `unallocated = "control"` 但没有对照分组时返回 `null`，调用方统一按「不在实验中」处理。未成功执行 `refreshConfig()` 就读取分配会抛 `config_not_loaded`；刷新失败（网络、非 2xx、超时、响应非法）不会覆盖上一份成功配置。

**`refreshConfig` 轮询建议**

- 进程/服务启动时调用一次，之后每 **30–60 秒**刷新一次，或订阅配置变更事件后主动刷新。
- 每个 layer 复用一个客户端实例，避免每个请求都拉配置。
- 刷新失败保留旧配置并继续服务，下一轮重试即可，不要因此拒绝业务流量。
- `token` 只应存在于服务端环境变量，不要打包进浏览器代码。

**一致性承诺**：SDK 是独立实现（不 import Worker 代码），但哈希、区间、`unallocated` 与 `null` 语义逐条对齐 [docs/bucketing-spec.md](docs/bucketing-spec.md)，并在测试中逐行校验 [bucketing-vectors/v1.json](bucketing-vectors/v1.json) 的 100 条向量。更多细节见 [packages/sdk/README.md](packages/sdk/README.md)。

### MCP

`packages/mcp` 提供 stdio MCP server（包名 `@trafficlab/mcp`），把 TrafficLab 命令层暴露给 Claude Code、Cursor、Codex 等 Agent。它不重写业务逻辑、不绕过权限：所有请求带 API token 转发给 Worker，角色检查、租户隔离、zod 校验与审计仍在 Worker 执行。

**三步接入**

1. **建 token**：以管理员登录后进入 **API Token** 页（`/admin/tokens`）→「创建 API Token」→ 复制明文（`tl_` + 64 位 hex，只显示一次）。token 完全继承所属用户的角色；建议给 Agent 使用专用账号并限制到实际需要的最小角色，不要在无人值守任务里使用 `tenant_admin` 的 token。
2. **配置 Agent**：设置两个必需环境变量与一个可选变量——`TRAFFICLAB_BASE_URL`（实例根地址，必须是绝对 `http(s)` URL）、`TRAFFICLAB_API_TOKEN`（上一步的明文）、`TRAFFICLAB_TIMEOUT_MS`（每请求超时毫秒数，默认 `10000`）。三种客户端示例见下。
3. **对话驱动**：例如「列出我的层和实验」→「在 checkout 层给 `user-42` 分配一个变体」→「读取 checkout 层的分桶配置」。工具描述写明了动作权限，Agent 会按需调用。

**Claude Code**（CLI；也可在 `~/.claude.json` 的 `mcpServers` 下写等价的 `command` / `args` / `env`）：

```bash
claude mcp add trafficlab \
  -e TRAFFICLAB_BASE_URL=https://trafficlab.example.com \
  -e "TRAFFICLAB_API_TOKEN=<your-token>" \
  -- npx -y @trafficlab/mcp
```

**Cursor**（`~/.cursor/mcp.json`；项目级 `.cursor/mcp.json` 同构）：

```json
{
  "mcpServers": {
    "trafficlab": {
      "command": "npx",
      "args": ["-y", "@trafficlab/mcp"],
      "env": {
        "TRAFFICLAB_BASE_URL": "https://trafficlab.example.com",
        "TRAFFICLAB_API_TOKEN": "<your-token>",
        "TRAFFICLAB_TIMEOUT_MS": "10000"
      }
    }
  }
}
```

**Codex**（`~/.codex/config.toml`）：

```toml
[mcp_servers.trafficlab]
command = "npx"
args = ["-y", "@trafficlab/mcp"]
env = { TRAFFICLAB_BASE_URL = "https://trafficlab.example.com", TRAFFICLAB_API_TOKEN = "<your-token>", TRAFFICLAB_TIMEOUT_MS = "10000" }
```

> 当前 `@trafficlab/mcp` 也是 workspace 私有包（`private: true`），尚未发布到 npm。本地联调先执行 `pnpm --filter @trafficlab/mcp build`，再把上面的 `npx -y @trafficlab/mcp` 换成 `node /path/to/TrafficLab/packages/mcp/dist/index.js`；发布到 npm 后 `npx` 命令即可直接使用。

**工具从 catalog 动态生成**：server 启动时调用 `GET /api/actions-catalog`，读取当前 Worker 的动作目录；每个非 session-only 动作注册为一个工具，工具名为动作名把 `.` 换成 `_`（如 `assignment.assign` → `assignment_assign`），参数 schema 直接来自动作的 zod 定义。新增动作无需改 MCP 包；token 管理（`token.*`）只允许浏览器 session，因此不会出现在工具列表。M2 可直接使用 `layer_list`、`layer_create`、`experiment_create`、`experiment_start`、`assignment_config`、`assignment_assign` 等工具。完整工具、错误码与排障见 [packages/mcp/README.md](packages/mcp/README.md)。

## 开发与验证

```bash
pnpm -r test                                         # worker + web + sdk + mcp 全量测试
pnpm --filter web build                              # 前端产物
pnpm --filter worker exec wrangler deploy --dry-run  # 检查 worker 打包与 bindings
pnpm --filter @trafficlab/sdk build                  # SDK 产物（dist/）
pnpm --filter @trafficlab/mcp build                  # MCP server 产物（dist/）
```

## 已知限制（M2）

- assignment API 与 Playground 是纯读、无副作用；曝光记录与统计报表要到 M3–M4 才落地，当前不会自动记录谁看到了哪个变体。
- 只有 `status = "running"` 的实验参与分配；`draft` / `paused` / `concluded` 即使保留区间也不命中。`experiment.archive` 会释放区间并保留历史，只有 `experiment.delete` 才会真正删除实验及其变体/配置版本。
- SDK 目前仅提供 TypeScript，且一个 `TrafficLabClient` 对应一个 layer；配置通过拉取 + 轮询更新，没有 server push。
- MCP 是 stdio server 骨架，工具集合等于动作目录减去 session-only 动作；HTTP/托管 MCP 与 M6 的全量工具尚未交付。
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
