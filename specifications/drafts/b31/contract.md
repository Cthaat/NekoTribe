# B3.1 Web Push 订阅、通知偏好与免打扰、帖子串联、自定义列表与异步数据导出契约（Draft）

> R10 基线为 250 个操作与 113 步迁移。D1 在原迁移后追加 114–117，见 [B3.1 结构目录](../../requirements/b31-persistence-schema-catalog.json)。导出接口见[本模块 OpenAPI](openapi.json)。本目录 migration.json 只保留历史草案，不用于部署。
> 三端 B3.1 路由默认开启。分别设置 `NUXT_B31_ENABLE=0`、`GO_B31_ENABLE=0`、`RUST_B31_ENABLE=0` 关闭对应服务的入口。未设置或值不等于字符串 `0` 均开启。
> 导出队列和 Go 浏览器单次验证独立控制，`NEKO_B31_EXPORT_QUEUE`、`NEKO_B31_PUSH_CHECK` 保持未设置或 `0`，仅在专门授权的隔离验收中按需设为 `1`。短信、Pro 支付、正式推送投递保持关闭，不随路由开启。

## 1. 通用响应与认证约定

- 所有 B3.1 端点均要求已认证用户（`Bearer` Token 或有效会话 Cookie），未认证统一返回 HTTP `401` / `code: 40101`。
- 所有 B3.1 API 响应统一携带 `Cache-Control: private, no-store`。
- 标准成功封套：`{ "code": 200, "message": "success", "data": ..., "meta": null | { ... } }`。
- 标准错误代码：
  - `40101`：未认证或会话无效
  - `40401`：目标不存在或无权访问（用于防枚举隔离，如非所有者删除 Push 订阅、非所有者访问私有列表、非所有者查询/下载导出任务）
  - `40901`：状态冲突（同一用户并发创建超过 1 个活跃导出任务）
  - `41001`：资源已过期（导出包超过 24 小时下载 TTL 并触发产物清理）
  - `42201`：请求参数、配额、SSRF 安全策略、密文密钥格式或双向拉黑规则校验失败

## 2. 模块一：Web Push 订阅与推送偏好

