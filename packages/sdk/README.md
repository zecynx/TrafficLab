# @trafficlab/sdk

TrafficLab 的本地分桶 SDK。拉取一次 layer 配置后，业务系统即可在本地完成
哈希与实验归属解析，**每个分配请求零网络调用、零运行时依赖**。

- 哈希与解析严格实现 [`docs/bucketing-spec.md`](../../docs/bucketing-spec.md)
  与冻结向量 [`bucketing-vectors/v1.json`](../../bucketing-vectors/v1.json)。
- 仅使用 Node >= 20 自带的 `fetch`、`globalThis.crypto.subtle` 与
  `AbortController`；`dependencies` 为空。
- 与 TrafficLab Worker、第三方自建分流器共用同一份 100 条测试向量；
  SDK 是**独立实现**，不 import Worker 代码。

## 快速开始

```ts
import { initTrafficLab } from "@trafficlab/sdk";

const trafficlab = initTrafficLab({
  baseUrl: "https://trafficlab.example.com",
  token: process.env.TRAFFICLAB_TOKEN!, // tl_...
  layerId: "layer-id",
});

// 拉取 salt + running 实验配置（建议启动时调用，并定期刷新）。
await trafficlab.refreshConfig();

// 本地哈希 + 本地解析，无网络请求。
const assignment = await trafficlab.getAssignment("user-42");

if (assignment !== null) {
  console.log(assignment.bucket); // 0..9999
  console.log(assignment.variantKey); // e.g. "treatment"
  console.log(assignment.payload); // 变体 payload
  console.log(assignment.isControl);
}

// 批量解析：保持输入顺序，未命中项为 null。
const batch = await trafficlab.getAssignments(["user-1", "user-2", "user-3"]);

// 上报事件：unitId 必填；命中实验时归属字段自动填充。
const tracked = await trafficlab.track([
  {
    experimentId: "experiment-id",
    event: "purchase",
    unitId: "user-42",
    props: { amount: 128 },
  },
]);
console.log(tracked.accepted, tracked.invalid);

// 按固定间隔自动刷新配置；返回的函数用于停止轮询。
const stopPolling = trafficlab.startPolling(30_000);
// stopPolling();
```

`refreshConfig()` 会向 `POST {baseUrl}{apiPrefix}/actions/assignment.config` 发送
`{ "layer_id": "<layerId>" }`，并携带 `Authorization: Bearer <token>`。
`apiPrefix` 默认 `/v1`（正式 API）；连接 0.2.0 之前的旧服务时显式传
`apiPrefix: "/api"`（冻结别名）。首尾斜杠会被归一化（`"api/"` → `"/api"`），
空串回退到 `/v1`。
默认超时 10 秒（`timeoutMs` 可覆盖），超时通过 `AbortController` 中止。

## 事件上报（`track`）

```ts
const result: TrackResult = await trafficlab.track([
  { experimentId, event: "exposure", unitId: "user-42" },
]);
// { accepted, invalid, invalid_samples }
```

```ts
interface TrackEvent {
  experimentId: string;
  event: string; // 例如 "exposure" / "click" / "purchase"
  unitId: string; // 必填，非空
  props?: Record<string, unknown>;
}

track(events: TrackEvent[]): Promise<TrackResult>;
// TrackResult = { accepted, invalid, invalid_samples }
```

`track` 向 `POST {baseUrl}{apiPrefix}/events` 发送 `{ "events": [...] }`（Bearer token），
并自动补齐每条事件的实验归属：

- `unitId` **必填且非空**——`event.ingest` 拒绝缺少 `unit_id` 的行。任何一条
  事件缺失或为空串，都会在发出请求前抛出 `invalid_unit_id`。（哈希拼接本身
  允许空串 `unitId`，见下文一致性承诺；上报受 `event.ingest` 约束更严。）
- 命中本 layer 运行中实验时，`variant_id` 取变体的 **key**，`config_version`
  取该实验的当前配置版本（snake_case 线上字段）。
- 未命中实验，或命中实验与事件的 `experimentId` 不一致时，归属字段缺省——
  SDK 不会借用其它实验的变体。
- 空数组直接返回 `{ accepted: 0, invalid: 0, invalid_samples: [] }`，不发请求。
- 服务端逐行容错：`accepted` / `invalid` / `invalid_samples` 原样返回。调用方
  应检查 `invalid`，按需重试或记录样本。
