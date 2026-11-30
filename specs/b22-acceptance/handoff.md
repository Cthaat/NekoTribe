# B2.2 整棒验收

首轮权威契约及显式四树门禁取 #199 后继 `ebb70b7448253019a74ece7ca144fc4e98de626f`。观察适配器继续绑定 #199 R5 `3df83021ef446d8ed6ca786ef0fa5c239cc4d3b2` 的 17 个原字节向量。执行词由 Home 与不可变交接 SHA 一并转交。

唯一产品入口为 `run-b22.py`，服务器从 `b22-server.sh` 一次装配并调用。四组适配已固定，现场制品和见证由独立服务器回传。 [执行词](SERVER-PROMPT.md)

## 材料与门禁

| 证据范围 | 已知结果 | 冻结前补全 |
| --- | --- | --- |
| **正式默认 225** | 当前四分支是 Nuxt `a14069d827c8b11bbc89db141f8d05907667b2ee`、Go `b76b612ba839f761ca3b4b945ffce1925fb82ed5`、Rust `e7d37fc850615f9edf01f59f667e4f88318d3f6d`、Flutter `91648270955e94d9072c9240dfbe8f71693573ca`。#202 清单 head `94a30fe2` 的正式 contracts 与应用检查通过，是默认模式证据。 | 新的候选装配之前仍用正式四树验证 225；旧单会话搜索、频道发言、原私信删除、ICE 与 WS 默认行为需各有对照。 |
| **正式 PR CI** | R5 run 46272438326 以 `60ad8689859a830ae148a5733c26f91e6d0d4eda` 作为 Nuxt 合成树。后继 run 46328529008 的 contracts 141552763712 仍以 `GET /api/v2/chat/messages/search` 缺显式源码路由失败。 | 正式作业使用契约 PR 合成树。显式装配另外使用已有真实 Nitro 注册的固定业务树，两项门禁分别登记。 |
| **启用路由** | #206 原业务 `9e283c52` 在 Nuxt 4.4.2 真实配置关闭时 0 条、开启时 2 条；#212 原业务 `52b6a05e` 关闭 0 条、开启 3 条，搜索、线程和通话的 Git handler 见候选表。#213 作者同样发现 3 条。三片实际清单后继已回读，候选版本详见 `candidates.json`。 | R5 脚本只接受固定的两个原业务树，保留作历史证据。最终整棒必须更新可接受的审查 pin，在最新完整 Nuxt 候选重复加载实际配置并与 R5 比对 method/path/source/blob。Go 与 Rust 还要交实际启用 router 注册和 HTTP 分发；Flutter 是正式契约/客户端对照。 |
| **严格候选发现** | 权威独立增量是 228 操作，本地 Nuxt-only parity 与 schema catalog 的已存回执有效。Go #216 在 `chat_global_search.go`、`call_history.go` 可见带开关的 GET 分流，Rust #211 在 `chat_global_search.rs`、`chat_thread.rs`、`webrtc/history.rs` 可见三个注册。不存在已通过的 B2.2 四树显式组合回执。 | 复用 B2.1 仅在候选模式验证真实 loader/路由的方式。定向试缺注册、重复、错方法、错路径、错 handler blob 和未开启开关；四树 OpenAPI 与共享规范按同一固定内容同步，现有默认 225 与严格检查保留。 |
| **Gitleaks** | R5 141376121032 实报 85、退出 1，逐项与 R1 脱敏指纹一致，对应公开历史迁移 checksum。后继 141552763467 仍失败并报告 85 项。 | 后继作业尚缺可比较的完整脱敏指纹。服务器按原版本和实际范围取差集。 [R1 归因](evidence/gitleaks-attribution.json) · [R5 证据](evidence/r5-gitleaks-fingerprints.json) |

