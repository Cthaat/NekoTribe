# B1.3 最终整棒第 2/2 轮

权威 #169 `4968b38d58bf231b8fe93e31eb4c2f7385b97d87`。候选 Nuxt #182 `2b48776108163c62decd0a4aedc4b1871011e65a`、Go #181 `3943a7afd988137b05864e67eaf2a461b7bd133f`、Rust #183 `c416672fcde82bf925a44c05290173dbb8cc0ce2`。本轮 30 个 ID、84 个产品行、12 条仓内命令。命令和回执见 [独立服务器执行词](SERVER-PROMPT.md)。本文下方保留 R1 组装记录。

- Nuxt 当前相对 R1 只改 `tests/media-private-read.test.mjs`，独立静态复核回执 `msg_3393d2c72184`。定向组在原命令纳入该文件，全量 `yarn test` 照常。Nuxt 导出器原摘要为 `2f0b1bb8e9327bb25a2aa908d9f3546fd695245a9099b0ea9ed01111d89e0617`，R2 唯一修改是绑定新 head。已对照实际生产源码和锁文件完全一致。新版摘要以 `candidates.json` 为准。
- Rust 当前相对 R1 只修复 S3 Authorization 格式的缺失入参，保持签名 scope 和派生。Rust 新导出器进入 R2，观察补丁和 Cargo 锁文件未改。依赖预取 `cargo fetch --locked`、同一缓存的离线观察构建/导出、实际向量比较分别保留结果。
- 协议适配器及故障见证升级到 Nuxt 作者后到的固定字节。公开签名、对象键两项每栈有实际候选的导出入口。六个离线产品行由同轮实际导出和比较给判定。R1 的两个已通过项目仅作对照。仓内路径与现场观察互不替代。
- R1 回执 `b866d390-96ca-45da-9e25-0a1a5f9403c9` 为产品 2 PASS / 82 BLOCKED、仓内 10 PASS / 2 FAIL。82 包含四个离线导出缺项与下表的 78 个现场行。R2 发布只提供能力预检，本次没有新增实测通过。
- 当前权威目录 67 条前置加 6 个 B1.3 共 73 条。历史 R2 权威目录的 71 条是 67 条前置加 4 个 B1.3 步骤。现场 71 仅是历史回执总数。采用 ID 与 checksum 逐项对账后才可判定缺少哪两条或存在其他漂移。

| 现场分组 | 行数 | R2 可运行的条件和仍缺的现场证据 |
| --- | ---: | --- |
| 九对跨栈读回和分片边界 | 12 | 驱动齐备。需固定启用部署、隔离同一 S3/Oracle、可读分片 ETag 的真实 HTTPS CORS 页及对象读回。无现成已验证部署。 |
| 普通媒体 | 12 | 黑图与旧媒体 6 行需固定三栈、隔离卷或桶和真实旧样本/客户端。另 6 行额外依赖同 trial 的 Oracle、绑定卷与零物理派生/会话见证。 |
| multipart 协议现场 | 18 | admission、zip-allowlist、store-down 的 9 行具备驱动，仍需健康或明确不可用的隔离站点。其余 9 行已验证适配器接线，仍需组装大小、两种库存异常及六种绑定的独立请求观察。 |
| 权限与就绪 | 15 | 需隔离登录角色、失效会话、共享限流、授权和 provider/时钟/DDL 的独立观察。 |
| 恢复与引用 | 11 | 需同试次的阶段屏障、Oracle 提交及租约、存储和请求四方见证。 |
| 普通删除恢复 | 10 | 需部署方提供共同历史归属、持久排他、卷或版本化桶、故障控制和 DBA 审计。 |

历史记录中的候选及能力对应 R1。

---

# R3 当前交接状态 · e473

权威 #169 4968b38d58bf231b8fe93e31eb4c2f7385b97d87；目录 SHA-256 1b90dbb99f7e57b4a9c0baad20841750ad73927ea212ea2a1a54c8840868005a。30 个 ID 共 84 行，另有 12 条独立仓内检查。旧 R2 的 26/74 仅用于对照。三端候选仍在接入，当前 Go #181 3943a7afd988137b05864e67eaf2a461b7bd133f、Rust #183 1f02e43631d4c225e30cd8afd60ced97c8e0aca9、Nuxt #182 d818b3873c2a7db9082c043d80525e80f4bc55a5。三端已提交 R3 接线。Go #181 的共享引用、历史 URL 分类及同键逐角色证明均已闭合静态复核。Rust 两项 P1 已在当前提交闭合静态复核。三端制品均待确认。权威 schema-definition.mjs blob 2d40dd13956f3aa8cc4dbbc98fd08e3417fb5fde，schema.mjs blob cfb5934abe15dfa8306cb96d3d213bcca4371ece。默认 225、显式候选 233。

