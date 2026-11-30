# B2.3 验收草稿

本草稿以 #222 R3 的 20 个向量和 8 个新增操作为验收输入。场景展开为 45 个单栈、24 个有向跨栈和 1 个联合试次。`coverage.json` 逐场景登记所需来源并映射到权威原断言，`candidates.json` 锁定权威和迁移文件字节、记录已回读的源码切片及工具。当前源码切片用于审阅，各端最终候选的 head/tree 仍待固定。

## 候选实际范围

| 新操作 | 已回读的实现切片 | 仍需固定 |
| --- | --- | --- |
| POST `/api/v2/ai/posts/{id}/summarize` | Nuxt #228、Go #226、Rust #227 | 最终 SHA、独立评审、JSON/SSE 和 source/audit 对拍 |
| POST `/api/v2/ai/chat/channels/{id}/digest` | Nuxt #232、Go #231、Rust #229 | 最终 SHA 与 B2.2 的获权窗口、FF6、同线程授权/时基的接线证明 |
| POST `/api/v2/ai/translate` | Nuxt #224、Go #225、Rust #223 | 精确候选回读、R3 字节边界和同 Redis 跨端证据 |
| GET、POST `/api/v2/groups/{id}/knowledge-docs` | #230 的 DDL/目录、Rust #233 只读 readiness、Rust owner GET `310bfc65` 与 POST `b0da1048` 已见实际注册源码 | Nuxt/Go 读写、三端所有者权限评审 |
| GET、PATCH、DELETE `/api/v2/groups/{id}/knowledge-docs/{doc_id}` | Rust 固定 CRUD 切片 `b0da1048` 已组装三条 | Nuxt/Go 读写、三端 CAS、移交、直接全文访问边界和缓存 bypass |

同群问答、引用和历史复用既有入口及各端权威的旧交付路径。候选测试必须验证该入口的群文档能力接线、现权限定及旧协议兼容，同群问答本身不增加第九条路由。只有 3 个生成、5 个管理操作的最终三端制品及评审收齐，才登记完整候选。已存在的翻译单开/三生成阶段可作为现场对照，不能代表最终 233。

频道摘要另留一个未裁定的正反对照。保持根、边界、实际来源和全文版本一致，只改变获权代次，且由末次快照证明仍可读全部来源。Go #231 返回 40901，Rust #229 返回 40401。已证明任一实际来源失权的 40401、仍可读但内容版本改变的 40901 已确定。单写者在唯一冻结前明确获权代次是否是这种仍可读的依赖变化，并更新该场景回执键的预期。

## 工具和缺项

- **已可复用。** B2.2 的隔离 HTTP transport 与试次封套，#222 的模板、缓存帧、链接检查和合成模型 transport 夹具，#230 的生成目录、`--plan`、显式 Oracle 管理员迁移、只读 `--check`。合成 transport 的监听及响应种子可用，真实原生后端的 B2.3 单场景组装仍需驱动。
- **待补驱动。** `reading` 补双快照及中断时序、原始 SSE 记录。 `translation` 补生产帧/链接、异栈填充/命中及 TTL/缓存坏字节。 `shared-ai` 补可认证的合成提供方、网络接收侧、quota 故障与日志指标。 `knowledge-docs` 补五 CRUD、同群问答/历史及真索引候选。 `rollout` 补严格四树默认 225 和三端开启 233 的路由发现、老镜像和迁移命令协调。归属及字段见 [观察接口](adapter-interface.md)。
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

离线预检已核对 #222、#230 和四个旧版本正式树。三个最终候选、五组可测驱动及现场信源待固定。草稿只能查看计划或预检，不发 HTTP、不接触 Redis、Oracle 或模型。最终冻结后才允许使用下列形状，由独立服务器统一执行：

```bash
python3 "$BATCH" --execute --authority "$AUTHORITY" --migration "$MIGRATION" \
  --formal "$FORMAL" --trees "$CANDIDATES" --site "$B23_SITE_FILE" --out "$NEW_RECEIPT_FILE"
```

最终输入包含两个权威检出及制品文件摘要、四个正式检出（`nuxt/go/rust/flutter`）、三个候选检出（`nuxt/go/rust`）、已审核驱动和私有现场配置。输出为逐试次 JSONL 和总计，结果为 PASS、FAIL 或 BLOCKED。未知或缺现场配置仍按覆盖表登记缺证项。服务原始输出、模型请求、Redis 缓存原文、数据库账号和认证材料留现场。最终固定前补逐栈路由/handler 发现、实际 CI 结果、最新源码清单和发布的固定 SHA。
