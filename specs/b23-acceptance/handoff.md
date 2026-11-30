# B2.3 验收草稿

本草稿以 #222 场景 revision 5 的 20 个向量和 8 个新增操作为验收输入。场景展开为 45 个单栈、24 个有向跨栈和 1 个联合试次。`coverage.json` 逐场景登记所需来源并映射到权威原断言，`candidates.json` 锁定权威和迁移文件字节、记录已回读的源码切片及工具。当前源码切片用于审阅，各端最终候选的 head/tree 仍待固定。

## 候选实际范围

| 新操作 | 已回读的实现切片 | 仍需固定 |
| --- | --- | --- |
| POST `/api/v2/ai/posts/{id}/summarize` | Nuxt #228、Go #226、Rust #227 | 最终 SHA、独立评审、JSON/SSE 和 source/audit 对拍 |
| POST `/api/v2/ai/chat/channels/{id}/digest` | Nuxt #232、Go #231、Rust #229 | 最终 SHA 与 B2.2 的获权窗口、FF6、同线程授权/时基的接线证明 |
| POST `/api/v2/ai/translate` | Nuxt #224、Go #225、Rust #223 | 精确候选回读、R3 字节边界和同 Redis 跨端证据 |
| GET、POST `/api/v2/groups/{id}/knowledge-docs` | #230 DDL/目录、Rust #233 与 Go #236 readiness，Nuxt `095acace`、Rust #234/#235 与 Go #237 管理实现 | Nuxt 群锁后会话复查意见、三端所有者权限评审 |
| GET、PATCH、DELETE `/api/v2/groups/{id}/knowledge-docs/{doc_id}` | Nuxt `095acace`、Rust #235 和 Go #237 管理实现 | 三端 CAS、移交、直接全文访问边界和缓存 bypass |

同群问答、引用和历史复用既有入口及各端权威的旧交付路径。候选测试必须验证该入口的群文档能力接线、现权限定及旧协议兼容，同群问答本身不增加第九条路由。只有 3 个生成、5 个管理操作的最终三端制品及评审收齐，才登记完整候选。已存在的翻译单开/三生成阶段可作为现场对照，不能代表最终 233。

Go #238 的已启用文档问答仍有批准失配后走旧模型或索引的复核项，历史按多条 SQL 水合的同快照及旧客户端能力隔离也待核。沿既有 provider authority 和知识文档试次验实际零外发、当期文档现权与旧能力隔离。

共用索引服务由 Nuxt 原会话维护，Go 接客户端，Rust 复用同一协议。群文档场景分别登记服务端获准嵌入与发布、客户端按当前群能力在索引检索后经 Oracle 水合，以及索引不可用时仅在当前群的 Oracle 回退。前两项需要分别从索引端与 Oracle 取得独立证明，第三项与查询可用性及应用实际响应同试次关联。

频道摘要对照归入原 `channel-digest-unproved-or-revoked`。末次新快照证明根、边界及全部原来源仍可读，唯一变化为授权代次时返回 40901、丢弃本次结果，由客户端按现时范围重发。已证任一来源或边界不可见返回 40401，无法证实现权或时基返回 50301，身份失效沿原认证契约。覆盖表新增旧权限对照、末次快照与实际重发证据。

群锁等待后的会话优先级在 `knowledge-doc-transfer-and-cas` 每个原有方向单独对照。持锁方提交群解散，等待期间失效或轮换会话时为 40101，会话持续有效时为 40401，两组均核文档业务零写。管理 GET 延用 `knowledge-doc-owner-crud` 的 HTTP、缓存和 Oracle 证据，实际启用缓存并在暖读移交后核 Oracle 当前权限及管理接口绕过缓存。

## 工具和缺项

- **已可复用。** B2.2 的隔离 HTTP transport 与试次封套，#222 的模板、缓存帧、链接检查和合成模型 transport 夹具，#230 的生成目录、`--plan`、显式 Oracle 管理员迁移、只读 `--check`。合成接收器和响应种子已固定，现场仍须配合实际隔离后端和独立出网证明。
- **已接分派。** Web reading 21 个试次，Nuxt translation 12 个，Go shared-ai 15 个，Flutter knowledge-docs 18 个，rollout 4 个。Web 带试次头和原字节采集的 transport 在 B2.3 单独固定，其他三个原作者模块继续使用固定的 B2.2 transport。归属及字段见 [观察接口](adapter-interface.md)。
- **三端翻译向量。** 制品探针的 `collect.publicVectors` 使用 `candidates.json` 中的 `tools.translationExporters`。三个生产导出器均声明 `<候选树> <权威树> <head> <tree>`，stdout 返回同结构单行 JSON。Nuxt 使用锁定的 esbuild，Go 使用候选 Go 依赖，Rust 在执行离线 cargo 前需预取候选 Cargo.lock 依赖并具备原生链接器。现场采集器核行的制品身份后并入独立回执。
- **现场设施。** 隔离 Oracle 19c/23 Free、实际获权与两次快照、独立业务审计、可阻塞指定阶段的控制器、同一隔离 Redis 的准入/模型配额/缓存及独立故障、仅获准合成接收端的网络隔离、真实索引范围与失败对照。单个本机模型成功响应不足以覆盖授权、Redis、Oracle 或索引的场景。

## 旧读者与迁移

按每个目标 Oracle 的实际历史选择 #230 的 83 或 92 项目录。同一库使用一个已核准 scope，需要两种 Oracle 版本时用两个独立实例。离线逐 ID 证明两个历史并集，实库按选定目录证明原行、checksum 和表/索引/序列均符合约定。

先部署支持同一联合账本的三端及全部仍接该 schema 的旧功能读者，保持新路由关闭、排空原读者和相关后台进程。留证未升级镜像确实拒绝新已应用 ID，且兼容镜像关闭时旧路由依然可用。由 DBA 独立记录首次 apply 明确新增三步、只读 check 及二次 apply 零新增，另取漂移/部分及未知行变体的请求零 DDL、副作用和序列无取号证据。迁移后新路由仍按完整部署条件才开启。参见 [已审旧读者清单](ledger-compatibility.md)。

## 单一入口

```bash
BATCH=specs/b23-acceptance/run-b23.py
python3 "$BATCH" --plan
python3 "$BATCH" --preflight --authority "$AUTHORITY" --migration "$MIGRATION" --formal "$FORMAL" --trees "$CANDIDATES"
```

离线预检已核对 #222、#230 和四个旧版本正式树，rollout 已可按哈希分派。三个最终候选、原作者驱动和现场信源见 `candidates.json`。草稿模式只运行离线计划和预检。最终冻结后由独立服务器统一执行：

```bash
python3 "$BATCH" --execute --authority "$AUTHORITY" --migration "$MIGRATION" \
  --formal "$FORMAL" --trees "$CANDIDATES" --site "$B23_SITE_FILE" --out "$NEW_RECEIPT_FILE"
```

最终输入包含两个权威检出及制品文件摘要、四个正式检出（`nuxt/go/rust/flutter`）、三个候选检出（`nuxt/go/rust`）、已审核驱动和私有现场配置。输出为逐试次 JSONL 和总计，结果为 PASS、FAIL 或 BLOCKED。未知或缺现场配置仍按覆盖表登记缺证项。服务原始输出、模型请求、Redis 缓存原文、数据库账号和认证材料留现场。最终固定前补逐栈路由/handler 发现、实际 CI 结果、最新源码清单和发布的固定 SHA。