原 4 步加清理记录表及索引 2 步，71 条 R2 校验和逐项保留。新增 atomic/guards/readiness 各 3 行，retry 为 1 个联合行，按向量内部轮换三对及两种存储。普通删除先验证历史证明与存储绑定，同事务入队，受条件物理删除和重放须有同一命名空间的持续排他见证。此十行已接入固定驱动，场内管理与只读见证仍待交付。

普通媒体 12 行均已接入驱动。黑图与历史媒体沿原路径。local-scope 与 local-preview-keys 共 6 行已接入独立见证模块，现场需提供可信只读收集器及对应回执，缺证仍记 BLOCKED。加上九对与分片边界，84 行均可分派到已接入的驱动。协议续版接入三类现场故障见证，并保留缺证的对应行。实际运行 0。本目录固定交接字节及候选提交。完整命令和回执见 [独立服务器执行词](SERVER-PROMPT.md)。以下 R2 历史说明中旧摘要、步骤数与计数均以本段和 candidates.json 为准。

# 事项 23 · B1.3 整棒交接草稿

**供开发与评审共用。** candidates.json 记录本次盘点的提交，待三端修订收齐后重读远端 head、祖先、制品及清单并冻结。开发机只核对源码、材料和固定对象。最终由 Home 转交同一个入口。

## 三端 R3 接线

