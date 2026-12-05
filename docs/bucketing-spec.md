# TrafficLab 分桶规范 v1

状态：**稳定（v1，冻结）**
适用实现：TrafficLab Worker（服务端权威实现）、`@trafficlab/sdk`（本地分桶）、第三方自建分流器（Java / Go / Python 等）

本规范是 TrafficLab 的产品契约：同一个 `unitId`、`layerId`、`salt` 必须在所有实现中算出同一个桶。任何实现差异都属于缺陷，必须修复实现而不是修改向量。

配套测试向量：[`bucketing-vectors/v1.json`](../bucketing-vectors/v1.json)（仓库根目录，100 组）。实现完成后必须 100/100 通过。

---

## 1. 算法（钉死）

输入三个字符串：`unitId`、`layerId`、`salt`。输出一个整数 `bucket`。

1. **拼接**：按 `unitId`、`layerId`、`salt` 的顺序，用一个 ASCII 冒号 `:` 作为分隔符拼接：

   ```
   input = unitId + ":" + layerId + ":" + salt
   ```

2. **编码**：把 `input` 按 UTF-8 编码为字节序列。不做转义、URL 编码、trim、Unicode 归一化（NFC/NFD）、大小写转换或任何其他处理。
3. **摘要**：对字节序列计算 SHA-256，得到 32 字节（256 位）摘要。
4. **十六进制**：把摘要写成 64 个小写十六进制字符。
5. **截断**：取前 8 个十六进制字符（等价于摘要的前 4 个字节）。
6. **转整数**：把这 8 个十六进制字符按无符号 32 位整数解析，范围 `[0, 4294967295]`。
7. **取模**：对 `10000` 取模：

   ```
   bucket = uint32(input[0..8] as hex) % 10000
   ```

结果 `bucket ∈ [0, 10000)`，即 `0..9999` 的整数。

### 伪代码

```
function bucketFor(unitId, layerId, salt):
    input  = unitId + ":" + layerId + ":" + salt
    digest = SHA256(UTF8(input))          // 32 bytes
    prefix = BIG_ENDIAN_UINT32(digest[0..4])
    return prefix % 10000
```

取前 8 个 hex 字符与取前 4 个字节完全等价，因为一个字节恰好对应两个 hex 字符。实现者任选一种，但必须保证是**大端无符号**解释，不能带符号、不能反序。

### 语言要点

- **JavaScript / TypeScript**：`new TextEncoder().encode(input)` → `crypto.subtle.digest("SHA-256", bytes)` → hex → `Number.parseInt(hex.slice(0, 8), 16) % 10000`。
- **Java**：`input.getBytes(StandardCharsets.UTF_8)` → `MessageDigest.getInstance("SHA-256")`。用 `Long.parseLong(hex.substring(0, 8), 16)` 或按 `(digest[i] & 0xff)` 手动拼无符号 32 位；不要用有符号 `Integer.parseInt` 后直接取模。
- **Go**：`sha256.Sum256([]byte(input))` → `binary.BigEndian.Uint32(sum[:4]) % 10000`。Go 字符串按 UTF-8 字节处理，`[]byte(input)` 即规范要求的字节序列。
- **Python**：`hashlib.sha256(input.encode("utf-8")).digest()[:4]` → `int.from_bytes(..., "big") % 10000`，或 `int(hexdigest[:8], 16) % 10000`。

---

## 2. 拼接规则与冒号歧义（重要）

### 2.1 字段内容不转义

`unitId` 自身可以包含任意字符，**包括冒号 `:`**。规范要求直接拼接，**不转义、不编码**。

因此下面两组的拼接结果完全相同：

```
("a:b", "c", "d")  ->  "a:b:c:d"
("a", "b:c", "d")  ->  "a:b:c:d"
```

它们会得到同一个桶。这是规范的固定行为，不是缺陷。实现者**不得**为了"消除歧义"而转义冒号、改用长度前缀或改分隔符——任何此类"修正"都会导致分流口径漂移。

同理：

- 不 trim：`" user"` 与 `"user"` 是不同单元。
- 不做 Unicode 归一化：`"café"`（U+00E9）与 `"cafe\u0301"`（e + 组合重音）是不同单元。接入方应自行保证同一用户在存储与上报时使用同一种表示。
- 不做大小写折叠：`"User-42"` 与 `"user-42"` 是不同单元。
- 空串是合法输入：`unitId = ""` 参与拼接为 `":layerId:salt"`，不得报错或特殊处理。

