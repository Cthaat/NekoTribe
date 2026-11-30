# B2.3 联合账本部署核对

[迁移草稿 #230](https://github.com/Cthaat/NekoTribe/pull/230) 的 head 为 `992eeb84794f0c9667ceb7d5fe6c1c7b33d25725`，base 为 [#222 R3](https://github.com/Cthaat/NekoTribe/pull/222) 的 `4a1ba286e80aa817dc1a04a08df86fa45dd827ee`。按同一目标 Oracle schema 的历史选一个固定输入。

| 历史 | 联合目录条数 | JSON SHA-256 |
| --- | ---: | --- |
| B2.1 + B2.2 | 83 | `64d499fb4872b7c75878530a765fce9f01f7bd44e546f9c8a4feea150e74d911` |
| B1.3 + B2.1 + B2.2 | 92 | `2f588dfcb99cd43456e9fbb23f8b309709a79721fa6ecac7606b95fe3df9870d` |

采用联合目录的 `migrationChecksums` 做全账本逐行验证。每个旧功能继续使用它原有的目录标识、版本、物理描述和必需的本功能已应用 ID。装配时先验证各原目录中的每个历史 ID、checksum 均包含且一致。未知 ID、已知 ID 的错误 checksum 或缺少本功能必需记录时，该功能仍失败关闭。

## Nuxt

- #224/#228 的 `server/database/readiness.ts:6–22` 经旧 `schema.mjs:211–234` 用默认定义生成全账本检查。实际旧入口包括 `server/models/v2.ts:46` 的媒体，`services/ai/conversation-store.ts`、`skill-config-store.ts`、`user-provider.ts` 及 public terms 权威读取与发布，以及用户设置、2FA、Passkey/OAuth、私信附加能力、群组/审核、帖子投票、草稿、Markdown 与置顶。候选构建应在该公共入口注入已选联合校验映射，继续按各功能描述检查物理形态。
- B1.3 部署还经 `multipart.ts`、`multipart-complete.ts`、`media-delete-outbox.ts` 和 `server/handlers/media-maintenance.ts`；B2.1 收藏及帖子历史经 `bookmark-collections.ts`、`bookmark-collection-items.ts`、`post-revision-read.ts`、`post-revision-write.ts`。组合时留存这些入口原本的功能定义及运维路径。
- B2.2 的 `chat-discovery-read.ts:50` 及 `call-history-schema.ts:7` 都调用 `requireFeatureSchema`，然后另核各自 2/6 条已落账记录。B2.3 频道摘要 `bc30de2e` 的 `channel-digest-evidence.ts:123` 也直接调用该公共入口，功能为 `chat-threads`。新群文档 `loadKnowledgeDocsMigrator(scope)` 仍需确切资源进入产物并经只读 adapter 接入，且同一部署的旧入口要先完成上面的兼容。

## Go

- 频道摘要候选 `fd46f829` 的 `internal/server/schema_readiness.go:356–434` 从传入的功能目录逐行比对全账本。旧入口有 `OracleSessions.Check*Schema`，另有直接调用的 `ai_conversation_store.go`、`ai_skill_config_store.go`、`ai_user_provider_store.go`、`media_upload_transaction.go`、`passkey_repository.go`、`github_oauth_repository.go`、`direct_message_extras.go`、`post_draft_repository.go`、`post_markdown.go`、`post_polls.go`、`profile_pinned_post.go`、`user_settings_repository.go`。
- `b22_catalog.go:27–68` 先验原 72 项文件摘要，再补 B2.1 八条为 80，服务 `chat_thread_schema.go`、通话历史读取/后台写入/维护/擦除。保留原文件摘要及功能必需步校验，将全账本期望统一改用已选联集。B2.1 的 `bookmark_schema.go`、`post_revisions_schema.go` 及公共检查器中 `matchingBookmarkStep` 的补缺逻辑也需统一。若部署 B1.3，`media_preview.go` 的独立目录以及旧 `schema_readiness.go` 从 mediaCatalog 逐项补缺的分支也需统一接入。

## Rust

- #229 `3648ed43` 的 `src/auth/readiness.rs` 中，旧 `catalog(feature)` 为各功能嵌入原目录，`validate_feature_snapshot` 仍逐行对账。实际旧调用包括 `auth/session_repository.rs` 的会话、媒体和设置，`auth/passkey/store.rs`、`auth/github_oauth/store.rs`、`ai/{conversation_store,skill_config_store,user_provider}.rs`，以及媒体上传、私信附件、帖子草稿/Markdown/投票、置顶和设置。候选需让这些入口也用经钉点验证的联合映射。
- `load_b22_catalog`（`readiness.rs:500`）在验证各 B2.2 功能文件后，`NEKOTRIBE_B22_COMBINED_LEDGER` 分支仍卡 80 项与旧规范化摘要。该分支服务 `chat_thread.rs:60`、`webrtc/history.rs:29`、`webrtc/durable.rs`、`webrtc/persistence.rs`；已选 83/92 必须同步接入并继续验证该功能自己的步骤和原文件。
- 如采用 B2.1/B1.3 业务组合，`f99621bc` 的 `NEKOTRIBE_B21_SCHEMA_CATALOG`、`NEKOTRIBE_B21_REVISION_CATALOG` 和 `c416672f` 的 multipart 目录输入都依旧按原摘要及目录身份加载。保留这些物理定义，统一其全账本期望；同时覆盖 bookmark list/filter/membership、post revision read/lifecycle 与 multipart 的运维路径。

## 实库前置

1. 对目标库逐条核定原记录及兼容性，固定 scope/目录原字节 SHA-256。存在 83 项集合之外的 B1.3 历史记录时用 92 项目录。若记录超出两套目录或 checksum 漂移，现场暂停并登记。
2. 新入口保持关闭，先完成所有仍连接该 schema 的旧路由、工作进程、管理员命令与回滚制品的兼容接线，回读制品摘要和所选目录。排空旧实例及连接。健康检查绿不能替代旧功能的账本读回，迁移前后分别见证旧功能及后台路径。
3. 独立整棒通过原 DBMS_LOCK 互斥显式 apply、只读 check，再 apply 一次并见证新增记录为零。留存旧行逐对一致、异常字典和账本零写入、请求无 DDL/DML/NEXTVAL 的回执。迁移后回滚只能回到能认同一联合目录的关闭功能制品，完成后再开启文档功能。
