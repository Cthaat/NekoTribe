# dev-p4 最终交接与独立验收任务书

## 1. 一页总览与里程碑

**当前暂缓合入。** 下表记录四端 M6-clean 首轮快照，四条 M6 运行均于 2026-12-29 UTC 完成。M0、M1、M5-clean 均为 4/4 SUCCESS。M6 首轮 Go、Rust、Flutter 成功，Nuxt 失败。本收口提交一并交付跨端测试修复和本文，待 #391 CI 复验。复验须另记提交与运行号，保留首轮记录。四条 PR 均为 Draft。此次集成只推进联合分支，正式主线与本地主工作树均无本次写入。

| 端 | Draft | 联合分支 | 正式目标 | M6 tree |
|---|---|---|---|---|
| Nuxt | [#391](https://github.com/Cthaat/NekoTribe/pull/391) | `codex/joint/nuxt/dev-p4-infra` | `master` | `dbe91a89f75fe5c5a3eb73a3ddf545b239a68f19` |
| Go | [#389](https://github.com/Cthaat/NekoTribe/pull/389) | `codex/joint/go/dev-p4-infra` | `codex/go` | `8222d1f6f54bae576f8012b0ba529562d54a1463` |
| Rust | [#390](https://github.com/Cthaat/NekoTribe/pull/390) | `codex/joint/rust/dev-p4-infra` | `Rust` | `e5109301fcd01b41d7ab0daeb35d0da0b8786214` |
| Flutter | [#388](https://github.com/Cthaat/NekoTribe/pull/388) | `codex/joint/flutter/dev-p4-infra` | `Flutter` | `ca7ab865dbc7472c3b97bd8d0da6b70227098a0c` |

| 里程碑 | 端 | 完整 commit | GitHub Actions | 结论 |
|---|---|---|---|---|
| dev-p4-m0 | Nuxt | `33438fe63924b42abe135fd7c63b064ca87ef017` | [52430290497](https://github.com/Cthaat/NekoTribe/actions/runs/52430290497) | SUCCESS |
| dev-p4-m0 | Go | `6d0ac7db6db74c097e9b08171bd42296bae3ac3f` | [52430289735](https://github.com/Cthaat/NekoTribe/actions/runs/52430289735) | SUCCESS |
| dev-p4-m0 | Rust | `5f8f62da8914c0a06a3bc9773cceed309bf5d05b` | [52430290257](https://github.com/Cthaat/NekoTribe/actions/runs/52430290257) | SUCCESS |
| dev-p4-m0 | Flutter | `47b935e70bed4929fceac5092ea5e6486248ddab` | [52430289132](https://github.com/Cthaat/NekoTribe/actions/runs/52430289132) | SUCCESS |
| m1 | Nuxt | `2c572e12bc3718ffa729d9c32adf748e9b3ee95c` | [52438907570](https://github.com/Cthaat/NekoTribe/actions/runs/52438907570) | SUCCESS |
| m1 | Go | `ad88eda38b8c4acaa44e6f30b494d5f08882525c` | [52438512888](https://github.com/Cthaat/NekoTribe/actions/runs/52438512888) | SUCCESS |
| m1 | Rust | `b210c0c21bc7b8b9508fcc0ec6ed0e747aa3c50d` | [52437173094](https://github.com/Cthaat/NekoTribe/actions/runs/52437173094) | SUCCESS |
| m1 | Flutter | `1f084677c81532df50eced5defd9da2c8a44de9b` | [52436900491](https://github.com/Cthaat/NekoTribe/actions/runs/52436900491) | SUCCESS |
| m5-clean | Nuxt | `afef68a7fdc3931cafc23f0f91c6f825229abf6a` | [52448148362](https://github.com/Cthaat/NekoTribe/actions/runs/52448148362) | SUCCESS |
| m5-clean | Go | `71437826f77e7bdecf7f20dbf864f9508937b52c` | [52448146304](https://github.com/Cthaat/NekoTribe/actions/runs/52448146304) | SUCCESS |
| m5-clean | Rust | `53b0ba2684db2e69e1d57b39422f5d294aa41235` | [52448147795](https://github.com/Cthaat/NekoTribe/actions/runs/52448147795) | SUCCESS |
| m5-clean | Flutter | `1fc6d9f29d67221b2dbe3df9d8f2ce8ca6cc360a` | [52448149945](https://github.com/Cthaat/NekoTribe/actions/runs/52448149945) | SUCCESS |
| m6-clean | Nuxt | `5ff96652445bd7721519cc55fa3c2d90dcf14fc8` | [52450634098](https://github.com/Cthaat/NekoTribe/actions/runs/52450634098) | FAILURE |
| m6-clean | Go | `9100bad10eb725ece17fbda07a98ff0af1553516` | [52450632833](https://github.com/Cthaat/NekoTribe/actions/runs/52450632833) | SUCCESS |
| m6-clean | Rust | `257a578ce6b4776d7822e72fcef2c9db3d4637fa` | [52450634510](https://github.com/Cthaat/NekoTribe/actions/runs/52450634510) | SUCCESS |
| m6-clean | Flutter | `fffe08cadba152d312d67fd2c2aee13cf1c28c3a` | [52450632646](https://github.com/Cthaat/NekoTribe/actions/runs/52450632646) | SUCCESS |

**#391 首轮失败与修复。** 运行 `52450634098` 的 `contracts`、`automation / verify` 和 `gitleaks` 通过。`check` 在 `Check push endpoint ownership and Oracle schema upgrades` 步骤通过 32/33 项，唯一失败是 `tests/wave4-feedback-and-b31-oracle.test.mjs:257` 仍在 Flutter 的 `lib/features/users/presentation/profile_screen.dart` 单文件查找 `getMutualFollowing`。P5 拆屏已将调用移至同目录 `profile_controller.dart`。本提交改为同时校验 Dart 分部声明、页面状态类继承关系和控制器通过 `usersApiProvider` 为当前用户发起的调用。后续步骤以本提交 CI 复验为准，离线测试不证明真实 Oracle 迁移已执行。

**固定快照。** OpenAPI 250 操作，检查 6,573 处 schema，缺口 0。`specifications/parity.json` 的 447 份共享文件对应 Go 447、Rust 447、Flutter 327 份副本，合计 1,221 份摘要一致。四树预检 `prestaged=[]`，`unreviewed=0`。Nuxt 客户端 256 个脚本，最大 484,918 B，预算 500,000 B。四端以各自 M0、M1 为起点到 M6 分别用 Gitleaks 8.30.1 扫描，8 次均无命中。

冻结 RAG 数据集共 60 题，SHA-256 为 `704150f06233fc6b2133f66ff7e707e052cbf25afca8d8817d5c7da0948215b4`。M0 至 M6 的 `experiment/cases.json`、`experiment/corpus.json` 与 `experiment/review/` 无变更。本文路径默认相对所述端的仓库根，`experiment/` 相对本文目录。

## 2. 能力交付清单

### Phase 4 · D1–D5

- **D1 后台维护。** Go `internal/server/maintenance_worker.go` 将导出、媒体删除、分片对账、通话历史清理、封禁到期和帖子草稿清理合为六项可选任务。`export-worker` 兼容旧入口，仅执行导出。R8 任务达到尝试上限进入 `failed`，不再以待处理任务阻塞下一次申请，避免反复 40901。Web 和 Flutter 展示脱敏错误并允许重新导出。独立进程接管时要交接扫描权，见第 4 节。
- **D2 群知识索引。** 三端在变更文档的事务内写 `n_knowledge_index_outbox`，删除也用删除前快照生成非空 `version_digest`。入口分别见 Nuxt `server/services/v2/group-knowledge-docs.ts`、Go `internal/server/b23_knowledge_docs_repository.go`、Rust `src/ai/group_docs_write.rs`。`scripts/knowledge-index/outbox-sync.mjs` 核对租约、版本和审批，处理迟到事件及分组重建。失去租约不得结算，审批缺失不得外发。
- **D3 离线推送。** A08 扩展 `n_push_subscriptions` 的 `platform`、`device_token VARCHAR2(4000 BYTE)` 和唯一索引 `uq_push_device_token`。Web 端点仅公开 origin 和 `endpointHash`，原生存储占位为 `native:<id>`。`n_push_delivery_outbox` 的 `uq_push_delivery_target` 是三列唯一约束，按 `(notification_id, user_id, subscription_id)` 防重。Go `push-worker` 遇失效响应（含 410）清理匹配的旧订阅，避免撤销已替换的注册。Flutter 原生桥默认关闭。
- **D4 网关与准入。** `nginx/gateway.conf.template` 对照 `nginx/nginx.conf` 和 `nginx/nginx.compose.conf` 校验分流，普通请求体上限 64m，专用上传路径 528m。三后端共同覆盖 nosniff、来源策略及私有 API 缓存限制。Nuxt `server/plugins/05-security-headers.ts` 单独负责页面 CSP，默认 Report-Only，只有成功的聊天 HTML 开放设备权限。三端按 `specifications/requirements/rate-limit-policy-v1.json` 的 25 个向量对齐。按 auth、ai、transfer、write、read 顺序匹配，分别为 10/60s、10/60s、10/60s、40/10s、100/10s。Redis 不可用时前两档拒绝分发，HTTP 503、业务码 50301、`Retry-After: 1`。后三档继续鉴权和业务配额检查。
- **D5 追踪。** Nginx 转发 `traceparent` 和 `X-Request-Id`。Nuxt `server/middleware/00-trace-context.ts`、Go `internal/server/trace_context.go`、Rust `src/middleware/request_id.rs` 验证入站上下文并返回请求标识。核对合法 v00 沿用 trace ID、更换 span ID，异常输入重建。Nuxt 用 `trace_id` 关联访问日志和 AI 审计。Web `app/composables/useApi.ts`、Flutter `lib/core/network/api_client.dart` 处理请求 ID，未据此推断两个客户端均能主动创建 W3C 父跨度。禁止记录凭据、推送端点和私密正文。

| 指标来源 | 已核实的 Prometheus 名称 | 采集边界 |
|---|---|---|
| D1 Go · 5 | `export_jobs_pending`、`export_jobs_failed_total`、`media_delete_outbox_backlog`、`multipart_expired_cleaned_total`、`worker_heartbeat_timestamp_seconds` | `internal/server/maintenance_metrics.go`，按独立进程检查心跳 |
| D2 Nuxt 脚本 · 3 | `knowledge_index_outbox_backlog`、`knowledge_index_sync_lag_ms`、`knowledge_index_outbox_dead_total` | 成功轮次输出中的 `prometheus` 字段，需要采集桥接 |
| D3 Go · 6 | `push_delivery_sent_total`、`push_delivery_retried_total`、`push_delivery_gone_cleaned_total`、`push_delivery_dead_total`、`push_delivery_dropped_total`、`push_delivery_outbox_backlog` | `internal/server/push_delivery_worker.go` 渲染，由 `internal/server/observability.go` 接入 |

`docs/observability/alerts.yml` 实数为 **16 条规则**。`docs/observability/grafana-dashboard.json` 实数为 **18 个面板**，较早期 16 个多索引积压和推送与分片清理两个面板。`tests/observability-rules.test.mjs` 对齐指标和查询。参阅[兼容矩阵](../../operations/release-compatibility-matrix.md)及[隔离恢复手册](../../operations/dr-recovery-runbook.md)，无样本不得读作零积压。

### Phase 5 · P5.1–P5.3

| 范围 | M5-clean → M6-clean 的核验结果 |
|---|---|
| Nuxt 页面 | `chat.vue` 3,366→348，`groups/posts.vue` 1,287→421，`tweet/[id].vue` 1,188→397，`account/posts.vue` 1,152→462，`meow.vue` 379→211。路径相对 `app/pages/` |
| Nuxt 组件 | `ChatRoom.vue` 1,132→579，`GroupManageModal.vue` 1,804→363，`TweetComposer.vue` 1,470→552，`TweetCard.vue` 1,159→374，`AccountHeaderCard.vue` 1,156→427，`OverAllPanel.vue` 1,157→507。路径相对 `app/components/` |
| 交互与渲染 | 11 个目标中原有 10 个超过千行，拆分后均 ≤579 行。`app/lib/liquid-glass/engine.ts` 3,196→1,477。检查键盘、ARIA、弹窗焦点恢复与减弱动效。`tests/acceptance/public-share-ssr.mjs` 覆盖帖子、用户、标签、群组四类公开实体和 OG 转义 |
| Flutter 本地化 | 官方 ARB 与 `flutter gen-l10n`，`lib/shared/i18n/app_localizations.dart` 3,663→75 行。两份 ARB 各 1,707 个消息键，中英键集零差异。`scripts/check_arb_l10n.dart --baseline` 的旧版字节对照覆盖 1,686 对，另 21 对是新增文案。英语元数据 `x-legacy-message-id` 保持旧键映射，扫描无命中 |
| Flutter 体验 | 拆分 17 个长屏幕及组件，Discover 与桌面 Ctrl+K 联动，历史按服务端和用户隔离。`test/accessibility/a11y_scale_semantics_test.dart` 覆盖大字号语义，真机读屏另验 |

### Track B · 一致性、隐私与实验

1. `server/services/v2/media-delete-outbox.ts` 在认领前按 `store_kind`、`store_id` 筛选，结算再核对租约。Web `app/components/AppGlobalSearch.vue` 按站点本地存储与账号隔离，Flutter `lib/features/posts/presentation/search_screen.dart` 按端点和用户隔离。两端丢弃来源不明的旧历史键，换号要验证迟到响应。
2. Nuxt 和 Go 在未读缓存有效命中时跳过计数聚合，仍须验证变化和权限。Nuxt 核对 SCN 与时间边界，校验失败回源。Go 开关与 Nuxt 不同，见第 4 节。
3. SentimentFlow 是审核与群运营的可选信号。离线覆盖停用零调用、404、超时与恢复。按 `specifications/requirements/ai-sentiment.json`，连续三批失败后熔断，30 秒后可重试。主流程独立运行。
4. RAG 按同题计算 index 减 lexical 的差，`scripts/knowledge-evaluation/score.mjs` 固定种子 20261229，有放回重采样 10,000 次，取 2.5% 和 97.5% 分位数。分别报告 Hit@1、Hit@5、MRR@5 及适用样本数。区间只反映题目抽样波动。
5. 三后端频道发送支持可选 `Idempotency-Key`。验证同主体、同频道和同正文的重试只写入、广播一次，换正文冲突，撤权后不能回放。无键仍走兼容路径。

### Phase 6 · P6.1 审核与 P6.2 可选包

A09 复核原 13 项需求与 497 条来源。M6 共 165 项功能、201 个场景、532 个服务端来源、521 条来源审核。相对 M5-clean，三端各新增 20 份共享文件并更新 `contracts/requirements/ai-sentiment.md`。审核、来源和客户端范围均无未审项，`accepted=0`、`ready=false` 仍要求正式证据。

| 包 | 当前交付边界 | 关闭与验收重点 |
|---|---|---|
| A 社交 | Nuxt、Go 的封面、到期状态、普通帖回应领域逻辑及 Web、Flutter 组件 | 默认 404/40401。校验换绑、过期、拉黑和等待锁时撤权。未宣称所有路由和数据库适配已上线 |
| B 短信 | 三后端支持 mock、aliyun、tencent、twilio | 默认 50101，不写验证码。启用后验证号码别名共享冷却、日配额和失败脱敏 |
| C 转发 | Nuxt `server/services/chat/forward-policy.ts` 与 Go `internal/server/chat_forward_policy.go` 已有决策层。Rust `src/chat_message_send.rs` 保留转发字段拒绝路径 | 默认 40001。三端应对拍双向拉黑、来源权限、最多 3 层和 4,000 UTF-8 字节、跨域副本脱敏、删除后拒绝新转发和旧副本占位。Rust 启用态及端到端发送仍须补证 |
| D Pro | Nuxt 沙箱路由、Go 状态机、Web 和 Flutter 可选界面 | 默认 501。验 HMAC-SHA256、时间窗、重复事件零副作用、周期末取消和 Free 回落。仅模拟零金额，保留真实用量与 BYOK |

## 3. 增量数据库迁移权威清单

以 `server/database/schema-definition.mjs` 和 `node scripts/migrate-db.mjs --plan` 为准。此提交没有 `server/db/migrations/` 目录。按 `plan.flatMap(group => group.steps)` 顺序，对 `JSON.stringify` 的 UTF-8 字节取 SHA-256，不附加换行。

- M0 前 113 步原定义和校验值未变，摘要 `d8e8f77248b2d00348363604f9f48f842949abdc99cfdc9be6f3b4acf2e76ae6`。
- 全部 127 步摘要 `7c511fe37eaeb2c253fd1a6721c66f0603439ad25fedf9be59434e6dc1e84793`。B3.1 `specifications/requirements/b31-persistence-schema-catalog.json` 为 revision 4，主特性 18 步、知识出箱 3 步、推送投递 7 步，共 28 步，已计入总计划。
- Step 122 使用 `p4-d3-push-device-col-v1`，避免迁移编号与摘要相邻引起 Gitleaks 误报，实际列名不变。若环境记录过旧标识，停止自动升级并核对迁移账本，不直接改写历史。

| Step | Migration ID | Kind | 对象 | Checksum · SHA-256 | 模块 |
|---:|---|---|---|---|---|
| 114 | p4-d1-export-attempt-count-v1 | column | N_ACCOUNT_EXPORT_JOBS.ATTEMPT_COUNT | b31476236287675e0d7ffe146c9f1cddcd6c8d87ff19604fe0c90d0b582474ae | D1 |
| 115 | p4-d1-export-last-error-code-v1 | column | N_ACCOUNT_EXPORT_JOBS.LAST_ERROR_CODE | 13afe3965f05e57bddb26c43f95f3ea7a667c6b1dd631c536a3437120b2eac19 | D1 |
| 116 | p4-d1-export-failed-at-v1 | column | N_ACCOUNT_EXPORT_JOBS.FAILED_AT | 9f631e279fed5784e50450db083cdac118bcb4ede98b9adfe9d2b3b3113a8f26 | D1 |
| 117 | p4-d1-export-status-failed-v1 | constraint | CK_EXPORT_JOBS_STATUS | 2d90733bc8a0c6e2072a5a7c0bfd0d3a76b2f1cefde356a45402bacd514e1066 | D1 |
| 118 | p4-d2-knowledge-index-outbox-table-v1 | table | N_KNOWLEDGE_INDEX_OUTBOX | 2e45ac434a3a0aaa972ae73978a81269a0be4390c9ce1d0c1a61231e7f553a08 | D2 |
| 119 | p4-d2-knowledge-due-idx-v1 | index | IX_KIO_DUE | 910a265eba575447b879fae0e4fe60070db66f2c146ab25dbf7b7e0ee8c448f5 | D2 |
| 120 | p4-d2-knowledge-lease-idx-v1 | index | IX_KIO_LEASE | f34a86cf209432e0cbc3cc8e0128af90b74af8a29a1a4a3e3225263136fe2d09 | D2 |
| 121 | p4-d3-push-platform-v1 | column | N_PUSH_SUBSCRIPTIONS.PLATFORM | b9e8d758f54d0bb3fc9e1152869044e12e7e29599c2874ac5d484b5ae14d6836 | D3 |
| 122 | p4-d3-push-device-col-v1 | column | N_PUSH_SUBSCRIPTIONS.DEVICE_TOKEN | 06a6652c4d7f71088041835f358199a45d30cf4873b189d24df96ba976a4e2c8 | D3 |
| 123 | p4-d3-push-device-unique-v1 | index | UQ_PUSH_DEVICE_TOKEN | 9dd7f06028f21329d2411122a5c521d7cbe1adce39bbd4d4194348f77ad5773a | D3 |
| 124 | p4-d3-push-delivery-outbox-table-v1 | table | N_PUSH_DELIVERY_OUTBOX | 317b17aa3c569338dcabc23488de94af86d02c99b57eaa7349b01dd20473632a | D3 |
| 125 | p4-d3-push-due-idx-v1 | index | IX_PDO_DUE | d9d06885973165b28bfc4d77dcb6a65b9f028c837b82c41bbae65d9b723f2175 | D3 |
| 126 | p4-d3-push-lease-idx-v1 | index | IX_PDO_LEASE | 5d5025e14af9d2b7e9a083bc5c773e70cc6c358fc8c52ad001d54750525708a1 | D3 |
| 127 | p4-d3-push-expiry-idx-v1 | index | IX_PDO_EXPIRY | f5b850a5d977bb480b27e0d7af902819a7199e5745c25e9be6f3eb7950c142e3 | D3 |

## 4. 环境变量、编译开关与默认状态

先读 Nuxt `.env.example`、`env.example`、Go 与 Rust 各自的 `env.example`。部分参数仅由源码读取。Flutter 在 `lib/` 内用 `bool.fromEnvironment` 编译，未提供独立 `env.example`。下表写明未配置时的行为，密钥只由隔离环境注入。缩写 N、G、R、F 分别代表 Nuxt、Go、Rust、Flutter。

| 端与作用域 | 变量 | 默认状态 | 启用或关闭方式及影响 |
|---|---|---|---|
| N/G/R 定时扫描 | `NEKO_INPROCESS_SWEEPERS` | 开 | 仅 `0` 停止进程内定时扫描。先确认独立任务覆盖，不要让新旧扫描器同时接管 |
| N/G/R B3.1 | `NUXT_B31_ENABLE`、`GO_B31_ENABLE`、`RUST_B31_ENABLE` | 各端开 | 各端 `0` 关闭 B3.1。相关出箱和消费还需单独开关 |
| N/G/R 导出 | `NEKO_B31_EXPORT_QUEUE` | 关，保留原生成路径 | `1` 排队，须有消费者。G 的 `NEKO_B31_EXPORT_MAX_ATTEMPTS` 默认 5，使用正整数 |
| G 维护 | `NEKO_MAINTENANCE_TASKS` | 空，维护入口拒绝启动 | 逗号分隔选择 `export,media-delete,multipart-reconcile,call-history,ban-expiry,post-drafts`，另支持 `push`。未知、重复或空列表拒绝启动 |
| G 私网监听 | `NEKO_MAINTENANCE_HTTP_ADDR` | 空，不监听 | 填入私网绑定地址后提供 `/healthz` 与 `/metrics`。N/G/R 的 `METRICS_TOKEN` 默认空，未配置时指标接口关闭，启用后按令牌鉴权 |
| N Compose | `GO_APP_IMAGE`、`GO_APP_ENV_FILE` | `nekotribe-go:dev-p4`、`./.env.go` | `docker-compose.yml` 中服务是 `maintenance-worker`，profile 是 `maintenance`，默认不启动。覆盖为已验证镜像与私密配置。显式传入任务列表并在 Compose 环境中设置导出队列 |
| N/G/R 推送入队 | `NEKO_PUSH_ENQUEUE` | 关 | `1` 才允许符合偏好和条件的社区通知入队 |
| G 推送发送 | `NEKO_PUSH_WORKER` | 关 | `1` 且 B3.1 开启时可选 `push` 或运行 `push-worker`。缺提供方配置的投递可能丢弃，禁止在生产队列演练 |
| G 外发凭据 | `NEKO_B31_VAPID_PUBLIC_KEY`、`NEKO_B31_VAPID_PRIVATE_KEY`、`NEKO_B31_VAPID_CONTACT`、`NEKO_PUSH_FCM_PROJECT`、`NEKO_PUSH_FCM_ACCESS_TOKEN`、`NEKO_PUSH_APNS_TOPIC`、`NEKO_PUSH_APNS_TOKEN` | 各组均无内置凭据 | 按渠道成组配置。未批准外发时保持发送关闭 |
| N 索引连接 | `AI_INDEX_ORACLE_USER`、`AI_INDEX_ORACLE_PASSWORD`、`AI_INDEX_ORACLE_CONNECT`、`AI_INDEX_QDRANT_URL`、`AI_INDEX_QDRANT_KEY` | 未设 | 出箱 Oracle 三项必需，访问向量库需 URL，未设可选 key 时不发送鉴权头 |
| N 索引审批 | `AI_B23_KNOWLEDGE_DOC_ACTIVE_PROFILE`、`AI_B23_KNOWLEDGE_DOC_GENERATION_APPROVAL_FILE`、`AI_B23_KNOWLEDGE_DOC_EMBEDDING_APPROVAL_FILE` | 无默认授权 | 活动配置使用绝对路径，生成与嵌入审批须匹配群和指纹。`AI_MODEL_CONFIG_FILE` 优先于 `AI_MODEL_CONFIG_JSON`，均未提供则审批链不成立 |
| N 页面 CSP | `NUXT_CSP_MODE` | 未设或未知为 Report-Only | `enforce` 强制，`off` 仅停用 CSP。`NUXT_CSP_CONNECT_ORIGINS`、`NUXT_CSP_MEDIA_ORIGINS` 默认无额外来源，`NUXT_CSP_REPORT_URI` 默认无上报地址 |
| N 未读 | `NEKO_CACHE_MODE`、`NEKO_UNREAD_VERIFIED_CACHE` | 示例 `shared`，验证缓存关 | 仅 `single-backend` 和 `1` 同时成立时启用。混合后端不得套用 |
| G 未读 | `NEKO_GO_UNREAD_SUMMARY`、`NEKO_GO_UNREAD_COHERENT_CACHE` | 两项默认开 | 任一 `0` 停用相应路径，缓存依赖摘要功能。见 `internal/server/config.go` |
| N/G/R 情绪插件 | `AI_SENTIMENTFLOW_ENABLED`、`AI_SENTIMENTFLOW_URL`、`AI_SENTIMENTFLOW_TOKEN` | 关，地址与凭据未设 | `1` 配合有效推理地址，按需提供凭据。关闭不应外呼 |
| N/G/R 短信 | `NEKO_SMS_PROVIDER` | 空或 `disabled` | 离线用 `mock`，真实提供方需审批。未知或不完整配置不得假报投递成功 |
| N/G 社交与转发 | `NEKO_VNEXT2_SOCIAL_ENABLE`、`NEKO_CHAT_FORWARD_ENABLE` | 均关 | 各自仅 `1` 启用相应服务层。不要将此变量套用于 Rust |
| N/G 订阅 | `NEKO_BILLING_SANDBOX_ENABLE`、`NEKO_BILLING_SANDBOX_WEBHOOK_SECRET` | 关，未指定共享密钥 | `1` 仅启用沙箱。密钥未配置时使用进程内随机值，显式值不足 32 字节拒绝启用 |
| F 编译 | `NEKOTRIBE_NATIVE_PUSH_ENABLED`、`NEKOTRIBE_VNEXT2_SOCIAL_ENABLED`、`NEKOTRIBE_BILLING_SANDBOX_ENABLED` | 均为 false | 逐项 `--dart-define=名称=true`，默认不启用原生桥、社交组件或沙箱。推送仍需真实平台提供方 |
| F 搜索 | `NEKOTRIBE_GLOBAL_SEARCH` | true | `false` 关闭全局结果入口 |
| Nginx Compose | `UI_NUXT_UPSTREAM`、`API_BACKEND_UPSTREAM`、`WS_BACKEND_UPSTREAM`、`MEDIA_BACKEND_UPSTREAM` | UI 默认 `http://host.docker.internal:3000`，API 回落 UI，WS 与媒体回落 API | 由 `docker-compose.gateway.yml` 分别指定可达的内部地址。`GATEWAY_BIND_ADDRESS` 和 `GATEWAY_PORT` 默认绑定 `127.0.0.1:30005`。裸模板需先替换变量 |

短信凭据清单按三端提供方实现交叉核对，默认均未设置。阿里云需 `NEKO_SMS_ALIYUN_ACCESS_KEY_ID`、`NEKO_SMS_ALIYUN_ACCESS_KEY_SECRET`、`NEKO_SMS_ALIYUN_SIGN_NAME`、`NEKO_SMS_ALIYUN_TEMPLATE_CODE`。腾讯云需 `NEKO_SMS_TENCENT_SECRET_ID`、`NEKO_SMS_TENCENT_SECRET_KEY`、`NEKO_SMS_TENCENT_SIGN_NAME`、`NEKO_SMS_TENCENT_TEMPLATE_ID`、`NEKO_SMS_TENCENT_SDK_APP_ID`，`NEKO_SMS_TENCENT_REGION` 默认 `ap-guangzhou`。Twilio 需 `NEKO_SMS_TWILIO_ACCOUNT_SID`、`NEKO_SMS_TWILIO_AUTH_TOKEN` 和 `NEKO_SMS_TWILIO_FROM`。

## 5. 离线证据与尚未验证的边界

| 来源 | 已有证据 | 解释范围 |
|---|---|---|
| Nuxt 汇合回执 | 预汇合 2,751 项通过，3 项可选集成跳过，另排除会创建依赖目录的驱动夹具。M6-clean 定向复验 431 项通过，`yarn typecheck --dotenv .env.example` 和分包检查退出 0 | 两次计数不相加。431 含 M5 同级三端快照，未覆盖 Flutter M6 的文件拆分。另有 Web 键盘、ARIA、焦点和离线 Chromium 验证回执，公开页 SSR/OG 用例待按 M6 四端重跑 |
| Go 汇总回执 | 3,188 项 race 测试通过，M6 Go CI 成功 | 区分独立 race 统计与 CI 的 `go vet`、`go test` |
| Rust 云端 | Linux Rust CI 成功，工作流指定测试集合和发布构建 | 不外推全平台或完整用例数 |
| Flutter 汇总回执 | 1,781 项与双开关 579 项，M6 Flutter CI 成功，含静态分析 | 保留两种运行口径，不相加。真机无障碍需独立证据 |
| 联合静态核验 | 第 1 节的四端 Git 对象、CI、契约摘要及 8 次扫描均可复查 | 文档分支不改变 M6 Run 的结果 |

**仍待实演。** Docker Compose 全栈启停、Oracle 23ai/Free 冷热迁移和 PITR、Redis 故障切换和集群限流、Qdrant 真实索引与三条件模型实验、双标注者裁决和冻结、FCM/APNs/Web Push 与短信真实外发、CSP 强制模式、线上指标采集告警、六格真机录屏和读屏验证。未经批准不得外发、扣费、连接生产库或修改正式分支。没有实测结果时，论文和简历只能报告实现范围与离线证据。

## 6. 独立测试服务器五阶段提示词

**从下行开始连同第 7 节复制给验收 Agent。**

你负责在独立验收服务器复核 Cthaat/NekoTribe 的 M6 快照。仓库为 https://github.com/Cthaat/NekoTribe.git 。仅使用新的隔离目录和测试身份，不接触生产。开始前核实可用磁盘至少 30 GiB，另给镜像、备份与构建缓存预留容量。准备 Git、Node 22（支持类型转换参数）、Yarn Classic、Go 1.26.9 与 C 工具链、Rust 1.95.0、Flutter 3.41.9、Android SDK、Chromium、Docker Compose、Gitleaks 8.30.1。实演还需隔离 Oracle、Redis、Nginx、Qdrant、Prometheus、Grafana 和获批模型。缺少条件只阻断相关项目。执行命令前核对目录，逐项保留退出码，不用全局遇错退出。

在同一父目录中将下面四条 Draft 分支分别检出至第一列小写目录。第三列为 M6 首轮基线。Go、Rust、Flutter 按该列分离检出。Nuxt 使用下列命令定位首次引入本文的收口提交，核对其唯一父提交等于 Nuxt 基线，且仅变更本文、同目录索引和 Wave 4 测试后再分离检出。逐端记录 `git rev-parse HEAD`、`git rev-parse HEAD^{tree}` 与最新分支头。若对象不可得或范围不符，停止该端并报告。

```text
nuxt codex/joint/nuxt/dev-p4-infra 5ff96652445bd7721519cc55fa3c2d90dcf14fc8
go codex/joint/go/dev-p4-infra 9100bad10eb725ece17fbda07a98ff0af1553516
rust codex/joint/rust/dev-p4-infra 257a578ce6b4776d7822e72fcef2c9db3d4637fa
flutter codex/joint/flutter/dev-p4-infra fffe08cadba152d312d67fd2c2aee13cf1c28c3a
```

```bash
cd nuxt
base=5ff96652445bd7721519cc55fa3c2d90dcf14fc8
fix=$(git log --first-parent --diff-filter=A --format=%H "$base..origin/codex/joint/nuxt/dev-p4-infra" -- docs/plans/ai-community/14-dev-p4-final-handoff.md)
test -n "$fix" && test "$(git show -s --format=%P "$fix")" = "$base" && git diff --name-status "$base" "$fix"
# 人工核对上述三条路径，确认无误后再执行
git switch --detach "$fix"
cd ..
```

**阶段 1 · 全量构建与单测。** 在对应根目录逐行运行，先完成依赖安装。核实 Nuxt 的 `.env.example` 只用于构建及类型检查，真实秘密不进日志。对四个固定提交分别查询 GitHub CI，单列 Nuxt 与 Flutter 资料页拆分的跨端断言结果。

```bash
(
cd nuxt || exit 1
yarn install --frozen-lockfile
node scripts/contracts.mjs check --workspace-root ..
node scripts/parity.mjs check --workspace-root ..
node scripts/check-a09-audit.mjs
node scripts/migrate-db.mjs --plan
yarn typecheck --dotenv .env.example
node --experimental-transform-types --test tests/*.test.mjs server/utils/*.test.ts
yarn build
node scripts/check-client-chunks.mjs
node --test tests/acceptance/public-share-ssr.mjs

)

(
cd go || exit 1
go mod verify
go vet ./...
go build -o nekotribe-go ./cmd/server
go test -race ./...

)

(
cd rust || exit 1
cargo build --locked --release
cargo test --locked

)

(
cd flutter || exit 1
flutter pub get
flutter gen-l10n
dart scripts/check_arb_l10n.dart --baseline
flutter analyze --no-fatal-infos
flutter test
flutter build web --release
flutter build apk --release
)
```

构建和测试分别记账，禁止把前次产物当成新结果。缺 Windows 或移动平台工具链时单列跨平台构建待验。检查新旧能力关闭和开启两套用例，保存实际使用的编译开关。共享契约漂移、缺失或无法核实版本时，阻断关联联调。

**阶段 2 · 隔离设施与故障演练。**

1. 用独立 Oracle 23ai/Free 空库及测试用户，先备份并核实恢复点。仅在确认目标后，于 Nuxt 执行 `node scripts/migrate-db.mjs --apply`，再执行 `node scripts/migrate-db.mjs --check`，重复两步核验无重复 DDL。另用 113 步快照验证升级和中断续跑。核对 127 步及 Step 122。Oracle DDL 隐式提交，失败要对账，禁止用事务回滚承诺恢复。按 `docs/operations/dr-recovery-runbook.md` 做隔离 PITR 并记录实测 RPO、RTO。
2. 将测试服务接至同一隔离 Redis、Oracle 与存储。验证 Compose 配置、启停及重启恢复。使用 `docker compose -f docker-compose.yml --profile maintenance config --services` 核实服务名。专用环境文件明确任务列表，导出队列需同时启用。Go 根目录逐项运行 `./nekotribe-go maintenance-worker --once`，确认导出、媒体删除、分片对账、通话历史、封禁到期及草稿清理。分片需测试 S3 绑定，通话历史需启用相应能力。注入可控导出故障至上限，确认 failed、脱敏重导及无重复领取。
3. 先校验 Qdrant 连接、群范围、模型配置及双审批。按 `docs/operations/dr-recovery-runbook.md` 预置活动集合与标记，执行 `node scripts/knowledge-index/outbox-sync.mjs --once`，再以实际获批群号执行 `node scripts/knowledge-index/outbox-sync.mjs rebuild --group "$GROUP_ID"`。验证更新、删除、旧事件、租约过期和撤权，核对文档与索引。无审批时仅测试拒绝访问。
4. 在受控测试接收端验证 `./nekotribe-go push-worker --once`、重复入队、410、死信及替换注册保护。先模拟，不默认向真实设备或短信供应商发送。分别记录 Web Push、FCM、APNs 与短信获批实发或阻断原因。沙箱回调测试过期、篡改和并发重放，全程零真实扣费。
5. 网关轮换三个 API 上游，核对安全头、上传、WebSocket、断流和重连。验证共享计数及 25 向量，断开测试 Redis，复核 auth/ai 的 503、50301 和 `Retry-After: 1`，再恢复并验证切换。以同一合法父上下文和畸形输入分别贯穿代理、后端、AI 审计和客户端，比较实际返回头，报告未透传段。按 `docs/observability/prometheus.example.yml` 配置独立实例和脚本采集桥，载入规则和面板，触发并恢复告警。记录样本、时间及缺失序列。

**阶段 3 · 真实模型和独立双标。** 在 Nuxt 阅读 `docs/plans/ai-community/experiment/README.md`、`capture.md` 和 `report.md`。复核 `node scripts/knowledge-evaluation/score.mjs` 读出的数据集摘要等于 `704150f06233fc6b2133f66ff7e707e052cbf25afca8d8817d5c7da0948215b4`。组织独立 A/B 审阅，主持人保留映射和裁决。按 `labels.mjs` 的 check、prepare、freeze 顺序完成冻结，所有原始表与结果存仓库外私密目录。未经批准或缺双标时阻断模型采集。

从相同初始副本，对 lexical、index、outage 分别执行 initial、updated、deleted 三阶段，固定参与者、题序、模型与提示词。用 `capture.mjs` 留下观测、人工复核后用 `review.mjs` 生成各轮 scored.json。脚本均位于 `scripts/knowledge-evaluation/`。按实际路径设置四个目录变量后执行以下命令。

```bash
node scripts/knowledge-evaluation/score.mjs "$LEXICAL/results/scored.json" "$INDEX/results/scored.json" "$OUTAGE/results/scored.json" > "$PACKET/paired.json"
node scripts/knowledge-evaluation/report.mjs "$PACKET" "$LEXICAL/results" "$INDEX/results" "$OUTAGE/results" "$PACKET/report.md"
```

交付统计表、配对 Bootstrap 95% CI、分母、回退路径、时延与违规明细。空值、越权、没有有效索引命中或缺少裁决均不得写成成功。Nuxt 观测不能代替其他后端的实验数据。

**阶段 4 · 真机与浏览器。** 先观察 CSP Report-Only，核准来源后在隔离环境试 enforce 并保留回退。验键盘、焦点、ARIA、Flutter 200% 字号及系统读屏。录制 Web 与 Flutter 分别对接 Nuxt、Go、Rust 的 2×3 六格证据，注明版本、设备、能力开关与时间。覆盖换号历史隔离、禁用降级、导出重试、通知跳转、群权限撤销及公开页分享。只将可追溯的脱敏实测数字回填论文和简历草案。

**阶段 5 · 审批与合入。** 若任一必验项失败、阻断或待核实，保留 Draft，提交修复与重验清单。在四树布局的 Nuxt 根目录复核 `node scripts/parity.mjs release --workspace-root ..` 的正式证据要求。依照《四端双版预置合并方案》先验证旧、新两版兼容和回退，再复核四条 Draft 最新 SHA、CI、扫描和全部验收回执。全部通过并取得主人明确审批后，才可按批准顺序合入 Nuxt → `master`、Go → `codex/go`、Rust → `Rust`、Flutter → `Flutter`。本提示词本身不授权合并、发布或切换生产流量。

## 7. 统一分项回执

每个用例交一行记录，可用以下 JSON，也可按同字段输出 Markdown 表。每阶段分别汇总通过、失败、阻断、跳过与待核实数量。单项失败后继续其他独立用例，不越过数据安全、外发授权或版本依赖。证据只附脱敏摘要和受控路径，保留首个失败及修复后重跑记录。

```json
{
  "phase": 1,
  "case": "待填",
  "stack": "待填",
  "commit": null,
  "tree": null,
  "ci_run": null,
  "started_utc": null,
  "environment": null,
  "flags_without_secrets": [],
  "command_redacted": null,
  "exit_code": null,
  "status": "PENDING",
  "counts": {"pass": 0, "fail": 0, "blocked": 0, "skip": 0, "pending": 1},
  "expected": null,
  "observed": null,
  "evidence": [],
  "first_failure": null,
  "retest": null,
  "next_action": null
}
```

最后交付五阶段矩阵、阻断项责任端、建议重验命令、回退条件与是否具备提交审批的证据。不得用部分通过推算整阶段绿灯。