### 2.2 salt 是 layer 级属性

- `salt` 由系统在建层时生成：16 个小写十六进制字符（`0-9a-f`），使用密码学安全随机源。
- 同一 layer 内的所有实验共享同一个 `salt`。这是同层实验互斥的结构性前提：一个 unit 在同一 layer 中只有一个桶，因此至多命中一个实验区间。
- 不同 layer 有各自的 `salt`，因此同一 unit 在不同 layer 中拥有互相独立、正交的分桶身份。
- 修改 `salt` 会重洗整个 layer 的桶分布，是低频运维操作，必须显式记录。
- 对哈希而言 `salt` 是不透明字符串：实现者原样参与拼接，不要解析成数字、不要规范化大小写。

### 2.3 unitId 的稳定性

规范不假设 `unitId` 的含义（用户 id、设备 id、会话 id、搜索请求 id 均可），但接入方必须保证：同一分析单元在实验期间使用同一个稳定的字符串。`unitId` 不需要跨 layer 唯一，也不需要全局唯一。

---

## 3. 桶与区间语义

分桶结果是一个桶号，区间决定业务归属。

- **桶空间**：整数 `[0, 10000)`，共 10000 个桶（`0..9999`）。
- **实验区间**：`[rangeStart, rangeEnd)`，左闭右开。同 layer 内所有实验区间互不重叠，占用桶总数不超过 10000。
- **变体子区间**：`[subStart, subEnd)`，位于所属实验区间内部；同一实验的变体子区间连续铺排、不重叠，正常配置下并集恰好等于实验区间（无缺口、无重叠）。若因历史数据或手工配置在实验区间内留下缺口，按下一节的 `unallocated` 规则处置。
- **命中判断**：`rangeStart <= bucket < rangeEnd`；变体同理 `subStart <= bucket < subEnd`。边界值属于区间起点一侧。
- **未分配桶**：实验区间内没有被任何变体覆盖的桶（仅可能由配置产生），按实验配置处理：
  - `unallocated = "control"`（默认）：归入对照组；
  - `unallocated = "none"`：不属于任何变体（即"不在实验中"）。
- **未覆盖的实验区间**：layer 中未被任何实验占用的桶是正常流量，不属于任何实验。
- **只有 `status = "running"` 的实验参与归属解析**；`draft` / `paused` / `concluded` / `archived` 的实验即使持有区间也不命中。

示例（layer `ui`）：

```
桶号:   0                        2999 3000                 4999 5000                9999
        |------ 实验 A [0,3000) -----|    |--- 实验 B [3000,5000) ---|    |--- 未分配 [5000,10000) ---|
```

一个 unit 的桶只可能落入 A、B 或未分配区之一，不可能同时命中 A 与 B——互斥由区间不重叠结构性保证，不依赖调度。

不同 layer 是独立桶空间：同一 unit 在 `ui` 层可能命中实验 A，在 `ranking` 层可能命中实验 C，两者互不影响，可以叠加。

---

## 4. 手算示例（真实值）

以下三组示例均来自 `bucketing-vectors/v1.json`，可直接用于核对实现。

### 示例 1：ASCII

```
unitId   = "user-42"
layerId  = "ui"
salt     = "9f2c1a7b3d4e5f60"

input    = "user-42:ui:9f2c1a7b3d4e5f60"      （UTF-8，27 字节）
SHA-256  = 4a483096fbec5159af0e86d2230ef326e0a522cf2a7494e70a54dda91d1abb6a
前 8 hex = 4a483096
uint32   = 1246245014                          （0x4a483096）
bucket   = 1246245014 mod 10000 = 5014
```

### 示例 2：中文

```
unitId   = "用户-张三"
layerId  = "召回"
salt     = "deadbeefcafebabe"

input    = "用户-张三:召回:deadbeefcafebabe"    （UTF-8，37 字节）
SHA-256  = 93589b869c6bccb93556b1c3244e99c8c07f208b1cfe984ef6b9b7982c36c4c6
前 8 hex = 93589b86
uint32   = 2472057734
bucket   = 2472057734 mod 10000 = 7734
```

注意 `用户`、`张三`、`召回` 都必须按 UTF-8 编码（分别占 6、6、6 字节），不能按 UTF-16 code unit 或 latin-1 处理。

### 示例 3：unitId 自身含冒号

