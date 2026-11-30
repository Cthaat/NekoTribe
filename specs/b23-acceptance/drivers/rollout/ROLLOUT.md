# B2.3 rollout 观察模块

`run-b23.py` 分派 `b23-rollout.mjs`，覆盖 `knowledge-doc-rolling-compatibility` 三个单栈试次及 `knowledge-doc-migration-readiness` 一个联合试次。沿 B2.2 读取现场独立观察回执，处理两份 #230 目录、离线计划、实际路由发现及 DBA ledger 对照。执行入口以冻结装配为前置。

## 静态输入和现场回执

联合试次的 `artifact` 由模块经独立离线来源绑定运行 #230 的 `assemble-candidate.mjs catalog|ledger` 及 `b23-migrate-db.mjs --plan` 得出。按两个 scope 验证历史并集、固定目录、三个新步骤和各自的 SQL/落账 checksum。检出历史目录所需的三个提交须在 Git 对象库中可读，来源及摘要见 #230 的 `candidate-inputs.json`。

私有 `B23_SITE_FILE` 可设 `rollout.witnessDir` 为现场证据目录绝对路径。可选 `rollout.collector` 为固定绝对可执行文件，`rollout.collectorSha256` 为原字节摘要。调用一次，stdin 原样接收试次请求；同步返回前按 `<trial>.<source>.json` 写独立回执。每份回执包含 `protocol=b23-rollout-witness/1`、`source`、完整 `request`、`binding`、独立的 `receipt`、`complete`、`startedAt`、`finishedAt` 和对应的 `values` 或 `proof`。来源不齐时省略测量。

## 路由

`routes.proof` 中记录 `formal`、`off`、`on`。每个包含实际 contracts/parity 门禁的 `contractExit`、`parityExit`、`operations`、`schemaGaps`、原始检查输出摘要 `contractLogSha256` 和 `parityLogSha256`，以及四树 `trees` 的 `{head,tree}`。`formal` 使用固定四树，`off` 和 `on` 使用三端所选候选与固定 Flutter 树。正式及候选 off 的契约门禁为 225，候选 on 为 233。候选模式还记录 `head`、`tree`、`deploymentReceipt`、最终镜像或二进制的 `artifactSha256` 和实际注册 `routes`。每条路由包含 `method`、`path`、候选中的相对 `handler` 和该 Git `blob`。

现场将候选 off 的 `{head,tree,receipt,artifactSha256}` 记入 `rollout.compatibleDisabled[stack]`，将 on 的相同字段记入 `deployments[stack]`。两个部署回执必须独立，启用回执同时等于业务试次使用的回执。二进制或镜像可因部署仍用同一制品而摘要相等。路由证明与部署来源的制品摘要冲突记 FAIL，缺真实部署、门禁或路由证据留 BLOCKED。实际运行的注册新增项应为 off 零条、on 八条，契约门禁的 225/233 另外回传。

优先使用现场回执的完整 `routes`。缺数组时，rollout 从同一固定检出按 `tools.routeInventory.probes` 校验工具文件摘要，再调各栈原作者交付的探针。探针统一输出单行 `{head,tree,mode,routes}`，按候选 Git tree 校验 handler blob、核重复或额外注册，并对齐 #222 的八个 method/path。Nuxt 使用候选锁定依赖的配置加载器与 Nitro 扫描。Go 用离线 `go test -overlay` 调正常装配，观察实际分派堆栈。Rust 从固定 archive 调用生产原生注册函数，以内存路由分派及 Allow 确认方法，并回读源码绑定的 handler blob。Go/Rust 探针要求已准备的锁定依赖。编译超出单次探针的 450 秒预算时，现场先采集两模式结果，再由同试次见证回传。三者的探针输出证明 0/8 注册，完整严格门禁、实际部署和业务验收各有独立回执。

## DBA 与旧制品

为 Oracle 19c、23 Free 分别准备隔离 schema，每库只选一个符合实际历史的 #230 scope。DBA 执行选定 scope 的首次显式 apply、只读 check 和再次 apply。回执 `dba.proof.databases` 为两个记录，每个带不透明 `identity`、`oracle`（`19c` 或 `23-free`）、`scope` 和 `catalogSha256`。用 `before`、`after`、`afterRepeat` 提供三个已施加账本的 ID 到 checksum 映射，按 CLI 实际输出序列填写 `applied`、`checkReady` 和 `appliedRepeat`。模块验证前置记录、仅新三步增量和二次零新增。旧制品的拒绝、兼容制品的旧路径、实际 Oracle 字典、零 DDL/DML/NEXTVAL 及硬删级联仍分别从部署、HTTP、Oracle 或审计来源证明。
