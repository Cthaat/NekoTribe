# B2.3 首轮固定验收

首轮以 #222 场景 revision 5 的 20 个向量和 8 个新增操作为输入。场景展开为 45 个单栈、24 个有向跨栈和 1 个联合试次。`coverage.json` 逐场景映射权威断言，`candidates.json` 按实际账本范围锁定三端 head/tree、原始权威和工具。本地完成静态装配及证据回读，服务器统一验证运行结果。 [首轮执行词](SERVER-PROMPT.md)

## 候选实际范围

| 新操作 | 已回读的实现切片 | 运行证据 |
| --- | --- | --- |
| POST `/api/v2/ai/posts/{id}/summarize` | Nuxt #228、Go #226、Rust #227 | JSON/SSE、源权限和审计对拍 |
| POST `/api/v2/ai/chat/channels/{id}/digest` | Nuxt #232、Go #231、Rust #229 | B2.2 的获权窗口、FF6、同线程授权和时基 |
| POST `/api/v2/ai/translate` | Nuxt #224、Go #225、Rust #223 | R3 字节边界和同 Redis 跨端证据 |
| GET、POST `/api/v2/groups/{id}/knowledge-docs` | #230 DDL/目录、Rust #233 与 Go #236 readiness，Nuxt #239 `e256b59a`、Rust #234/#235 与 Go #237 管理实现 | 三端群主现权与真实缓存对照 |
| GET、PATCH、DELETE `/api/v2/groups/{id}/knowledge-docs/{doc_id}` | Nuxt #239 `e256b59a`、Rust #235 和 Go #237 管理实现 | 三端 CAS、移交、直接全文访问边界和缓存 bypass |

同群问答、引用和历史沿既有入口。首轮验证群文档能力、现权限定及旧协议。Flutter 正式版本沿用原问答和历史，作为无能力头和占位的旧客户端正控。各端新增三项生成及五项群主管理。

Go #238 的 `72470757` 三项权限及兼容意见，以及后继 `8551727e` 的获准跨源能力头预检，均已获原审静态闭合。两个组合都包含该后继。Rust #240 `3617935d` 的同群、批准、水合和回退已获独立回评。按原试次观察真实预检、现权、零外发和旧能力边界。

共用索引服务始于 `0244f7a2`，最后业务修订 `16d52f60` 已审，部署使用包含 V8 打包和 2FA 元数据订正的 #241 `924f101d`。Go 和 Rust 共用群文档协议。文档索引的 chunk 为必填整数 0–102，旧群帖与评论的可选批准能力单独取证。验收分别见证获准嵌入与发布、索引检索后的 Oracle 水合，以及索引失效时的同群 Oracle 回退。 [固定协议](evidence/b23-group-doc-index-wire.md) · [增补协议](evidence/b23-group-doc-index-review-addendum.md)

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

## 路由、门禁与现场欠证

Nuxt 的固定 Nitro 回执已实读 0/8，Go、Rust 都有已钉原字节的生产注册探针，实际探针执行由整棒负责。每端回传 off 和 on 进程的注册、候选 head/tree 和制品摘要。正式四树严格 225、候选四树关闭 225、候选四树开启 233 分别记录原命令、输出摘要和 schema gaps。入口按 `routes.proof` 逐模式绑定四树及部署回执。 [路由见证协议](drivers/rollout/ROLLOUT.md)

| 待证项 | 状态与取得方式 |
| --- | --- |
| B2.3 完整四树 OpenAPI、源码清单、parity 与显式发现 | 正式四树 225、候选四树关闭 225、开启 233 的离线 contracts 与 parity 已过，均为零 schema gap。启用检查重放了已实读的 Nuxt 源码注册。最终制品的三个原生探针、off/on 实际部署和制品绑定门禁待服务器取得。 |
| 制品与版本绑定 | BLOCKED。发布席提供每端 off/on 镜像或二进制内容摘要、head/tree、构建及进程开关、历史 scope 和真实部署回执。按目标库选一份 Go/Rust 组合，Nuxt 同一候选按所选目录装载。Nuxt 编译时和进程开关均取证。 |
| 问答观察 | 已接 Flutter 后继驱动。显式能力头走正常 POST，按生成回执的 ID 从原 GET messages 取得正文和引用，公开 terms 使用独立公开问答正控。Go 七项 OPTIONS 及真实配置、暖缓存和等锁现场证据待运行。 |
| Oracle 切换 | BLOCKED。DBA 为实际 19c 和 23 Free 各绑定一个独立 schema 与 #230 目录，保留原旧制品拒绝、兼容关闭、排空连接、首施三步、只读 check、再施零增及字典漂移回执。 |
| Oracle 业务与审计 | BLOCKED。群锁后撤销与解散、CAS 两种顺序、暖读移交、CLOB 和软删/级联、B2.2 现时获权/时基、交付前复核及请求零 DDL/DML/NEXTVAL 都需同试次独立证据。 |
| Redis 与模型 | BLOCKED。实际 Redis 见证外层三个头、模型 Lua 单位、缓存共享/TTL 和故障；获批准隔离模型记录实际内容、绑定代次、断线与审批撤销。 |
| 共用索引制品与发布 | BLOCKED。固定实际索引服务制品、独立嵌入批准、群过滤后预排名、发版、客户端 Oracle 水合和索引失效时的同群回退。获准与未获准 Origin 的能力头预检由站点和原客户端在既有问答试次取证。 |

## 单一入口

```bash
BATCH=specs/b23-acceptance/run-b23.py
python3 "$BATCH" --plan
python3 "$BATCH" --preflight --scope "$SCOPE" --authority "$AUTHORITY" --migration "$MIGRATION" --formal "$FORMAL" --trees "$CANDIDATES"
```

离线预检核对 #222、#230、正式树、所选候选、五组驱动和三个原生探针。独立服务器用同一 scope 执行：

```bash
python3 "$BATCH" --execute --scope "$SCOPE" --authority "$AUTHORITY" --migration "$MIGRATION" \
  --formal "$FORMAL" --trees "$CANDIDATES" --site "$B23_SITE_FILE" --out "$NEW_RECEIPT_FILE"
```

输出为逐试次 JSONL 和总计，结果为 PASS、FAIL 或 BLOCKED。按覆盖表登记缺证项。服务原始输出、模型请求、Redis 缓存原文、数据库账号和认证材料留现场。
