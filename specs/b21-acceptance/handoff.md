# B2.1 整棒固定交接

本目录从权威 #184 `407835a9ed296ee8c4c059bc784a98f9be629ca9` 及其后继 #185 `037a5dc68c1a182f7186317b6c7d6aa91ca18c32` 取契约、目录及向量。11 个收藏场景以 #185 版本为准，其中 e490 在 #184 的十项上增加 `single-post-assignment-boundary`。10 个历史场景取 #185。各项按 Nuxt、Go、Rust 三端分派，跨栈按两个领域分别覆盖 9 个有方向的组合，包含 3 个同端对照。总数 81。两组跨栈用同一 Oracle，执行不同方向的写入和读取，配独立 trial。

## 当前候选与门禁

| 实现 | 当前草稿 | 本次登记的独立静态结论 |
| --- | --- | --- |
| Nuxt | #195 `9258ffb6032b8a9cbb2cacac039799c3a395d74a` → #196 `fa07e1004d072a62b0b76974495518c25364793b` | msg_0dc1cc35d8ba 确认目标级权限和 T25 缺表两项闭合。共享清单已依序接入，两个新 head 的本地 225 contracts/parity 已通过，GitHub Actions 无运行。 |
| Go | #194 `d1004245c9329234699f2d667d49fcceac11f5ae` | msg_f68161185c0f / msg_90facf3a4726 确认 T25/T28 静态闭合。输出前比较整份实时名单，其他审核人变化也可能拒绝当前在途页。 |
| Rust | #197 `b3d89deb289a201a6bcf41025de195c78a0ec5fe` → #198 `f99621bcf8aad1303ccae06c3f680df4452a62b2` | 目标分派、普通帖、ACL 时钟和 #185 T28 目录已复核。既有 Rust 严格目录须同步，#189 的混跑写许可/公共同义词例按独立证据处理。 |

完整祖先链、每个候选 head/tree、权威文件 SHA-256、正式四树头见 [candidates.json](candidates.json)。该包固定三组驱动及业务候选。重新执行须使用同一交接提交和现场收录的候选。正式 225、#184 231、#185 232 是不同版本。正式四树严格检查由原脚本运行。#184/#185 的候选 OpenAPI 与 opt-in 实现仍需显式路由对照，不能以正式 225 通过替代。Nuxt 启用 handler 在 `server/handlers/bookmark-collections` 与 `server/handlers/post-revisions/list.get.ts`。正式四树的原 contracts 与 parity 本地均通过。只枚举 `server/api/v2` 的显式候选严格检查实际首错为收藏夹 GET 缺显式源码路由。七项新增 Nitro 注册的实际路径与 blob 已逐一对账，严格失败、启用前的部署验证和正式通过分别记录。[固定门禁回执](gate-receipt.json)

## 仓内可直接运行的材料

- 复用 `scripts/contracts.mjs`、`scripts/parity.mjs`、收藏夹和历史各自的 schema catalog 校验脚本、迁移 `--plan`。计划断言 T28 五步及历史三步的 ID 和 checksum 完全匹配权威。四树原保护和 CI 保持。
- Nuxt 使用现有 `tests/post-markdown.test.mjs` 和 `tests/startup-safety.test.mjs`，另跑 typecheck/full。当前 #196 树未找到新增 B2.1 真库驱动，这两个定向文件的能力仅为 Markdown 和启动回归。
- Go 复用 `bookmark_collection_filter_test.go`、`bookmark_collections_test.go`、`post_bookmark_repository_test.go`、`post_revision_archive_test.go`、`post_revisions_test.go` 及同类旧回归。替身可给代码级 SQL/封套/零调用断言，Oracle 证据单列。Rust 使用 `cargo test --locked` 覆盖三个已存在模块的内嵌边界及擦除回滚夹具。仓内组见 `run-b21.py`。
- 观测采用 B1.2 `drivers/backend/backend-io.mjs` 的固定制品/身份/请求 ID/无重定向模式及 B1.3 `b13_recovery_references.py` 的按 trial 分源回读模式。HTTP 通用传输可复用。原 unread/media 场景本身与 B2.1 的字段不同，不能直接算 B2.1 已有执行器。

