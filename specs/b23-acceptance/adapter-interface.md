# B2.3 观察驱动接口

沿 B2.2 一进程一试次的观察封套。固定权威的 `scenarios.json` 提供真实 ID、范围和预期，`coverage.json` 中每个测量的 `covers` 按 1 开始指向该场景的原始 `expect`，一个测量可以涉及多条相关断言。单栈场景各跑三端，有向场景各跑六个异栈方向，同栈正反对照在各试次内完成。迁移为一个联合场景，要求三端连接同一目标库的证明，Oracle 19c 与 23 Free 分别使用隔离库、分别按本库历史固定一个 scope。

## 进程与证据回执

入口为 Python 3.10+ 或 Node 22 CLI。每组交付放 `drivers/<group>`，给出相对入口、运行时、目录内每文件 SHA-256、复用工具的相对路径及 SHA-256、私有现场配置和已实现的测量键。本组读取 `B23_SITE_FILE` 所指私有配置，仅对预核的固定隔离 origin、测试模型和库运行。其他输入分别从 `B23_AUTHORITY_TREE`、`B23_MIGRATION_TREE`、`B23_FORMAL_TREES`、`B23_CANDIDATE_TREES`、`B23_CANDIDATES_FILE` 取。

stdin 为单个 JSON，对照 B2.2：

```text
protocol=b23-observation/1
run trial group case target authority migration heads vectorSha256 openedAt
siteBinding deploymentReceipts sourceBindings measurements
jointBinding (only in the joint scenario)
```

`target` 为 `nuxt`、`go`、`rust`、`producer->consumer` 或 `joint`。有向试次按首次写入、产生缓存或改变版本指明 producer 与 consumer。共同 fixture、账号及各后端身份在私有现场文件绑定。`measurements` 只带 `{source,key}`，预期值由唯一入口裁决。

stdout 只返回一个 JSON，字段 `binding` 完整回显请求，`status` 为 `observed` 或 `blocked`。有证据时返回 `evidence`，按 source 分组，每组为 `{binding,trial,complete,receipt,startedAt,finishedAt,values}`。回执索引应为不含凭据、路径 ID、用户正文或来源数据的短标识。采集某键所需的所有正反对照后才提供布尔值，观察到违反断言提供 `false`，缺证省略。模型、Oracle、Redis 等来源各用各自经过现场确认的绑定和不同回执。操作日志、响应原字节、模型请求及数据库 ID 仅留场内。驱动不可使用规范预期或另一来源的结果填补缺证。

私有站点配置给出 `isolated: true`、site `binding`、按栈的 `deployments[stack].{head,tree,receipt}` 与独立 `sourceBindings[source]`。联合场景还给 `jointBinding`，指向私有的目标库及选定目录回执清单。没有驱动、制品或信源仍逐行登记 BLOCKED。有效独立证据与预期不符时记 FAIL，即使同一行还有缺证。

## 同一试次的业务动作和控制

- **HTTP/SSE。** 用稳定的 `run/trial/step/request ID` 记录每次正常 API，重用 B2.2 `drivers/shared/backend-io.mjs` 的 HTTP 客户端及部署匹配。在 B2.3 adapter 内将 `case` 适配为 `{id}`，将候选 head/tree 与私有 actor、origin 映射给该 transport；认证身份必须复核。SSE 需专用计时采集并区分响应头、空注释、实际发送的帧、结束及断开，最终结构可参考 `app/api/v2/ai-stream.ts`。单从缓冲后的字符串或最终 HTTP 状态不能证明流中间未泄漏。
- **模型和索引。** 可复用权威的合成监听和 transport 夹具作为模型响应种子，补独立隔离的模型/嵌入接收回执及出网计数。私有接收端以试次隔离、合成标记和前后屏障关联真实请求，验证实际目的地、用途中元数据及实际 system/user 字节。默认不依赖服务转发客户端 request ID。部署侧独立见证批准绑定、数据类型、群范围、代次及撤销顺序。无调用需有覆盖完整时窗的接收计数与出网审计。
- **Redis。** 用独立快照/命令审计关联外层准入与内层 Lua 的 Redis DB、bucket、调用成本、TTL 和未确认回执。跨栈缓存从实际 producer 填充，再请求实际 consumer，记录同一隔离账号、密钥及代次、共享缓存标识摘要和模型计数。传输失败/应答丢失/配额拒绝须分别隔离，脚本重复执行、同一次 HTTP 重新发送都不能代替丢应答见证。
- **Oracle、DBA 与控制。** Oracle 权限读取与 DML 见证为独立来源，关联试次连接/事务、SCN 或提交屏障。读路径观察浏览量、已读、历史、会话触达/业务写、outbox 的受影响集合。CRUD 区分合法写、拒绝时零写和 CAS 争用失败；审批变化、会话撤销、所有权移交、授权复授与索引事件都由独立顺序回执对上 HTTP 发起、模型接收和交付。Oracle 老路径原有允许副作用分开记录，不代替新入口零副作用条件。DBA apply/check/二次 apply 与请求安全权限由不同操作者/回执证明。
- **日志、构建和路由。** 审计信源读取实际服务 ai.run、HTTP 结构日志、观测计数，保留旧字段边界、错误路由模板和计数差。同一试次随附构建 digest 和真实标签集合。四树正式基线、关闭后的兼容制品和完整候选的路由发现分别留证，启用态须看到实际注册的八条路由与 handler 原字节，不能以草案 OpenAPI 文本或 handler 文件数量代替。

## 驱动分工

| 组 | 负责人 | 模块接口 |
| --- | --- | --- |
| `reading` | Web 原会话，三端原作者补站点和 ACL 边界 | 4 个帖子、3 个频道场景，通过同一 HTTP/SSE transport 调用实际入口。首快照和末快照的 fixture/并发屏障、合成模型实际请求接收待接。 |
| `translation` | Nuxt 原会话，Go、Rust 补配置映射 | 3 个翻译场景。复用权威 HMAC/链接/模板向量，需统一三端请求、定向 Redis 缓存预置、坏字节 miss、独立 TTL/扣额观察。 |
| `shared-ai` | Go 原会话 | 4 个共享场景含批准、配额、审计及 loopback。接现有合成模型监听，补真实模型请求捕获、网络拒绝观测、Redis 丢回复控制和结构日志/指标采集。 |
| `knowledge-docs` | Flutter 原会话与三端群文档原作者 | 4 个场景。五条 owner CRUD 与既有同群问答、历史调用的正常 HTTP 驱动，补索引滞后/宕机、群 ACL、旧能力和跨栈并行写与撤权见证。 |
| `rollout` | 共享契约单写者和现场 DBA | 2 个场景。模块已接 #230 离线 CLI、Nuxt 实际注册发现及现场回执。旧/新制品、Go/Rust 运行时证据和两套 Oracle 验收按 [rollout 接口](drivers/rollout/ROLLOUT.md) 采集。 |