### 2.1 Push 订阅端点
- `GET /api/v2/push/subscriptions`：列出当前用户的活跃 Push 订阅（隐藏完整私钥字段，返回 `id`, `endpoint`, `userAgent`, `createdAt`）。
- `POST /api/v2/push/subscriptions`：注册或幂等更新订阅：
  - `endpoint`：
    - 必填，UTF-8 长度 `1..=2048` 字节，禁止控制字符、空白字符或反斜杠 `\`。
    - 协议必须严格为 `https:`（拒绝 `http:`, `javascript:`, `data:` 等）。
    - 禁止内嵌认证凭据（`username` / `password` 或权威段含 `@`）。
    - 端口只允许省略或 `443`（拒绝 `:80`、`:8080` 等非常规端口）。
    - 禁止裸 IPv4 / IPv6 字面量（含十进制、八进制、十六进制与 IPv4-mapped IPv6 如 `[::ffff:127.0.0.1]`、`[::1]`）。
    - 主机名必须为合规公网域名（含至少一个 `.`，禁止 `localhost` 以及 `.localhost` / `.local` / `.internal` / `.home.arpa` / `.onion` 等内网保留后缀）。
  - `keys.p256dh`：无填充 URL-safe Base64（严格 87 字符），解码后必须为 **65 字节** 且首字节为 `0x04`（未压缩 P-256 公钥点）。
  - `keys.auth`：无填充 URL-safe Base64（严格 22 字符），解码后必须为 **16 字节** 认证密钥。
  - 配额与幂等性：单用户最多 **10** 个活跃订阅；相同 `(user_id, endpoint)` 执行幂等更新并刷新密钥与 `updatedAt`；超出 10 个新 endpoint 时返回 `42201`。
- `DELETE /api/v2/push/subscriptions/{id}`：仅允许订阅所有者删除；不存在或属于其他用户统一返回 `40401`。

### 2.2 通知偏好与免打扰（Quiet Hours）
- `GET /api/v2/notifications/preferences`：返回当前用户的通知偏好，未初始化时返回默认值（全部通知渠道默认 `true`，`quietHoursEnabled: false`, `quietStart: "22:00"`, `quietEnd: "07:00"`, `timezone: "UTC"`）。
- `PATCH /api/v2/notifications/preferences`：部分更新以下字段：
  - 布尔开关：`mentions`, `replies`, `likes`, `follows`, `directMessages`, `groupEvents`, `pushEnabled`
  - 免打扰字段：`quietHoursEnabled` (boolean), `quietStart` (`HH:MM`, `00:00`–`23:59`), `quietEnd` (`HH:MM`, `00:00`–`23:59`), `timezone`（合法 IANA 时区标识，例如 `UTC`, `Asia/Shanghai`, `America/New_York`, `Europe/London`）。
- 免打扰时间窗判定 `isInQuietHours(utcInstant, prefs)`：
  - 若 `!prefs.quietHoursEnabled`，返回 `false`。
  - 将 `utcInstant` 按 `prefs.timezone` 换算为本地分钟数 `m = hour * 60 + minute`；`start = toMinutes(quietStart)`, `end = toMinutes(quietEnd)`。
  - 当 `start == end` 时视作全天 24 小时免打扰（返回 `true`）。
  - 当 `start < end`（同日区间）：`start <= m < end`。
  - 当 `start > end`（跨午夜区间，如 `22:00` → `07:00`）：`m >= start || m < end`。

## 3. 模块二：帖子串联（Post Threads）

- `POST /api/v2/posts/threads`：原子创建包含 `1..=25` 条帖子的顺序串联：
  - 列表为空或超过 **25** 条返回 `42201`。
  - 单条内容规范化 UTF-8/长度遵循既定发帖规则（空白或超限返回 `42201` 并整串回滚）。
  - 全部帖子共享同一 `threadId`（正整数），`threadPosition` 严格为 `1..=N`，仅首帖可独立展示为串首，返回按 `threadPosition` 升序排列的帖子数组。
- `GET /api/v2/posts/{id}/thread`：给定串联内任一帖 ID，按 `threadPosition` 升序返回同一 `threadId` 的完整串联（严格过滤当前查看者无权查看/已删/被拉黑作者的节点；原帖不存在或不可见返回 `40401`）。

## 4. 模块三：自定义用户列表（Custom User Lists）

- `POST /api/v2/lists` / `GET /api/v2/lists` / `GET / PATCH / DELETE /api/v2/lists/{id}`：
  - 每名用户最多创建 **20** 个列表（超限返回 `42201`）。
  - `visibility` 枚举：`public` | `private`（默认 `private`）；`name` 长度 `1..=64` 字符，`description` 最大 `256` 字符。
  - 访问控制：非列表所有者读取或操作 `private` 列表一律返回 `40401`（防枚举）；修改/删除列表仅限所有者（非所有者对公开列表写操作返回 `40401` 或 `40301`，B3.1 统一推荐除公开只读外一律按所有者隔离）。
- `POST / DELETE /api/v2/lists/{id}/members/{userId}`：
  - 仅所有者可管理成员，单列表最多 **200** 名成员（第 201 名返回 `42201`）。
  - 双向拉黑校验：若所有者拉黑目标用户或目标用户拉黑所有者，禁止添加成员并返回 `42201`。
  - 重复添加同一成员保持幂等或返回当前成员记录，不重复计数。
- `GET /api/v2/lists/{id}/timeline`：
  - `private` 列表非所有者返回 `40401`。
  - 仅返回列表中活跃且未被删除成员发布的、对当前查看者可见（满足发帖可见性与双向拉黑过滤）的帖子，按时间倒序分页。普通帖使用 `fn_can_view_post`，串帖逐段检查公开、作者本人或有效关注者权限。每页重新核对列表归属、成员、账号及双向拉黑关系。
  - 不带参数保留 `data: Post[]`，至多 50 条。新端首屏使用 `?pageMode=cursor`，返回 `data: { items: Post[], nextCursor: string | null }`。后续页附加 `&cursor=<nextCursor>`。若旧服务首屏仍返回数组，按单页只读处理，不猜测来源。
  - `source` 为 `post`（普通帖）或 `thread`（串内成员），以 `source + id` 区分同号对象。仅 `thread` 可以用成员 `id` 请求串帖详情，并校验 `threadId` 和 `authorId`。旧的普通帖兼容字段 `threadId` 不能用来判断来源。普通帖的 `mentioned` 可见性仅在分页模式下返回。
  - 按数据库创建时间、来源（串帖优先）、编号三列降序。取 51 条，仅交付前 50 条，多出一条时以第 50 条为下页排他边界。游标为 `v1.<列表编号>.<43 位排序键>`，排序键包含 23 位时间（YYYYMMDDHH24MISSFF9）、1 位来源（串帖 1、普通帖 0）和 19 位左补零编号。客户端原样回传。游标只提供位置，不授予权限。错误模式、重复参数、非分页模式附游标、结构错误或跨列表游标返回 `42201`。

## 5. 模块四：异步数据导出（Async Data Exports）

- `POST /api/v2/account/exports`：发起导出任务：
  - `format` 枚举：`json` | `markdown` | `zip`（非法格式返回 `42201`）。
  - 并发限制：同一用户同一时刻最多 **1** 个 `pending` 或 `running` 状态的导出任务；存在活跃任务时再次发起返回 `40901`。
  - 旧任务为 `failed` 时可以立即重提，成功返回 HTTP 200 和新 ID。创建、查询和找回使用同一响应结构。
- `GET /api/v2/account/exports/{id}`：仅所有者可查（非所有者返回 `40401`）；若当前时间 `now >= expiresAt`，将状态转为 `expired` 并清理已生成的导出产物。
- `GET /api/v2/account/exports/{id}/download`：
  - 非所有者返回 `40401`。已过期（`now >= expiresAt` 或状态为 `expired`）清理产物并返回 `41001`。有效期内 `pending`、`running`、`failed` 均返回 HTTP 409 / `40901`，无文件。
  - 就绪未过期按格式返回内容：
    - `json`：`application/json; charset=utf-8`，含 `manifest`, `profile`, `posts`
    - `markdown`：`text/markdown; charset=utf-8`
    - `zip`：`application/zip`，标准 PKZIP 归档（含 `PK\x03\x04` 签名及至少 `manifest.json`, `profile.json`, `posts.json` / `posts.md`）。

### 导出任务响应

成功封套的 `data` 始终包含下列公开字段。时间使用 ISO-8601 UTC，末尾带 Z。

| Oracle 列 | JSON 字段 | 类型与语义 |
| --- | --- | --- |
| job_id | id | string，实际任务 ID |
| user_id | userId | integer，当前账号 |
| export_format | format | string，json / markdown / zip |
| status | status | pending / running / ready / expired / failed |
| created_at / expires_at | createdAt / expiresAt | string，创建时刻及其后 24h |
| artifact_bytes | artifactBytes | integer 或 null，仅 ready 有正值 |
| last_error_code VARCHAR2(64) | errorCode | string 或 null，failed 只允许 `EXPORT_FAILED`，缺失、未知值一律 null |
| failed_at TIMESTAMP | failedAt | string 或 null，仅 failed 可有 UTC 失败时刻，缺失或无效返回 null |
| attempt_count NUMBER(10) DEFAULT 0 NOT NULL | 不对外返回 | worker 在数据库记录的尝试计数 |

仅 `pending` 和 `running` 占用并发名额。达到重试上限，worker 写入 `failed`、脱敏短码和 UTC 失败时刻，清空文件与字节数，停止重试。查询仍返回 HTTP 200。其他状态两个失败字段均为 null。禁止写入或透传原始异常、SQL、堆栈、凭据。过期优先于失败。

### 队列方式与恢复入口

三套 API 的部署进程读取 `NEKO_B31_EXPORT_QUEUE`。仅值为 `1` 时入队。原有 B3.1 总开关仍生效。未配置队列时沿用请求内生成和写入检查。两个模式的任务状态、文件格式和下载地址相同。

- 在同一个 Oracle 库中，创建端先锁定账号，再检查活跃任务。排队成功仅提交带 `q1-` 前缀的任务元数据。响应为 `pending`、`artifactBytes: null`。时间取 Oracle UTC，24 小时从入队时开始。不要假设任务 ID 总是 32 位十六进制。
- 资料范围按处理进程领取任务时的数据库快照决定。文件清单 `exportedAt` 延用任务创建时间，不能据此推断队列等待期间的帖子是否包含在内。
- `GET /api/v2/account/exports/latest` 优先返回本人未过期的活跃任务，否则从未过期的 ready 和 failed 中按 createdAt 降序、id 降序取第一条。没有可找回的任务时返回 40401。响应包含具体 ID，刷新、下载都使用该 ID。下载路由不解析 latest。

#### 处理进程

混合部署由独立 Go 进程连接同一 Oracle schema 和 Redis，统一执行维护工作。各 API 进程设置 `NEKO_INPROCESS_SWEEPERS=0` 后不启动本机扫表。未设置或非字符串 `0` 保留原行为。该开关与是否入队相互独立。worker 读取 `NEKO_B31_EXPORT_MAX_ATTEMPTS`（默认 5，含首次尝试），API 不做重试计数。详见[部署说明](../../../docs/deployment.md)。

```sh
NEKO_B31_EXPORT_QUEUE=1 NEKO_B31_EXPORT_MAX_ATTEMPTS=5 nekotribe-go maintenance-worker
```

先验证处理进程，再逐一开启写入端。停用时先关闭写入端的入队开关，保留处理进程直到存量任务完成并清理。避免同时启动旧 export-worker 和统一 worker。

处理进程通过行锁跳过其他实例占用的任务。核对活跃账号、读取帖子及收藏、写入完整文件和字节数须保持一致。提交结果不确定时以数据库记录为准。失败计数须持久化，不能随文件生成事务一起丢失，也不能覆盖已就绪或已过期的结果。未达上限且未到期的任务可在后续轮次重试。到期的排队任务不再生成，已就绪的队列文件也会在扫描时清理。

真实隔离库还需验证跨实例竞争、断开连接后的锁释放、长文件写入及处理延迟。未验证之前保留默认关闭的配置。