## 隔离部署及数据前置

- 保留每端默认 225 和启用候选，绑定 commit/tree、制品摘要、部署回执与 Oracle schema。Nuxt 使用一次性装配树，从 #185 取 `server/database/schema-definition.mjs`、`schema.mjs` 的原始 blob（依次为 028d489adb8f489bea1daf814e35cd40cf81d3ec、3ef87e37e97057c2e58f018e374a7c51a1cc31be），通过构建摘要，设 `NEKO_NUXT_BOOKMARK_COLLECTIONS_DRAFT=1` 与 `NEKO_NUXT_POST_REVISIONS_DRAFT=1`。运行许可分别是 `NEKO_BOOKMARK_COLLECTION_WRITES=1`、`NEKO_POST_REVISION_WRITES=1`。测试源码树保持干净。Go 使用 `NEKOTRIBE_BOOKMARK_COLLECTIONS=1`、`NEKOTRIBE_BOOKMARK_CATALOG`、`NEKOTRIBE_POST_REVISIONS=1`、`NEKOTRIBE_POST_REVISIONS_CATALOG`。Rust 使用 `NEKOTRIBE_B21_BOOKMARK_COLLECTIONS=1`、`NEKOTRIBE_B21_SCHEMA_CATALOG`、`NEKOTRIBE_B21_POST_REVISIONS=1`、`NEKOTRIBE_B21_REVISION_CATALOG`。
- 所有候选使用 #185 的合成目录原始文件。继续接流量的严格 Rust 验证器（包括内嵌目录）先接受合法新增 ledger ID 与 checksum，再由 DBA 宣布可迁移。启用前已证明旧收藏写端退出或具同协议，且正文写端、擦除入口已经同一帖锁。新旧混合负例只在可重置隔离部署执行。
- 每试次关联独有 owner、其他账号、普通帖、独立组帖 ID、代表性收藏和 LOB、复用安全的可撤销会话。限流夹具独立于其他试次。只读见证权限覆盖用户域表、Oracle 事务/锁及审计记录；故障注入权限只给批准的隔离控制进程。`N_POST_BOOKMARKS`、`N_BOOKMARK_COLLECTIONS`、`N_BOOKMARK_COLLECTION_ITEMS`、`N_POSTS`、`N_POST_MARKDOWN`、`N_POST_REVISIONS`、`N_SCHEMA_MIGRATIONS` 用于真实读回，DML/DDL 从独立请求级审计获取。行数没变也可能发生回滚写入，不能代替零 DML。
- 对有问题的账本形态，从可重置库或 DBA fixture 分别准备 T25 absent/ready/已记录缺表/别名，以及 T28 完全缺席、部分、同名本地对象、PUBLIC 同义词和账本不明。未来实际缺权限或不能搭建则按该试次 BLOCKED。T28 探针观察到明确缺席才允许旧 DML，T25 记录存在却缺表须在历史/正文/擦除第一个业务 DML 之前失败。DBA 保留显式迁移、首次提交、二次零新增的原始回执。
- 截止等点必须由 Oracle 时钟见证匹配读取 ACL 的采样与存储列精度。为各边界隔离种子、会话时区和清扫时钟，不能用客户端挂钟拼接。不同 SESSIONTIMEZONE 建立的请求须观察同一 UTC 规则。先证明读出的 younger/exactly/older 归类，再验证清理两次和单调修订号。
- 同账号竞争与同帖竞争用可观察屏障控制两种提交顺序，DBA 从 Oracle 证明锁对象、会话/事务标识及读到的先前版本。触发既有实际业务 DML 后再让操作失败，观察回滚及读后状态。看见事务已回滚不等于零 DML，本组要证明 DML 确实抵达。
- 审核轮换复用 B1.2 的部署名单能力，配置只读批准的不同实例映射。Nuxt 文件 `NEKO_UNREAD_MODERATOR_ACCOUNTS_FILE`，Go `NEKO_UNREAD_MODERATION_ACCOUNTS_FILE`，Rust `NEKOTRIBE_B12_MODERATION_ACCOUNTS_FILE`。必须同时有平台显式名单和当前同目标 `pending`/`flagged` 分派。安排连接池等待后轮换、已取得授权后输出前轮换、下一页三类。本人移除与仅移除他人各自试次，并记当前栈是否重读整个名单。测试回执须单列在途结果。
- 擦除交既有获准的本地 Oracle 操作方。Nuxt `node scripts/post-revisions-maintenance.mjs --erase-approved-post ID`，Go `./nekotribe-go post-revisions --erase-approved-post ID`，Rust `./nekotribe-backend post-revisions erase-approved ID`。另测硬删从权威 FK 同事务清除历史。Nuxt 的 `--purge` 和 Go/Rust 既有维护调度按自己实际窗口由 DBA 观察，不能用手写 DELETE 假装产品清理。批准、真实入口、事务和事后读回分别留证。

