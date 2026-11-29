# B2.1 跨栈收藏与编辑历史验收

交付给契约作者的分派目录。入口为 executable `b21-interop.mjs`，运行时 Node.js 22 与系统标准库。安装时保留 100755，保持同目录的 `interop-cases.mjs` 与原样复用的 `backend-io.mjs`。总批量入口 `run-b21.py` 仍独自负责调度、候选 pin、契约向量、固定期望、回执与最终分类。本目录只消费 `b21-observation/1` 的 `group=interop`，每次一条。采用同一批次由 stdin 传入的 run、trial、authority、vectorSha256、writer->reader、heads、制品回执和分源审计绑定。

| ID | 有序方向 | 本模块产生的实测 | 缺场内证据时 |
|---|---|---|---|
| bookmark-writer-reader-pair | Nuxt、Go、Rust 各写向三栈，含三个同栈对照，共 9 行 | 同一账号由 writer PUT 归类，reader 按 post_id 查该合集及 contains_post；reader DELETE 主书签，writer 再查。独立两个种子分别固定 attach 先提交、unbookmark 先提交，真实重用这两个端点观察结果；记录同一 owner 行锁、主行和映射、零请求 DDL。 | 缺同一 Oracle 证明、专属 owner、三帖种子、控制两种竞争顺序或同试次 DML/Oracle/control 观察，BLOCKED。 |
| revision-writer-reader-pair | 同上 9 行 | 同一作者在 writer 做两次 PATCH，reader 用作者和已分派的审核人实际翻页，对比完整 content/Markdown、前驱序号、实际游标、窄投影与缓存策略。用同一审核会话和旧游标在撤派后复查 40401。独立见证核对长 LOB 前驱、正文和归档同一提交、连续修订号、纯读无业务 DML、零请求 DDL。 | 缺同一 Oracle、未归档的新帖种子、实际授予/撤回目标帖分派、同一 reviewer 会话或独立 DML/Oracle 观察，BLOCKED。 |

### 最小私有配置

沿用 runner 的 B21_SITE_FILE、isolated、binding、deployments.<stack>.{head,tree,receipt}、sourceBindings。新增 `interop.origins.<stack>` 为部署回执登记的 HTTPS/HTTP 隔离 origin，须以协议和 authority 结束，无路径、查询或凭据。优先使用隔离 HTTPS。传输入口直接复用 B1.2 Observer.http 与 endpoint，禁重定向，携带真实 X-Request-ID。其既有 X-B12-Run/Case/Target/Step 头原样传递，对应本轮 B2.1 绑定，Step 带 b21- 前缀。把每个请求 ID 绑定到本次 trial 对账，不能凭 header 推断身份。部署方在同源会话配置中确保两端请求都可认证到同一 owner，两个栈端点指向同一套已迁移 Oracle 数据。

- `interop.fixtures.<case>.<writer->reader>` 提供不可复用的 `lease`、`disposable:true` 和 `actors.owner.{userId,tokenEnv}`。历史项另给不同账号的 `actors.reviewer`。tokenEnv 使用原 transport 的 B12_… 变量命名约束，值由私有部署注入。程序向两个服务的普通 /users/me 验证 owner，并在 reader 验证 reviewer。
- 收藏项提供 `collectionId`、`serialPostId`、`attachFirstPostId`、`unbookmarkFirstPostId`。owner 专属空合集、三条独立且可见的普通帖子。普通串行项初始无主收藏也无映射；两并发项预留各自无映射的主收藏，以便 unbookmark-first 的删除确实作用于主行。每轮使用独占 owner 或记录不会影响同一合集的其他写者。
- 历史项提供 `postId`、`original.{content,markdown}`（与现场真实初始长 LOB 一致，Markdown UTF-8 大于 4000 字节，文章仍可视，编辑序号 0）和当前对本帖有效的 reviewer。提供获准的撤派控制入口，可保持同一会话和平台身份。模块只通过公开 PATCH/GET 处理文章，不直接访问字段。
- `interop.controller.{executable,sha256}` 绑定已获准隔离控制器。由其准备/验证种子，在真实事务或请求入口设置控制屏障，并调用真实撤派接口。参数仅取本行私有配置。用 `interop.auditDir` 读独立观察方的回执，`interop.receiptDir` 则用于本 CLI 写一次性执行占用和脱敏 HTTP 证据（两者不同）。都为预先存在的绝对私有目录。claim 按 run+lease 排重，失败或中断后保留，不重发原写入。每行应使用新的 lease 与种子。
- 配置、凭据、原始正文、Oracle SCN/事务记录与角色细节留在场内。共享 stdout 只含 runner 允许的字段、布尔值、计数和不透明回执。

### 控制与独立证据

控制器每次从 stdin 接收 `{binding, params}`，以 `{binding,available:true}` 确认可执行。binding 为完整 runner 请求、固定 trees、lease、实际已观察的 requests（UUID、服务名、步骤、角色、时间与实测状态）、阶段和本次 action UUID。无能力应返回 blocked 或 nonzero。ACK 自身只确认可推进，由独立审计方生成以下见证。

1. `bind-isolated-pair` 之前不得执行业务写入。独立 `auditDir/<action>.gate.json` 必须含同一个 `context`（binding）、`sameOracle:true`、`exclusiveLease:true` 与逐栈一致的 `deploymentReceipts`。隔离权限、部署 origin 与 Oracle 服务/容器/schema 由现场核对。
2. 收藏阶段为 bookmark-baseline、bookmark-bound-readback、bookmark-unbound-readback、两次 bookmark-arm-order / bookmark-observe-order。arm 接受两条待发请求 UUID、目标帖与指定第一提交者。控制器在服务端按 UUID 命中已准备好的真实锁/释放安排，模块并发发送两条正常请求。control 输出实际提交先后，DML 核对真实竞争的是同一 owner 行，并保存 Oracle 提交/读回来源。两条并发路径使用各自独立帖子。普通串行四步和两种争用各有自己的请求关联。
3. 历史阶段为 history-baseline、history-remove-assignment、history-verify。baseline 记录原帖两个字段的长度和摘要。撤派要等真实提交并生成独立 `<action>.gate.json`，含同一 context 及 `assignmentRemoved`、`targetPostUnchanged`、`sameReviewerSession`、`globalAuthorityUnchanged` 四个真实观察布尔值。history-verify 提供前驱的长度、SHA-256，观察方按实际 Oracle CLOB 比较，不把正文写进回执。旧游标取前一页真实 meta。
4. seal 确认链完整后，独立文件 `auditDir/<trial>.<source>.json` 写 `{context,evidence}`，context 与 seal binding 完全一致。evidence 沿用 `b21-observation/1`：binding 为 sourceBindings.<source>，trial、complete、receipt、startedAt、finishedAt、values 按主契约，且每源使用不同回执。缺精确请求窗口、DML/同 Oracle 或不完整的观察不能给出通过值。HTTP 源由本模块直接根据业务响应与实际读回复核，receiptDir 内保留其请求关联和安全的实际字段。主入口比较固定期望，已观察的差异为 FAIL，必要观测缺失为 BLOCKED。单方观察无法代替双端证据。

开发期仅静态核对，18 行都没有现场回执。
