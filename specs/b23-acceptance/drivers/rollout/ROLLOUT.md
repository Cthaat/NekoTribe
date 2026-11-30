# B2.3 rollout 观察模块

`run-b23.py` 分派 `b23-rollout.mjs`，覆盖 `knowledge-doc-rolling-compatibility` 三个单栈试次及 `knowledge-doc-migration-readiness` 一个联合试次。沿 B2.2 读取现场独立观察回执，处理两份 #230 目录、离线计划、实际路由发现及 DBA ledger 对照。执行入口以冻结装配为前置。

## 静态输入和现场回执

联合试次的 `artifact` 由模块经独立离线来源绑定运行 #230 的 `assemble-candidate.mjs catalog|ledger` 及 `b23-migrate-db.mjs --plan` 得出。按两个 scope 验证历史并集、固定目录、三个新步骤和各自的 SQL/落账 checksum。检出历史目录所需的三个提交须在 Git 对象库中可读，来源及摘要见 #230 的 `candidate-inputs.json`。

私有 `B23_SITE_FILE` 可设 `rollout.witnessDir` 为现场证据目录绝对路径。可选 `rollout.collector` 为固定绝对可执行文件，`rollout.collectorSha256` 为原字节摘要。调用一次，stdin 原样接收试次请求；同步返回前按 `<trial>.<source>.json` 写独立回执。每份回执包含 `protocol=b23-rollout-witness/1`、`source`、完整 `request`、`binding`、独立的 `receipt`、`complete`、`startedAt`、`finishedAt` 和对应的 `values` 或 `proof`。来源不齐时省略测量。

## 路由

`routes.proof` 中记录 `formal`、`off`、`on` 三个真实来源。每个包含原 contracts/parity 门禁的 `contractExit`、`parityExit`、`operations`、`schemaGaps`；`formal.trees` 为四树 `{head,tree}` 簿。报告从实际门禁返回生成，正式及候选 off 为 225，候选 on 为 233。候选模式另随 `head`、`tree`、`deploymentReceipt` 和实际注册 `routes`；off 与 on 的制品回执分开，on 对应试次制品。每条路由有 `method`、`path`、handler 在该检出中的相对 `handler` 和 Git `blob`。

Nuxt 使用候选锁定依赖的加载器和 Nitro 扫描注册。`node discover-nuxt.mjs "$NUXT_CHECKOUT" "$DRAFT_OPENAPI" off|on` 输出实际发现的这些记录。Nuxt 现场回执缺少 `routes` 数组时，rollout 入口使用当前固定检出直接调用该工具。Go、Rust 由各端现场 registry 发现或基于真实启用进程的注册证据回传同一结构。模块按候选 Git tree 校验 handler blob、核重复或额外注册，并对齐 #222 的八个 method/path。仅有 OpenAPI 文件、源文件搜索或单个 404 不足以证明启用/关闭的注册情况。

## DBA 与旧制品

为 Oracle 19c、23 Free 分别准备隔离 schema，每库只选一个符合实际历史的 #230 scope。DBA 执行选定 scope 的首次显式 apply、只读 check 和再次 apply。回执 `dba.proof.databases` 为两个记录，每个带不透明 `identity`、`oracle`（`19c` 或 `23-free`）、`scope` 和 `catalogSha256`。用 `before`、`after`、`afterRepeat` 提供三个已施加账本的 ID 到 checksum 映射，按 CLI 实际输出序列填写 `applied`、`checkReady` 和 `appliedRepeat`。模块验证前置记录、仅新三步增量和二次零新增。旧制品的拒绝、兼容制品的旧路径、实际 Oracle 字典、零 DDL/DML/NEXTVAL 及硬删级联仍分别从部署、HTTP、Oracle 或审计来源证明。