- Nuxt #182 继承 #175 8d388df53f9084efd862dba046b65bb5f423b895。首版清单 608163c12e2b0108ebf463223000f92065583b5d 已在祖先链中。GitHub 已回读 d818b3873c2a7db9082c043d80525e80f4bc55a5，直接父为 3c6ae76f06c8bcd0806f89f26e1a13b20df09f61。末提交仅刷新三条源码摘要。业务父的历史来源、同键代际和维护统计已获静态复核。隔离构建使用上方 R3 两个源 blob。定向组增加三个 outbox 测试文件并继续使用已有 multipart 内容夹具。
- Nuxt 的 NEKO_MEDIA_DELETE_GUARD_SOCKET 由部署方提供。协议及见证字段见 [#182 的固定文档](https://github.com/Cthaat/NekoTribe/blob/5ee8c496ce23c76db979037406f4ce9d76466f75/docs/b13-ordinary-delete-recovery.md)。Go 在 LocalStorageConfig.DeleteAdapter 接收 Reserve 与 WithClaim。任一端的本地适配接口均需要同一跨栈归属与排他权威。
- Rust #183 的直接父为 #176 b4dacd94843b53e0a02afb0fce33b3ebeb6ad14c。NEKOTRIBE_B13_DELETE_AUTHORITY 指向部署方受保护程序，使用本地 stdin/stdout。共用历史归属、排他与对象代际证明由部署方提供。Rust 作者已完成静态解析，因本机缺 MSVC link.exe，类型及运行验收仍待整批。[Rust PR #183](https://github.com/Cthaat/NekoTribe/pull/183)
- 现场按两种存储分别交接既有对象归属、持久保留、Oracle 当前 epoch、引用复查及保护旧 S3 代际的见证。缺这组能力时，受管对象的 DELETE 预期 50301 并保留资产，作为降级断言单列。整项正向重放继续 BLOCKED。真实运行数为 0。

### Go 候选链与删除守卫复核

#177 `5fa0c62bd23f85a485a79a48b574096b998998dd` → #178 `68a8f7712ce6c9e8c1d0be4e5a63aae373fb7458` → #179 `18da7522fcb17ee3f9566f4a98d6a7c82b14a35d` → #180 `2ba7c47f8a801e76e884a1d73ae716aa4b040ef1` → #181 `3943a7afd988137b05864e67eaf2a461b7bd133f`

GitHub 已回读五个草稿的 head 和 base。 上轮独立复核回执 `msg_e7a516dbefdb` 对应 #181 `f0ed5e5dc87254c35a901b9e55911b54889995b5`，base #180 `2ba7c47f8a801e76e884a1d73ae716aa4b040ef1`，`git diff --check` 通过。

- **静态闭合：旧缩略图共享引用。** 已解析候选沿用完整键尾与原媒体 ID 检查，入队前命中返回 40901，重放命中保留 held。复核已核对 URL 分类和共享引用夹具。[引用检查](https://github.com/Cthaat/NekoTribe/blob/f0ed5e5dc87254c35a901b9e55911b54889995b5/internal/server/media_delete_references.go#L11) · [入队检查](https://github.com/Cthaat/NekoTribe/blob/f0ed5e5dc87254c35a901b9e55911b54889995b5/internal/server/media_delete_outbox.go#L152) · [重放检查](https://github.com/Cthaat/NekoTribe/blob/f0ed5e5dc87254c35a901b9e55911b54889995b5/internal/server/media_delete_replay.go#L161)
- **静态闭合：未分类历史 URL。** 当前站点或 CDN 优先匹配，部署清单无法证明的历史 URL 返回 50301，媒体行保留。已证明的外链不入队。[URL 分类](https://github.com/Cthaat/NekoTribe/blob/f0ed5e5dc87254c35a901b9e55911b54889995b5/internal/server/media_delete_outbox.go#L89-L116)
- **上轮缺口：同键逐角色证明。** f0ed5e5dc87254c35a901b9e55911b54889995b5 先按裸键去重，导致同键缩略图未调用 Reserve。原件与缩略图应分别证明原存储绑定和代际，只有同绑定、同键、同代际才合并。补齐两次 Reserve 的断言及三种夹具结果：相同代际写一条意图，缺证或绑定不符返回 50301，不同代际返回 50301。两个失败分支均在首个 INSERT 前保留媒体行。涉及 `delete-outbox-atomic` 与 `delete-outbox-guards`。[提前去重](https://github.com/Cthaat/NekoTribe/blob/f0ed5e5dc87254c35a901b9e55911b54889995b5/internal/server/media_delete_outbox.go#L141-L146) · [Reserve](https://github.com/Cthaat/NekoTribe/blob/f0ed5e5dc87254c35a901b9e55911b54889995b5/internal/server/media_delete_outbox.go#L161)

独立复核回执 `msg_1dd1c936a253`（Go 转交回执 `msg_d0f14eb6058d`）确认新候选 `3943a7afd988137b05864e67eaf2a461b7bd133f` 闭合同键缺口。各角色在相同配置绑定下分别 Reserve，先验证完整身份与代际，所有证明完成后才写入。相同身份合并为一条意图，缺证或冲突在首个 INSERT 前返回 50301，业务行保留。三组夹具断言两次证明和 1/0/0 写入，旧共享引用夹具保留。GitHub 回读草稿为 +794/-5。作者回报 build、vet 和 diff 检查通过，独立复核回报 diff 检查通过。夹具执行仍待整批。[入队实现](https://github.com/Cthaat/NekoTribe/blob/3943a7afd988137b05864e67eaf2a461b7bd133f/internal/server/media_delete_outbox.go#L157-L172) · [三组夹具](https://github.com/Cthaat/NekoTribe/blob/3943a7afd988137b05864e67eaf2a461b7bd133f/internal/server/media_delete_enqueue_test.go#L78-L80)

现场仍待统一批次取得 Oracle 提交、跨端接管、共用存储排他及物理清理回执。复核与现场验收状态分别记录。

## 事项 23 · Nuxt 普通删除静态复核

回执 `msg_bfae4a223db6` 对应 #182 `5ee8c496ce23c76db979037406f4ce9d76466f75` 与 #169 R3 `4968b38d58bf231b8fe93e31eb4c2f7385b97d87`。在该 Nuxt 提交中，入队和删行共用事务。恢复读取已提交意图，按 Oracle UTC 与 epoch 认领，跳过已完成行。晚到的 HTTP DELETE 可以返回 404。正向幂等性由维护任务重读、同一持久意图和实物结果共同证明。该版记录了历史 CDN 缩略图候选解析缺口。后继修订及关闭依据如下。[删除事务](https://github.com/Cthaat/NekoTribe/blob/5ee8c496ce23c76db979037406f4ce9d76466f75/server/services/v2/media.ts#L213) · [清理记录与恢复](https://github.com/Cthaat/NekoTribe/blob/5ee8c496ce23c76db979037406f4ce9d76466f75/server/services/v2/media-delete-outbox.ts)

增量回执 msg_9fda769c6c1f 记录 3d8602c6 已补异键来源证明及积压统计，仍有同键提前去重。业务提交 3c6ae76f06c8bcd0806f89f26e1a13b20df09f61 已关闭该静态缺口（msg_38e1666bd218）。原件与缩略图同键时，先分别核验来源和存储绑定，只有代际一致才合并成一条意图。缺证或代际不一致在首次 INSERT 前返回 50301。三分支夹具待运行。[固定夹具](https://github.com/Cthaat/NekoTribe/blob/3c6ae76f06c8bcd0806f89f26e1a13b20df09f61/tests/media-delete-outbox.test.mjs#L141)

| 场景 | 仍需现场回执 |
|---|---|
| `delete-outbox-atomic` | 同一试验记录提交回执丢失后的两种实际事务结局。核对提交时媒体已删、意图完整，回滚时媒体保留、无意图。 |
| `delete-outbox-retry` | 维护任务在另一栈重读同一媒体、存储绑定和对象身份。覆盖物理删除回执丢失、过期认领者与当前 epoch。 |
| `delete-outbox-guards` | 对象替换、共享引用或绑定错误时零物理删除。覆盖历史 CDN 缩略图及 S3 旧版本不可读。 |
| `delete-outbox-readiness` | Oracle 管理员提供 R3 缺件与恢复的证据。核对请求零 DDL、显式迁移第二次零新增。 |

四项继续记 `BLOCKED`。部署方交付共同历史证明、跨写入者预留，以及卷绑定或 S3 版本与读屏障。Oracle 管理员交付就绪性观察，三端部署与测试方交付真实跨栈故障回执。上述回执为各固定提交的静态复核。

## 事项 23 · Rust #183 R3 静态复核

原评审业务树 e482b727f8aa97bb5078b988fbc8bebd240c5f51 对 #169 R3。原作者已收到两项 P1（msg_15b2cc9466b4）。两个问题均影响 delete-outbox-atomic 和 delete-outbox-guards。

| 原 P1 | 原问题及复核条件 |
|---|---|
| 历史 CDN 单缩略图 | 旧 origin 的托管别名可被判为外链，遗漏缩略图归属和跨别名共享引用。保留历史来源候选并在同事务入队前证明归属及代际，缺证返回 50301，已有引用返回 40901。 |
| 同键逐角色证明 | 候选按裸键提前去重，可能遗漏原件和缩略图各自的历史来源或代际。两角色分别证明，只有同一物理身份才合并。缺证或身份不同在首次 INSERT 前返回 50301。 |

修订候选 1f02e43631d4c225e30cd8afd60ced97c8e0aca9 已从 GitHub 回读，#183 仍为开放草稿，base 为 #176 b4dacd94843b53e0a02afb0fce33b3ebeb6ad14c。按作者回执，增量保留历史来源候选并检查共享引用（40901），在去重前逐角色证明绑定和代际。证明请求可带不含认证信息与查询参数的 historical_url。原评审者已在该提交闭合两项 P1，直接父为 e482b727f8aa97bb5078b988fbc8bebd240c5f51。新增夹具待运行。[修订协议](https://github.com/Cthaat/NekoTribe/pull/183)

复核回执 `msg_0d7bf790c855` 确认以下两点，`git diff --check` 通过。

- 旧绝对托管别名保留为候选，所有候选先检查共享引用，命中回滚并返回 40901。[别名解析](https://github.com/Cthaat/NekoTribe/blob/1f02e43631d4c225e30cd8afd60ced97c8e0aca9/src/auth/storage_urls.rs#L34-L64) · [共享引用检查](https://github.com/Cthaat/NekoTribe/blob/1f02e43631d4c225e30cd8afd60ced97c8e0aca9/src/media/delete_outbox.rs#L169-L197) · [回滚](https://github.com/Cthaat/NekoTribe/blob/1f02e43631d4c225e30cd8afd60ced97c8e0aca9/src/media/delete.rs#L245)
- 原件与缩略图同键时逐角色核对原绑定和代际，再按已证明的同一物理身份合并。缺证或冲突在首次 INSERT 前回滚并返回 50301。源码夹具覆盖旧 CDN 共享引用和同键三种证明。[逐角色证明](https://github.com/Cthaat/NekoTribe/blob/1f02e43631d4c225e30cd8afd60ced97c8e0aca9/src/media/delete_outbox.rs#L110-L143) · [部署证明检查](https://github.com/Cthaat/NekoTribe/blob/1f02e43631d4c225e30cd8afd60ced97c8e0aca9/src/media/delete_authority.rs#L121-L145) · [夹具](https://github.com/Cthaat/NekoTribe/blob/1f02e43631d4c225e30cd8afd60ced97c8e0aca9/src/media/delete_outbox.rs#L428-L439)

四个 R3 场景仍缺真实 guard、共用历史与排他证明、真实 Oracle 查询与故障回执、跨栈接管、旧 S3 版本屏障和物理清理回执。delete-outbox-atomic、delete-outbox-retry、delete-outbox-guards 和 delete-outbox-readiness 均保持 BLOCKED。[逐项静态评审](C:/Users/Edge/AppData/Roaming/orca/chat-scratch/b670cdf1fdc80109a2889c976a29c5cb/b13-rust-183-r3-e482b727-review.md)

## 剩余驱动分工与回执协议

Home 已分配 60 个待驱动产品行，以及普通媒体 6 行的独立补证。入口已对 24 个新增适配场景接入固定模块并核对依赖摘要。旧驱动可观察的步骤继续保留。

| 负责会话 | 模块与分派 | 数量 |
|---|---|---:|
| Go 7e18092a-9d52-4efe-b3c9-540c7d960cb2 | outbox_media.py 已按固定摘要接入，delete-outbox-atomic/retry/guards/readiness | 10，待现场 |
| Nuxt 4403434a-3c0a-4b9c-b92e-8d345d9b642f | multipart_protocol.py 已按固定摘要接入，sigv4、store-down、admission、provider-parts、verify-bytes、zip-allowlist、cross-stack-object-keys、store-binding | 24，部分路径待补 |
| Rust 3e954b0b-2dcb-4241-b488-eaf92da24080 | b13_recovery_references.py 已按固定摘要接入，claim-race、uncertain-commit、expired-lease、lease-deadline-order、orphan-promotion、references-and-cleanup、variant-alias-lock | 11，待现场 |
| Web 962b7676-9274-40f8-a9f1-447e13f718bc | access_media.py 已按固定对象接入，authentication、owner-and-expiry、private-bind、rate-limit、readiness | 15，待现场 |
| Flutter a729d882-27be-477a-b0aa-627c4a171b70 | normal_media_witness.py 已按固定摘要接入，local-scope、local-preview-keys | 已有行中的 6 行，待现场 |

四个新增模块导出 CASES 和 observe(site, heads, case, target, trace, *, run, trial)。case 取已验证的权威对象，target 取栈名或 multi-stack。入口生成 run 和每行 trial，并保留同一身份写入脱敏 JSONL。Nuxt 协议模块另收 authority 工作树 Path 和 repository_receipts 当前轮仓内回执 Path，允许按清单指定的离线场景在无站点时执行。该行得有绑定固定向量的实际断言证据。普通媒体模块保持现有五参调用，带独立见证的新版仅在两类补证场景接收 run 和 trial。

交付后按原字节锁定入口模块与依赖的 SHA-256。独立见证关联 run、trial、case、target、实际部署及固定提交、业务 ID 和观察窗口。受控动作记录介入阶段，结果取 Oracle、存储、服务端观察或旧客户端自身的实际证据。缺少适配或现场能力的行返回 BLOCKED，观察与契约不符的行返回 FAIL，各独立组继续。站点配置和原始数据留在现场。

普通媒体补证包 SHA-256 为 176aaf591ec1f28b4b48cbf7b06f21acf5ae3c247e413f866bf535a10b8f4671，两个模块均在 candidates.json 固定摘要，复核原黑图字节一致。每栈在私有 site 配置 normalMedia.<stack>.witness 的可信绝对路径 executable 和 storeId，按 start、finish、cancel 同一 run/trial 观察。local-scope 需要三范围 Oracle 零会话增量和零 INSERT、完整服务端零 complete。local-preview-keys 需要真实 Oracle 键、锁定并提交的原件绑定、绑定卷上的原件哈希和零私有派生。缺完整见证保留 HTTP 观察。[收集器协议与覆盖](normal-media-witness-integration.md)

Outbox 的四类场景按 3/1/3/3 行分派，使用产品 HTTP DELETE 和现场管理回执。入口验证 outbox_media.py、cross_read.py 与操作说明字节。运维尚需交付管理生产者，提供带同一 run/trial、部署与请求身份的 Oracle、存储及部署审计，包括两类提交结局、持久排他、对象代际、物理删除与旧 S3 读屏障。缺证的行继续 BLOCKED。[Outbox 管理桥、配置与见证](OUTBOX-INTEGRATION.md)

Nuxt 协议组中 admission、zip-allowlist、store-down 共 9 行具备完整驱动，待隔离现场。verify-bytes、provider-parts、store-binding 续版接入合计九种请求级独立观察，缺 producer 或观察时相关行保留 BLOCKED。另六行 sigv4 与 cross-stack-object-keys 已接 Go 和 Rust 固定导出器，Nuxt 仍依赖现场提供同形实际导出。[协议覆盖与缺项](multipart-protocol-coverage.md)

Rust 的五个联合场景和两个逐栈场景共 11 行由受保护的 recoveryReferenceWitness 接收现场 HTTP、控制、Oracle 和存储证据。Web 的 15 行按请求身份接收权限、时钟、真实配额和显式迁移证据。两组按权限及证据条件逐行执行。[恢复与引用协议](b13-recovery-references-handoff.md) · [认证权限与迁移协议](access-media-integration.md)

| 现场责任 | 单一批次需提供 |
|---|---|
| 部署与存储管理员 | 固定部署回执，批准的隔离 S3/CORS、local 卷与跨栈存储绑定、历史归属和持久预留、物理对象与旧 S3 版本读屏障、只读对象及服务调用见证。 |
| Oracle 管理员 | 隔离 schema 和迁移前后账本、数据库取样时间、提交或回滚观察、租约与故障注入的关联回执，以及本地上传零会话和群媒体绑定的只读回执。 |
| 客户端与联调现场 | 隔离账号、旧客户端、浏览器和业务种子。普通上传观察实际 complete 调用数，私有预览观察独立物理清单。 |

五路模块已按固定字节接入。源模块的缺证和部分路径按受限观察记录，独立项继续。

## R2 开发快照（历史）

| 角色 | 草稿链 | 启用 / 权威来源 |
|---|---|---|
| 权威契约 | B1.1 #128 → B1.2 #158 → #169 R2 | 正式 225 保持现行。#169 在 231 个操作的前序上增加 init 和 complete，候选为 233。不可使用 #169 的契约数解释默认部署。 |
| Nuxt | #170 → #172 → #175 | 构建时 NEKO_NUXT_MEDIA_DRAFT=1；默认构建省略。本轮修订已逐项核对成功消息及组合构建，见下方收件记录。 |
| Rust | #171 → #173 → #174 → #176 | NEKOTRIBE_B13_MEDIA_MULTIPART=1；NEKOTRIBE_B13_SCHEMA_CATALOG 指向权威目录文件。原作者已接手私密行身份、接管、已有 final 错误分类、投影/别名、私密 T19 与清理版本复审。 |
| Go | #177 → #178 → #179 → #180 | 默认不设 NEKOTRIBE_MEDIA_CONTRACT；启用值为 233，NEKOTRIBE_MEDIA_CATALOG 指向同一原始文件。已知成功提交后 staging 删除失败的补偿尚待原作者闭合。 |

权威目录为 specifications/requirements/media-multipart-schema-catalog.json，SHA-256 为 f74daa8ba317348ca0688b68be97033d1caeceef7dc8c3ee7400a3ba902719df。原始路径、十份文件的字节摘要与 26 个 ID 见 candidates.json。覆盖及每项需要的见证见 coverage.json。

## 管理员迁移和部署前提

1. 在 #169 权威树比对 server/database/schema-definition.mjs、两份 SQL 及目录。四步依次是 N_MEDIA_ASSETS 的可空 BLURHASH、MEDIUM_STORAGE_KEY，N_MEDIA_UPLOAD_SESSIONS，以及按 state、expires_at 排序的清理索引。data 与 doc 快照相对 #158 分别新增相同 28 行，完整快照的 blob 不同。读取目录的历史 step_id/checksum 对照 #158；新库两种初始化路径以及已有库升级分别验收。
2. 计划阶段使用 node scripts/migrate-db.mjs --plan、node scripts/media-multipart-schema-catalog.mjs --check、yarn schema-catalog:check。正式四树独立执行现行 contracts/parity；候选权威及三端副本一致性另行记录。在隔离库验证 administrator --apply → --check → --apply，以实际应用步数、字典及账本证明二次 0 新增；破损/缺件场景需要独立 schema 与只读请求见证。运行时账号无 DDL 权限，私密场景另备 T19。
3. 签发专用测试账号 A、B、受限及撤销会话，准备 owner 与非 owner 的 chat/post 绑定与撤权。所有启用实例指向同一隔离 schema、同一逻辑 bucket、同一个符合 R2 的非密 STORAGE_S3_STORE_ID。显式 local 的对照实例单设。临时凭据在现场限定有效期与权限，预签 URL、ETag、连接串、凭据及 Cookie 留在场内。
4. 指定真实的 HTTPS 隔离浏览器 origin、S3 origin 和公开读允许 origin，三者按现场配置。S3 接受批准 origin 的分片 PUT 并向脚本暴露 ETag，禁直接公共读 quarantine/private。浏览器以 Blob 自动生成 Content-Length；命令行 PUT 无法证明浏览器 CORS。准备 Playwright Chromium、python-oracledb、Oracle SELECT 见证账号、服务端兼容的 S3 MPU / create-only / metadata / list parts。带启动身份、配置和制品 SHA 的站点部署回执由现场方保管。以上现场可用性均待确认。
5. 图像验收需要可解码的纯黑 1600×800 PNG、JPEG 解码/尺寸观察、历史媒体、动画及私密媒体。固定 large-png 的 5057 字节仅验证允许的结构分类和原件读回。文件 SHA-256 为 305126597df4d75c1e90b0128afcd4b1506df15de09f703aeaca07a836d7e240。黑图用例另验两个尺寸、28 位 BlurHash 及两个投影。

## 单一入口及证据

草稿可列计划 `python3 run-b13.py --plan`。当前执行模式受草稿状态保护。修订收齐并评审后，服务器从固定提交运行同一入口。权威检出为 --authority，隔离管理员本地配置为 --private-site，--out 必须是新目录。九个独立 trial 各分配自己的上传会话，依次执行指定端 init、实际浏览器分片 PUT、指定端 complete、相同回执 replay、原有公开 URL 按字节和 MIME 读回、Oracle SELECT 核对 reserved ID/owner/store/ready 行。一格失败后保留 upload ID 和阶段，继续其他独立格。未知提交结果须先按原会话对账。

cross_read.py 的配置由场内生成：isolated 为 true；trialOwner 为整数、storeId 为非密部署名；servers 的 nuxt/go/rust 各有 api（独立 HTTPS origin）、head、deploymentReceipt 与私有 ownerToken。corsPage 为隔离站点受控空白页面，s3Origin 为签名服务 origin，publicReadOrigins 为可公开读的隔离 origin 列表。readOnlyOracle 为 python-oracledb 的本地连接配置。缺省不读取任何私有配置。禁止将该配置提交或发送回群。脚本返回的部署身份仍须与独立部署记录比对。

九组为 Nuxt→Nuxt/Go/Rust、Go→Nuxt/Go/Rust、Rust→Nuxt/Go/Rust。其余 25 个 ID 已逐项映射。其中 claim-race、uncertain-commit、expired-lease、lease-deadline-order、orphan-promotion 需要同一 trial 的跨端阶段和故障观察；20 个按栈分别记录。合计 74 个运行行。九组已有候选执行代码；分片边界已另接入三行，普通媒体十二行已预留唯一接口，其余逐项见下表。现有源码单测可证明的子断言单列，不能填充实库、CORS、私密投影、引用锁或零 provider 调用的证据。

| 复用组 | 最终同批可用的已有命令 / 证据边界 |
|---|---|
| Nuxt | yarn install --frozen-lockfile、yarn typecheck、yarn test。普通 tests/media-multipart-signing.test.mjs、tests/media-multipart-content.test.mjs 的定向命令沿用仓内 Node 测试参数。内容/签名单测与实际服务读回独立。 |
| Rust | cargo test --locked；服务 cargo run --locked --bin nekotribe-backend。实际模块夹具验证签名/回执，未提供可公共调用的提交故障或数据库见证入口。 |
| Go | Go 1.26.9，CGO_ENABLED=0，go build -mod=readonly -o nekotribe-go ./cmd/server，go vet ./...，go test ./...；定向 go test ./internal/server -run 'Test(Multipart|CompletedUploadRoute|FrozenBlackMediaPreview|PrivatePreviewProjection|ReceiptUsesCompactUnicode)'（shell 正则中的竖线按原意用 alternation）。--check-config 仅核对离线配置。 |
| 现场缺项 | 隔离 Oracle / S3 / CORS / 私有 ACL、DB 精确时钟及租约屏障、commit 两种结果、provider 调用及删前删后记录、引用锁、老客户端与预览见证，由现场或原作者提供。当前没有新现场回执。 |

回传 JSONL 逐项包含 run、trial、case、target 或有序端对、契约/业务 SHA、状态、阶段、期望与实际差异或缺项、脱敏证据引用。九组逐对列 media ID、重复完成 ID、ready 行数、实际字节摘要/长度/MIME、浏览器可读 ETag 布尔值。组 FAIL 不截断独立项；缺环境或能力记 BLOCKED。固定材料交付前另核四树、三端各自最新修订、真实环境可用性和有能力执行的场景清单。

## R2 适配归属（历史 74 行）

GitHub 回读 #170 4dc352168ead225d51ecb1957589b9f8f6288be1 → #172 72ad57bc45cec8f869b626af6e3f7fed580f0485 → #175 8d388df53f9084efd862dba046b65bb5f423b895。两条 route 分别传入 upload initialized 和 media uploaded，共用 handler 将其传给 v2Ok。默认构建仍用本分支。隔离启用构建在一次性工作树中仅从 #169 aadb1a09 取 server/database/schema-definition.mjs 和 schema.mjs，原始 blob 依次为 5150e9de1c36a574d7be15264f13462065f699f6、cfb5934abe15dfa8306cb96d3d213bcca4371ece。验 Git blob 后 NEKO_NUXT_MEDIA_DRAFT=1 yarn build；nuxt.config.ts 对两个模块有构建时摘要门禁。登记组合树与 .output 实际制品后才可用于现场。两项均已核源码，实际 200 与应用就绪仍需本轮隔离观察。

| 整项归属 | 场景 | 交付状态和见证 |
|---|---|---|
| 契约入口 | s3-cross-stack、part-boundaries | 9+3 行有驱动。边界检查每端 init 六种长度，在 500 MiB 用例实际 PUT 第 63 片的 4 MiB，保留状态与长度。先确认显式 S3、会话额度和清退 open MPU 的配置编号 openSessionCleanupReceipt；不要求传输前 62 片。 |
| 现有客户端原作者 | black-preview、legacy-media、local-preview-keys、local-scope | 12 行共用 normal_media.observe(site,pins,case,target,trace)。case 是权威向量对象。模块已核实后接入，全量断言或现场见证缺失则按行保留 BLOCKED。 |
| 后端实现提供子断言，入口负责整项核对 | sigv4、cross-stack-object-keys、zip-allowlist、verify-bytes、admission、provider-parts | 签名、内容及协议夹具复用仓内命令。完整冻结向量、真实 provider 库存、发布行和外部可见性仍需对应驱动与场内观察。 |
| 现场权限/依赖 | authentication、owner-and-expiry、private-bind、rate-limit、readiness、store-binding、store-down | 缺按请求关联的权限、时钟、限流、零调用、破损 schema 及 provider 见证/整项适配，按 coverage.json 的逐项要求登记。 |
| 现场恢复与引用 | claim-race、uncertain-commit、expired-lease、references-and-cleanup、lease-deadline-order、orphan-promotion、variant-alias-lock | 缺事务、租约或引用屏障等全路径见证。e473 已批准，本地/旧 S3 普通删除使用 R3 持久清理表，现待三端接入；Nuxt 的创建阶段逐行日志与 multipart 完成收据均不足以证明通用删除恢复。 |

十二条仓内命令使用独立 receipt：权威契约、parity、目录、全目录、离线迁移计划五条；Nuxt 三条、Go 三条、Rust 一条。--trees 指向 nuxt/go/rust 三个干净检出，--authority 指向干净固定权威树。使用 Python 3.10+。依赖按各仓锁文件先备齐，正式四仓工作区与迁移管理员现场另外登记。repository.jsonl 包含命令、候选、退出码及私有日志摘要；receipts.jsonl 仅记 74 个产品观察，各组独立继续。即使仓内命令通过，也不能将对应的缺证产品行改为通过。提交状态 draft 继续拒绝执行。