[默认 #202 契约作业](https://github.com/Cthaat/NekoTribe/actions/runs/46271869628/job/141374360738) · [默认 #202 应用作业](https://github.com/Cthaat/NekoTribe/actions/runs/46271869628/job/141374420593) · [R5 四树](https://github.com/Cthaat/NekoTribe/actions/runs/46272438326/job/141376121222) · [R5 原扫描](https://github.com/Cthaat/NekoTribe/actions/runs/46272438326/job/141376121032)

Nuxt #218 与 #220 早期作者回执原件 SHA-256 为 `21e70c7e7972d1c11b4bdf3ca53bca56b93ff6f5708b3fa15f7b73872fae6d9c`。关闭和开启均发现原频道 POST，开启另增三条 GET。新 #220 的原 POST handler blob 仍为 `6ea29b412db49a8e2cf0839131fa4d08c402cde1`。权威后继已更新 `createChatMessage` 的预留转发字段 40001 和不可见线程目标 40401，并提供显式组合发现。首次统一验收须复核最终组合及三端错误封套。 [门禁装配](gate-preparation.md)

## 启用候选装配

1. 使用互相隔离的 `authority`、`formal/{nuxt,go,rust,flutter}`、`candidate/{nuxt,go,rust}` 和 `combined` 目录。逐树回读原 PR head、tree、祖先、受管输入的原始 Git blob 与 SHA-256。候选 overlay 另记组装差异，业务来源、权威输入和运行制品用独立摘要关联。临时修改不得留在各作者工作树。
2. Nuxt 的独立装配只从 R5 引入确证的 schema 定义 blob `8077d7f3296746f2cf324550765bd119bac3ba59`，选用实际 lockfile 的 Nuxt 4.4.2。启动发现的三个开关为 `NEKO_NUXT_CHAT_THREADS_DRAFT`、`NEKO_NUXT_CHAT_SEARCH_DRAFT`、`NEKO_NUXT_CALL_HISTORY_DRAFT`；Redis worker 另用 `NEKO_NUXT_CALL_PERSISTENCE_DRAFT`、`NEKO_NUXT_CALL_REDIS_DURABILITY` 与受保护的绝对文件路径。各条件均需现场证据，环境变量中的 verified 字样没有证明力。
3. Go 候选用相应的 `NEKOTRIBE_CHAT_THREADS`、`NEKOTRIBE_CHAT_THREAD_WRITES`、`NEKOTRIBE_CHAT_GLOBAL_SEARCH`、`NEKOTRIBE_CALL_HISTORY`、`NEKOTRIBE_CALL_HISTORY_RECORD` 和各自 catalog/source 参数。Rust 的读取开关为 `NEKOTRIBE_B22_THREAD_READ`、`NEKOTRIBE_B22_MESSAGE_SEARCH`、`NEKOTRIBE_B22_CALL_HISTORY`，记录另由 `NEKOTRIBE_B22_CALL_RECORD` 和 `NEKOTRIBE_B22_CALL_LIFECYCLE_BASIS` 约束。最终值从冻结候选本身读取，不套用另一个栈的开关名、历史偏移或 catalog。
4. 迁移试验用 #185 与 R5 权威目录的显式组合计划。验证 64 条共同历史不变、B2.1 独有 8、B2.2 独有 8，总数 80，顺序摘要见候选表。分别备齐线程列、自 FK/索引，通话历史、抑制表、索引、账本和隔离补偿；先取离线计划，再由获准管理连接操作隔离库并记录二次迁移零新增。默认、完整、部分漂移、坏账本各用不同 schema，保留 HTTP 路径零请求 DDL。
5. 另为 B1.2 #167 的 Go 未读摘要保留一个组合比较。当前 #221 树缺该路由，须用 B1.2 已审固定版本装配后看公开/私密频道从可读根和子消息的增量如何归零。该附加证据挂在 `thread-create-rollback`，沿用 R5 的 17 个向量。

## 三端 Redis 绑定

| 栈 | 精确来源 | 加载和现场需证明 |
| --- | --- | --- |
| Go | #210 `8d4d0676` 的 `internal/server/call_history_state.lua`，#221 顶层原样继承。adapter 为 `internal/server/call_history_redis.go`。 | 通过 go:embed，构建收据关联已部署实例、编译输入与嵌入原字节。 |
| Rust | #211 `03cc5a55` 的 `src/webrtc/durable.lua`，#219 原样继承。adapter 为 `src/webrtc/durable.rs`。 | 通过 include_str!，保留同一 Git blob 的制品收据。 |
| Nuxt | #213 `dc170d98` 的 `server/services/v2/call-redis-wire.ts`。 | 运行时读取受保护绝对文件 `NEKO_NUXT_CALL_REDIS_LUA_FILE` 并校验 blob；需记录实际部署文件哈希和读取实例。 |

规范 Lua blob `a78d67530750e5e7d74b9972bc2331209008b464`，原字节 SHA-256 `a406daaf6645dbea235117ea9faf6f9c7782e8e25984596139ee9cfee1a5f891`。同一隔离 Redis 部署核 `nt:{webrtc}:` 同槽、deadline/pending ZSET、terminal HASH、Redis TIME、原字节 claim/ACK 和重启持久性。独立恢复只释放原通话仍持有的占线键，等点时非绑定/非法动作不落终态。非排他 claim 要跨端读同一九字段事实，Oracle 未知提交以原事实读回作为确认前提，改写字节 ACK=0、确证同字节 ACK=1、丢答复试=2、仅留 done。跨栈须先清退旧信令写端。 [固定线规](https://github.com/Cthaat/NekoTribe/blob/3df83021ef446d8ed6ca786ef0fa5c239cc4d3b2/specifications/requirements/b22-call-redis-wire.md)

## 17 个向量的证据与分工

`coverage.json` 与 R5 向量顺序和 ID 一致，共 17 个向量、75 行。每个向量有三个单栈行，四个交接向量各增六个有序跨栈方向。已采到 HTTP 时保留独立结果，缺 Oracle、WS 或 Redis 证据按条登记。 [模块接口和唯一归属](adapter-interface.md)

| 可并行工作 | 可复用现有驱动 | 建议责任与缺项 |
| --- | --- | --- |
| 发布证据 1 ID、3 行 | 共享单写者沿用 R5 的默认与启用发现、组合账本及现有 contracts/parity/migration 计划，runner 已绑定独立回执收集器。 | 批次现场须提供绑定最终四树的实际门禁、扫描归因和管理观察者。 [发布回执接面](drivers/rollout/ROLLOUT.md) |
| 搜索 6 ID、24 行 | Web 送达的 `drivers/search/b22-search.mjs` 已按字节入草稿，复用 B1.2 Observer，并输出共享 `continuePage`。 | 需要隔离搜索制品、当期获权和三类时钟证明、Oracle 快照、零业务写及限流控制。 [搜索配置](drivers/search/SEARCH.md) |
| 线程 5 ID、21 行 | Flutter 送达的 `drivers/thread/thread-driver.mjs` 已按字节入草稿，使用共享 Observer 和 Web 的原游标续页函数。 | 正常业务 HTTP/WS 已有入口。等现场提供投递来源、队列 drain、提交/回滚切点、真实旧私密 GET/HEAD/Range，以及迁移和停写对照。 [线程配置](drivers/thread/THREAD-INTEGRATION.md) |
| 通话 5 ID、27 行 | Go 的 `drivers/call/call-observe.mjs` 已按字节入草稿，实际 WS/HTTP 与 Web 的原游标续页共用。 | 部署方和 DBA 提供 Redis 持久化/重启、旧写端清退、原字节 ACK、未知提交及已有获批擦除处理器见证。 [通话配置](drivers/call/INTEGRATION.md) |
| 复授与时间、管理擦除 | 既有 Oracle 独立见证可复用其采集协议。 | 现场部署方、DBA 与管理入口负责人给每次成员/频道权限经历及当期授权时刻、三类历史时间/当前时基、精确 Oracle UTC 与获批擦除业务接线。后端内部擦除函数和测试事务不是既有获批入口。缺入口只阻塞擦除子项和它的重放证明。 |

## 现场的独立证明

- **固定评审** Go #221 原三项及 `e0efa066c93b6f8c8ccf8eaaf164169eaa77186b` 旧筛选同语句分页已获原 Rust 评审静态确认。Rust #217 四项及 #219 `a1bab107bf6f1674fe7a42f23a91222a5d79cd99` 写入两项已获原评审静态确认。Nuxt 业务 `27c98f0c186d778a2e6f94f2598be93eeba58f82` → `40b91d2a85cb9d9849dcc10881e2bb2a96af2120` 的普通引文获权与无消息 ID 帧两项获同源码确认。两份纯清单已远端接入 #218 `6575cca1a55c3591e937ba34fe96b5769a68faeb` 和 #220 `a32be6ccd7e5908ac6df1e5f67c5fb12f803e42a`。最后一次 SQL 重验与提交之间独立屏蔽事务的排序须现场证明。 [Go #221](https://github.com/Cthaat/NekoTribe/pull/221) · [Rust #219](https://github.com/Cthaat/NekoTribe/pull/219) · [Nuxt #220](https://github.com/Cthaat/NekoTribe/pull/220)

- **HTTP/WS** 以候选制品和 endpoint 的固定标识、授权身份、请求 ID、发/收连接与顺序为证。至少分别取本地和 Redis 投递、双实例同源去重、排队中失权后重验、旧私密 URL 的实际 GET/HEAD/Range、禁言和回滚零送达。HTTP 限流关注 `RateLimit-Limit`、`RateLimit-Remaining`、`RateLimit-Reset`、`Retry-After` 及 v2 错误码。
- **Oracle** 按请求串联快照/SCN、DDL/DML、提交与回滚、认证触达和只读查询。必须有 root/child 范围、每次获得读权的权威时间、频道/成员/私信各历史写入时区证明和 DST 无法归属对照。90 天等点取数据库 UTC 与原精度；用经授权的隔离数据和已证可控制时钟，无法观察真实等点就单独标阻塞。
- **管理** 对既有获批单条擦除，用真实授权流程的批准回执、调用绑定和操作者，关联会话锁、终态原时间、抑制行和同一提交。核未经批准无擦除、未知提交读回及 Redis 重放防复活。可独立验证会话硬删和窗口到期，不能拿这些结果替代单条管理入口。

## 唯一交接与回执

最终交一个 GitHub 固定提交，含冻结候选、源码证据摘要、执行词、runner 与固定适配器。runner 与四组适配沿用 `b22-observation/1`。回执登记 run、trial、authority、向量 ID、栈或方向、制品和来源摘要、时间窗、测量分类及缺项原因。按 `PASS`、`FAIL`、`BLOCKED` 汇总，缺独立来源的断言单列。配置、凭据、原始消息、信令和连接身份仅留私有现场。

固定版本涵盖源码、契约、脚本和预期。严格路由、组件执行、真实现场结果和组合应用均随唯一服务器回执返回。