```
unitId   = "tenant:user:42"
layerId  = "ranking"
salt     = "0a1b2c3d4e5f6071"

input    = "tenant:user:42:ranking:0a1b2c3d4e5f6071"   （UTF-8，39 字节）
SHA-256  = 1ac6ac5d4aaefd26a5ffdcda34b4d6d2485c413e90bfadd249ea659700f25d2d
前 8 hex = 1ac6ac5d
uint32   = 449227869
bucket   = 449227869 mod 10000 = 7869
```

`unitId` 中的两个冒号原样保留在拼接结果中，输入串共有 4 个冒号（`unitId` 内 2 个 + 分隔符 2 个）。即使去掉转义产生歧义，也**不得**对 `unitId` 做 URL 编码或转义。

---

## 5. 测试向量

### 5.1 文件

- 路径：仓库根目录 `bucketing-vectors/v1.json`
- 形状：

  ```json
  [
    { "unitId": "user-42", "layerId": "ui", "salt": "9f2c1a7b3d4e5f60", "bucket": 5014 }
  ]
  ```

- 恰好 100 行，覆盖 ASCII、中文、emoji、空串、含冒号的 `unitId`，以及空白与超长字符串边界。
- `bucket` 为 JSON 整数，范围 `[0, 10000)`。
- `v1.json` 冻结且不可原地修改。算法若有破坏性变更，必须发布 `v2.json` 并升级规范版本，不能覆盖 v1。

### 5.2 验收要求

任何实现都必须逐行校验：对每一行，用该行的 `unitId`、`layerId`、`salt` 计算桶，结果必须等于该行的 `bucket`。100 行全部一致才算通过；任何一行不一致都是分流口径漂移，必须修复。

除向量外，建议增加两项健壮性检查：

- **分布粗测**：用 10000 个递增 `unitId`（固定 layer/salt）分桶，按每 1000 个桶为一档统计 10 档计数，各档应接近 1000，极差（最大值 − 最小值）/ 1000 < 15%。
- **幂等性**：相同输入多次调用，结果必须完全相同。
- **空串**：`unitId = ""` 必须正常返回桶号，不得抛异常。

### 5.3 仓库内生成与校验（维护者）

```bash
# 生成模式：重新产出 bucketing-vectors/v1.json
GEN_VECTORS=1 pnpm --filter worker test test/bucketing-hash.test.ts

# 校验模式：读取已发布向量并断言
pnpm --filter worker test test/bucketing-hash.test.ts
```

> 生成逻辑位于 worker 测试的 Vitest global setup 中（Workers 测试沙箱的文件系统只读），输入由固定种子的伪随机序列构造，因此重复生成应得到字节级一致的文件。除确实要升级规范外，不要在常规测试中运行生成模式——它会把当前实现的结果写入发布文件，掩盖回归。`bucketing-hash.test.ts` 内还保留了三个文档示例的硬编码期望值，用于发现意外的向量重写。

---

## 6. 实现者 checklist

复制以下清单逐项确认：

- [ ] 按 `unitId + ":" + layerId + ":" + salt` 顺序拼接，分隔符只能是单个 ASCII `:`（0x3A）。
- [ ] 字段内容**不做**任何转义、URL 编码、trim、Unicode 归一化、大小写转换。
- [ ] 明确接受冒号歧义：`("a:b", "c", "d")` 与 `("a", "b:c", "d")` 输入串相同、桶相同。
- [ ] 空串 `unitId` 正常参与拼接，不特判、不抛异常。
- [ ] 使用 UTF-8 编码后的**字节**计算 SHA-256（Java：`StandardCharsets.UTF_8`；Go：`[]byte(s)`；Python：`s.encode("utf-8")`）。
- [ ] 使用标准 SHA-256，输出 32 字节摘要。
- [ ] 取摘要**前 4 个字节**（等价于前 8 个 hex 字符），按**大端无符号 32 位**解释。
- [ ] 对 10000 取模，结果范围 `[0, 9999]`；不要四舍五入、不要取绝对值、不要用浮点。
- [ ] `salt` 原样参与拼接（16 个小写 hex 字符由系统生成，实现方不生成、不解析）。
- [ ] 相同输入重复调用结果恒定（纯函数、无状态、无随机数）。
- [ ] `bucketing-vectors/v1.json` 100/100 通过。
- [ ] 分布粗测通过（10 档极差 < 15%）。
- [ ] 三个文档示例（5014 / 7734 / 7869）与自己的实现一致。

全部勾选后，你的分流器与 TrafficLab Worker、SDK 的口径即一致。
