# Security Policy

## 支持的版本

TrafficLab 目前处于 0.x。安全修复只保证进入最新的次版本；请始终升级到最新发布版。

| 版本 | 支持状态 |
| --- | --- |
| 0.2.x | ✅ 接收安全修复 |
| ≤ 0.1.x | ❌ 不再单独维护，请升级 |

## 漏洞报告

**请不要在公开 issue、讨论区或 PR 中披露漏洞细节、利用代码或真实凭据。**

优先使用 GitHub 的私密报告通道：

1. 打开仓库 <https://github.com/zecynx/TrafficLab> 的 **Security** 标签页；
2. 选择 **Report a vulnerability**（GitHub Security Advisory），提交受影响版本、
   复现步骤、影响评估与（如有）修复建议。

如果无法使用该通道，请先通过仓库维护者公开资料中的私密联系方式联系，并注明
「security report」，不要附带可直接利用的完整 payload。

我们会在确认收到后尽快回复，并在修复可用后协调披露时间；请在修复发布前保持报告私密。
以下问题尤其欢迎报告：

- 跨租户读取或写入、越权执行动作、绕过信任门禁 / demo 守卫；
- 会话或 token 泄露、鉴权绕过、凭据出现在响应 / 日志 / 导出包；
- 导出包包含密码哈希、token 哈希 / 密文、webhook URL 等应排除内容；
- SQL 注入、SSRF（姐妹项目 endpoint / webhook 转发）、CSV 公式注入；
- 拒绝服务（超大导出、无界内存、事件管线放大）。

## CREDENTIAL_KEY

姐妹项目（QueryJudge / CaseLoop）的 API token 使用 AES-256-GCM 加密后存入 D1，主密钥为
Worker secret `CREDENTIAL_KEY`：

- 生成：`openssl rand -hex 32`（64 位 hex）或 32 字节 base64；每个环境（默认 / demo /
  自建实例）使用各自独立的密钥。
- 写入：生产用 `wrangler secret put CREDENTIAL_KEY`；本地只放在被忽略的
  `packages/worker/.dev.vars`。**不要把密钥写进 `wrangler.toml`、代码、CI 日志或文档。**
- 未配置时 fail-closed：带 token 的 `link.create` / `link.update` 返回
  `503 encryption_not_configured`；已存在带 token 的连接调用 `link.test` 同样 503。
- 密文格式为 `enc:v1:<base64(iv)>:<base64(ciphertext+tag)>`；API 只返回 `has_token`，
  永不回显 token、密文或解密错误中的明文。
- **轮换影响**：已加密的 token 只能用写入时的同一密钥解密。更换 `CREDENTIAL_KEY` 会让
  既有密文全部不可用，需要在 `/links` 重新录入所有 token；`qj-sync` 在解密失败时保留
  在途追踪行并写入 `sync_error`，密钥恢复后可继续，不会误判为终态失败。
- 密钥泄露时：立即轮换 `CREDENTIAL_KEY`、重新录入 token、吊销相关 API token，并检查
  审计日志与出站请求记录。

## API token 与会话

- API token 形如 `tl_` + 64 位 hex，**只存哈希**，明文仅在创建时返回一次；泄露后立即在
  `/settings/tokens` 吊销。每人最多 20 个有效 token（已撤销的不计入）。
- token 完全继承所属用户的角色与租户，没有独立权限。Agent / 自动化应使用最小角色的
  专用账号，不要使用 `tenant_admin` 的长驻 token。
- `token.list` 默认只返回自己的 token，`all: true` 仅 `tenant_admin` 可用；
  `token.revoke` 只能吊销自己的 token，管理员例外。`token.create` / `token.revoke`
  为 session-only，不会暴露给 MCP 工具。
- 登录会话存 KV（`tl_session` cookie，7 天滑动过期）。用户带 `sessionVersion`：
  自助改密、管理员重置密码与禁用账号会递增版本，旧会话立即失效；API token 不受会话
  版本影响，仍按 token 自身状态生效。
- 信任策略对 Bearer token 强制生效：`confirm` 动作返回 `403 trust_requires_human`。
  `trust.set` 自身默认 `confirm`，token 不能自行放宽门禁。
- 生产环境务必通过 HTTPS 访问并保持 cookie 安全属性；不要把 token 放进浏览器代码、
  URL、前端日志或错误上报。

## 数据导出限制

租户导出（`GET /v1/tenant/export`，仅 `tenant_admin`）是数据出口，也是高风险面：

- **凭证永不出包**：导出包不包含 `users.password_hash`、`api_tokens.token_hash`、
  `link_configs.token_ciphertext`、`event_webhooks.url`；manifest 固定
  `credentials: "excluded"` 并列出 `redactions`。
- 姐妹项目 `endpoint` 只保留 `scheme://host/path`，去掉 userinfo、query 与 fragment；
  审计详情中命中的 URL / endpoint / token / secret 等键会再次脱敏。
- **20MB 上限**按未压缩 tar 计算（gzip 前），超限返回 `413 export_too_large`；
  导出在内存中构建，超大租户可能失败或占用较多 Worker 内存，不要对公开实例开放
  admin 权限。
- demo 账号调用导出返回 `403 demo_guarded`，避免公开演示被批量拖库。
- 导出成功会写 `tenant.export` 审计；审计行在归档构建之后写入，因此不包含在本次包内。
- 导出包含业务数据与审计日志，应按敏感数据保管：传输与静态存储都需加密，不要提交到
  仓库或粘贴到公开渠道。`report.export` 的 CSV / JSON 同样按实验数据管理。

## 部署与运维检查清单

- [ ] `CREDENTIAL_KEY` 已通过 `wrangler secret put` 配置，且未出现在仓库 / 日志中
- [ ] 生产使用独立 Cloudflare 账号与最小权限 API token；CI secrets 只授予发布所需权限
- [ ] 已按需配置 `NPM_TOKEN` / `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`
- [ ] demo 环境与生产环境使用不同 D1 / KV / Queue 与不同 `CREDENTIAL_KEY`
- [ ] demo 账号密码仍为公开演示值，未复用到真实租户
- [ ] 定期用 `wrangler d1 export` 备份，并验证备份可恢复
- [ ] 升级前阅读 [CHANGELOG](CHANGELOG.md) 与迁移说明；先迁移、再发布代码