## 私有观测协议和缺件

`B21_SITE_FILE` 指向受控的私有 JSON，至少包含 `isolated: true`、不透明 `binding`、`deployments.<stack>.{head,tree,receipt}` 和 `sourceBindings`。所有证据源使用不同的不透明绑定。正式交接按 `candidates.json` 的各组 driver 文件集合及 SHA-256 调用项目内固定 CLI。组驱动未登记时，仅接受私有 `collector.{executable,sha256}` 的已钉定方案。只有实际钉定制品进入各行。收集器从 stdin 读取 `b21-observation/1`，它收到批次、试次、场景、权威向量摘要、所需字段名和部署回执。它应提前验证批准的隔离数据并使用真实请求和独立 Oracle/控制/管理员来源，不能自己填预期结果。原 HTTP 请求 ID、Oracle SCN/事务 ID 和各子步骤数据保留于现场。无权限、安全边界不满足或证据不足返回 `status=blocked`。

成功提交给 runner 的 JSON 使用 `binding` 完整回显请求，`status=observed`，`evidence.<source>` 包含 `binding`、`trial`、`complete: true`、`receipt`、`startedAt`、`finishedAt` 及按 coverage 字段命名的 `values`。时间必须为带时区 ISO 且位于对应调用窗口。每个来源提交不同的独立审计回执。收集器只提交可验证的实测值，runner 独立比较固定期望。无供应者或部分证据对应行 BLOCKED，已观察差异 FAIL，产品组继续。`inFlightSelfAndUnrelatedRecorded` 只证明两种观察都存在，具体码随原始子回执单列。数据库或原始正文值不要进入共享结果。

三组现场 CLI 已按固定字节接入同一入口。bookmark 33 行以 [Go 交付](drivers/bookmark/BOOKMARK-INTEGRATION.md) 为准，history 30 行见 [Rust 交付](drivers/history/b21-history-handoff.md)，interop 18 行见 [Web 交付](drivers/interop/INTEROP.md)。两份 B1.2 HTTP transport 字节一致。历史模块保留原字节，入口在临时副本放入同一冻结清单供其读取。没有现场配置时，本工作区静态预检为 33/30/18 各组全 BLOCKED。此观察不代表独立测试机届时的能力。现场控制或证据供应由各组私有接口按行接入：

1. 隔离操作方按驱动文档提供可重复准备的一次性账号、帖子、合集、LOB 与部署。模块已实现收藏、分数页、历史、角色矩阵及跨栈写读请求和响应投影。实际请求仍须关联真实制品和带事务标签的旁路审计。
2. DBA 提供只读 Oracle、请求级 DML/DDL 见证、SCN/两种会话时区及同事务真实锁。补 T25/T28 变体、Oracle UTC 等点、完整 LOB 读取、后置故障/并发屏障以及获准擦除的真实维护入口观察。
3. 部署方提供三端默认及启用制品、可控制的连接池等待与名单原子轮换、跨实例共享名单、限流隔离和混跑负例的停流回执。独立品类间不复用缓存响应代替重新读。

每行可用 `--preflight` 静态检查现场声明、部署身份与模块文件，不启动任何模块、网络或测试。没有现场文件时，该组所有行只能 BLOCKED，其他独立的仓内组保持可运行。完整命令和回执格式见 [服务器执行词](SERVER-PROMPT.md)。本轮仅回读代码及 GitHub、执行契约和 parity 静态校验、语法核查和只读预检。未运行代码测试、产品驱动、部署或迁移。
