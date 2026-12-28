# B3.2 公开 OG / SEO 元数据与跨后端强 ETag 隔离契约（Draft）

> 本文记录草案设计。R10 的 250 个操作与 113 步迁移以[正式台账](../../README.md)为准。
> 三端 B3.2 路由默认开启。分别设置 `NUXT_B32_ENABLE=0`、`GO_B32_ENABLE=0`、`RUST_B32_ENABLE=0` 关闭对应服务的入口。未设置或值不等于字符串 `0` 均开启。
> 仅用于公开元数据。演示前检查匿名读取、可见性变更和 ETag 失效。开启路由不代表已完成部署验收。

## 1. 端点定义

- `GET /api/v2/public/og-meta?type=post|user|group|tag&id=<id>`
- 公开只读接口（无需登录即可访问）。
- 查询参数校验：
  - `type` 仅允许 `post`、`user`、`group`、`tag`；
  - `id` 必填且非空、无空白或控制字符；
  - 非法参数返回 HTTP `422` / `code: 42201`。
- 严格隐私与防枚举过滤：
  - 私有帖子、仅粉丝可见帖子、草稿、已删除或被封禁内容；
  - 私有账号 / 已停用账号；
  - 私有群组 / 已解散群组；
  - 不存在的目标 ID；
  - 以上情况**一律返回 HTTP `404` / `code: 40401`**，禁止泄露私有正文或私有媒体 URL。

## 2. 规范载荷与跨后端强 ETag 规则

- 成功载荷字段严格按字母序排列：`description`, `id`, `image`, `siteName`, `title`, `type`, `updatedAt`, `url`。
- 使用紧凑 UTF-8 JSON 序列化，不对 `<`、`>`、`&` 做 Unicode 转义（Go 需设置 `SetEscapeHTML(false)`）。
- 强 ETag 格式：
  `"${backend}-b32v1-${sha256_hex_16}"`
  其中：
  - `backend` 为 `"nuxt"` | `"go"` | `"rust"`；
  - `contract_epoch` 固定 `"b32v1"`；
  - `sha256_hex_16` 为规范 JSON 字符串 UTF-8 字节的 SHA-256 小写十六进制前 16 位。
- 响应头规则：
  1. 统一返回 `Vary: Authorization, Cookie, Accept-Encoding`。
  2. **无认证头（请求未携带 `Authorization` 与 `Cookie`）**：
     - 返回强 `ETag` 与 `Cache-Control: public, max-age=60, stale-while-revalidate=300`。
     - 若请求携带 `If-None-Match`：按逗号分隔成员逐一对比；仅当存在与本后端完全相等的强 ETag（拒绝 `W/"..."` 弱 ETag，拒绝其他后端前缀如 `"go-..."` 发给 Nuxt）时返回 `304 Not Modified`（空响应体，保留 `ETag`、`Cache-Control`、`Vary`）。
  3. **携带认证头（请求携带非空 `Authorization` 或 `Cookie`）**：
     - 一律返回 `Cache-Control: private, no-store` 与 `Vary: Authorization, Cookie, Accept-Encoding`；
     - 禁止返回 `304`，确保共享代理与浏览器缓存绝不缓存或跨会话串扰。