- 错误语义：未成功 `refreshConfig()` → `config_not_loaded`；非 2xx →
  `track_failed: HTTP <status>`；网络/超时 → `network_error`。请求超时与配置
  刷新共用 `timeoutMs`。

## 配置轮询（`startPolling`）

```ts
const stop = trafficlab.startPolling(30_000); // 毫秒
// 进程退出或不再需要时：
stop();
```

`startPolling(intervalMs)` 每隔 `intervalMs` 毫秒自动调用一次
`refreshConfig()`，并返回停止函数。

- 某一轮刷新失败不会 reject，也不会清空配置：保留上一份成功配置，下一轮
  继续重试。
- 上一轮尚未完成时跳过本轮，不会并发堆叠刷新。
- 再次调用 `startPolling` 会替换上一轮的定时器；旧停止函数不会误停新定时器。
- 停止函数只停止它自己创建的那一轮。

### 直接使用哈希

```ts
import { bucketFor } from "@trafficlab/sdk";

const bucket = await bucketFor(unitId, layerId, salt); // 0..9999
```

## 返回值与 `null` 语义

```ts
interface SdkAssignment {
  bucket: number;
  experimentId: string;
  experimentName: string;
  configVersion: number;
  variantKey: string;
  payload: unknown;
  isControl: boolean;
}
```

`getAssignment` / `getAssignments` 在以下情况返回 `null`，调用方统一按
“不在实验中”处理：

1. 桶未命中任何 running 实验区间（普通未覆盖流量）。
2. 命中实验，但该桶落在变体子区间之外且实验 `unallocated = "none"`。
3. 命中实验，`unallocated = "control"` 但该实验没有对照组变体（异常配置的
   防御分支）。

`unallocated = "control"` 且存在对照变体时，未分配桶归入对照组，返回完整的
`SdkAssignment`。注意 `assignment.assign` 服务端响应用空字段表达同样状态
（`experiment_id: null` 或 `variant_key: null`）；SDK 在客户端把这两种
“无变体”情形都折叠成 `null`，因为对调用方而言语义完全相同。

未成功调用 `refreshConfig()` 就读取分配会抛出 `config_not_loaded`。刷新失败
（网络错误、非 2xx、超时、响应格式非法）不会覆盖上一份成功配置，已加载的
配置继续可用。

## 与 API / 自建分流器的一致性承诺

- 哈希规范钉死为：`${unitId}:${layerId}:${salt}` → UTF-8 → SHA-256 →
  前 8 个 hex 字符 → 无符号 32 位整数 → `% 10000`。
- 字段不转义、不 trim、不做 Unicode 归一化、不做大小写折叠；`unitId` 内的
  冒号原样参与拼接，空串 `unitId` 合法。
- `salt` 是 layer 级属性，同一 layer 内所有实验共享，SDK 不生成也不解析它。
- 只有 `status = "running"` 的实验参与解析；实验与变体区间均为左闭右开
  `[start, end)`。
- 本包测试逐行校验 `bucketing-vectors/v1.json` 全部 100 条；任何实现差异都
  必须修复实现，不能修改 v1 向量。破坏性算法变更需发布 v2 并升级规范。

## `refreshConfig` / 轮询建议

- 在进程/服务启动时调用一次 `refreshConfig()`；之后建议用
  `startPolling(30_000)`–`startPolling(60_000)` 自动刷新，或订阅配置变更事件后
  主动刷新。
- 每个 layer 复用一个客户端实例，避免每次请求都拉配置。
- 记录返回的 `configVersion` 便于日志与实验分析对账。
- 刷新失败保留旧配置；下一轮重试即可，不要因此拒绝业务流量。
- `token` 应只存在于服务端环境变量中，不要打包进浏览器代码。

## 发布

本包已为 npm 发布就绪（不再是 workspace 私有包）：`private` 已移除，
`publishConfig.access = "public"`，`files` 仅包含 `dist`、`README.md` 与
`LICENSE`（AGPL-3.0 随包分发）。实际发布由维护者手动执行，CI 不自动发布：

```bash
pnpm --filter @trafficlab/sdk build
(cd packages/sdk && npm publish)
```

发布前用 `npm pack --dry-run` 确认 tarball 只含 `dist/`、README 与 LICENSE。

## 开发

```bash
pnpm --filter sdk test   # 100 条向量 + 客户端行为
pnpm --filter sdk build  # 输出 dist/（ESM + .d.ts）
```
