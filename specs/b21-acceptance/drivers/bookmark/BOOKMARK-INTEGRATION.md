# B2.1 收藏夹现场模块

唯一入口由契约作者维护。本目录供 `run-b21.py` 的私有 collector 按 `group=bookmark` 分派，使用 Node 22.x、标准库、四个同目录 `.mjs` 文件。启动为 `node bookmark-driver.mjs`，或由部署方授予入口脚本执行位并以同一 Node 运行。stdin/stdout 使用 `b21-observation/1`，不拦截 history 或 interop。每个输入试次只驱动目标栈一次，三栈共 33 行。模块不修改共享矩阵。执行前由集成者钉定清单中原字节。

`backend-io.mjs` 为 B1.2 `drivers/backend/backend-io.mjs` 的原始字节，sha256 `8996eeac82e0d204aad6ddc22853765901491dd5dad30a44e53f5d66c3901866`。它复用制品 pin、owner 预检、HTTP 限时、请求 ID、直接连接和禁止重定向。B2.1 用 `X-Request-ID` 与私有日志中的 run/trial/step 关联，各阶段只调用冻结 OpenAPI 的普通接口。后端保留 HTTP 结果的原始来源，Oracle、请求 DML 和控制工具拥有各自独立来源。

## 私有站点配置

`B21_SITE_FILE` 沿用入口的 `isolated`、`binding`、`sourceBindings`、`deployments`。每个请求来源先配置独立的绑定名，即使现场还没有该来源适配器，使总入口能继续调用并保留已取得的部分证据。绑定名本身不构成证据。加 `bookmark` 对象，包含以下内容。

- `auditDirectory` 是已存在的绝对私有目录，POSIX 权限 0700，由受托服务账户独占。以排他创建的 `.claim` 绑定每目标、场景、fixture receipt；超时、失败和成功均消费这份 fixture receipt。现场重置后另签 receipt，严禁重放不明提交。每试次私有 `.json` 存脱敏 HTTP 状态、请求 UUID、阶段、采样 ID 和缺相；不含 payload、Authorization、URL 原文或全文响应。不要把此目录加入共享回执包。
- `sites.<alias>` 包含 `backend`（nuxt/go/rust）、`origin`（仅配置的隔离服务原点）、`head`、`tree`、`receipt`、`schemaState`。ready 原点绑定顶层 `deployments.<stack>.receipt`；另备的同制品不同库或部署需要自己的不同 receipt、同 head/tree 和 `parentReceipt` 指向该 ready receipt。授权的多实例或分流控制须由独立见证者确认实际命中。
- `fixtures.<stack>.<case>` 包含 `isolated: true`、`receipt`、`site`（ready alias）、`actors`、`ids`、可选 `schemaSites`。带写的试次明确标记 `disposableWrites: true`。所有账号、关系、帖、合集、会话和配置均为一次性隔离数据。证据采集器按 fixture receipt 解析各对象并核预置条件。切勿在实体数据上运行。id 为正安全整数；无效查询值只来自模块内置合成值。每个 actor 为 `{userId,tokenEnv}`，token 环境变量名必须符合原传输 `B12_[A-Z0-9_]+`，实际值仅在私有环境。配置文件不保存 token。所有者别名 `owner`；只有撤销场景的第二活动会话可与 owner 同用户。
- `adapters.<source>` 包含 `binding`（和全局 sourceBindings 对应）、`executable`（已批准、绝对路径的程序）及其小写 `sha256`。Oracle、DML、control 各用自己的固定程序和凭据域。认证场景也需要 `sourceBindings.control` 用于限流预置，即使该行不会向 runner 上报 control 证据。子过程不会收到 B12 的 bearer 环境变量。不设置某证据源时，该源的字段缺失而对应行 BLOCKED，已取得的 HTTP 及其他来源仍保留。

## 可执行行为及现场前置

| 场景 | 普通接口实测 | 必需夹具、旁证及缺失边界 |
|---|---|---|
| crud-limits-and-uniqueness | list/create/PATCH/delete、读回、重复、50 上限、另一账号同名、非法图标/空和过长名称/排序 | 独立 owner、`cap` 49 条、`other` 0 条，前后 Oracle 比对和审计。允许 other 的一次显式创建，`foreignRowsChanged` 针对未经请求的外账号行。 |
| many-to-many-and-auto-bookmark | 同一可见帖归入两夹、三种拒绝、按帖探针三项布尔 | `post, collection, secondCollection, emptyCollection, foreignCollection, deletedPost, hiddenPost`；before/after Oracle 证明从无主行及映射到一主两映射。 |
| delete-collection-vs-unbookmark-cascade | 删除合集，再用原 DELETE 取消主收藏 | `post, collection, secondCollection`；确认一主两映射，独立读取两个中间状态，审计真实同事务与表集合。 |
| bookmark-list-collection-filter-and-readiness | ready 未筛、筛选、未归类、非法、外人和不存在；absent 三种 GET | `collection, foreignCollection, missingCollection` 与 `schemaSites.absent`；缺独立 absent 实例仍留 ready 观察。DBA 标识实际 schema、DML 审计。 |
| authentication-and-transfer-limit | 匿名提交、由同账号另一会话通过正常接口撤销后再提交、耗尽档位请求与四头 | `revoked` 和 `owner` 先证明确为两个会话，`sessionId` 与 current session 两侧匹配；`limited` 为独立账号/桶，control `arm-rate-limit` 只调整隔离桶。DML 只计三个被拒收藏请求，身份准备另记。缺限流保留匿名和撤销阶段，完整 codes 缺件。 |
| concurrent-assignment-and-unbookmark | 同账号两对真实 PUT/DELETE，另一次正常 PUT 在真实写入后失败 | `attach-firstPost, attach-firstCollection, unbookmark-firstPost, unbookmark-firstCollection, rollbackPost, rollbackCollection` 为三组相互隔离数据。须有真实 Oracle 主行/映射初态与末态、DML/锁/回滚独立见证和协调屏障，绝不能用 HTTP 起讫排序替代事务顺序。 |
| visibility-changes-after-assignment | 通过关注取消、实际拉黑、软删后重查探针、计数及筛选，另直接测组帖 ID | `unfollowPost/Collection/Author`、`blockPost/Collection/Author`、`soft-deletePost/Collection/Author`，每组一个已归类原先可见帖；`blockingAuthor,deletingAuthor` 匹配各目标作者。`groupOnlyPost` 必须经 Oracle 证明仅组帖且无普通帖 ID 碰撞，`collection` 为本人合集。 |
| legacy-unbookmark-schema-boundary | 五个隔离实例上的普通取消收藏，加 ready 的可见 no-op/隐藏/软删 | `schemaSites` 键为 `absent,partial,local-object,public-synonym,unknown-ledger`；对应 `<state>Post`；ready 配 `noOpPost,hiddenPost,deletedPost`。DBA 准备和见证 schema，驱动不执行 DDL。 |
| filtered-pagination-and-invalid-key | 三类过滤 × 三页，核实际 page/page_size、total、has_next，另重复键、全角及零 | `collection` 及 `filter.{q,sort,timeline}` 指向可区分的隔离语料。Oracle 用独立可见关系、顺序、窗口和 total 对照私有实测 IDs，不能用 HTTP 自身作为预期。 |
| hidden-detach-and-rollout | 隐藏／已无映射同形回执；另在隔离的混跑目标尝试写入 | `hiddenPost,collection` 起初有主行及映射；`schemaSites.mixed-writers,mixedPost,mixedCollection` 首次未归类且已证旧写端尚存，独立控制/审计证明隔离及拒写。无 mixed 部署保留 detach 观察。 |
| single-post-assignment-boundary | 两帖分别重复 PUT/DELETE，首帖再提交，第二帖触发写后失败 | `post,secondPost,collection`，真实事务审计核两帖无跨帖事务；两次 Oracle 读证实首帖提交保留；控制证据从固定公开操作清单确认没有 bulk 操作。无控制仍可观察幂等，缺第二帖失败证据。 |

## 私有见证程序协议

各程序收到单一 JSON，形如 `{binding,startedAt,details,requests}`。binding.protocol 为 `b21-bookmark-witness/1`，含 run/trial、case/target、权威及向量 SHA、部署 head/tree 和回执、site/fixture/source 绑定、operation/stage 和随机 nonce。requests 是本轮真 HTTP 的脱敏记录，阶段有唯一 request id。回复须完整回显 binding、设 `status: "observed"` 和不透明 receipt。控制 ack 只表示相同操作真的完成，观察程序不能代替产品或填预期。stdout 只返回 JSON。

- `checkpoint` 由 Oracle 在该瞬间独立读取，按试次保存 SCN/主行/映射/归属等真实证据；before 阶段还须验证隔离初态，找不到可靠初态回复 blocked。无短时 checkpoint 不得用末态补填中间态。驱动按 checkpoint 确认可上报的 Oracle 字段。
- `collect` 按 `details.keys` 请求来源自己的实际结果，并给 `startedAt,finishedAt,complete:true,values`。时间在当前试次窗口内；原始事务、结果集、源时钟和锁回执由该来源私存。Oracle 可使用 `samples` 中的实测分页投影比对独立 SQL。DML 通过实际 request ID 比对正确动作和事务，状态未变不能代替零写。尽可能只返回已测字段。缺原始见证就省略相关字段；只有独立对照可以发现真实不符。在控制端比对冻结发布清单并提供实际操作数量，不能把运行时 404 当作“未发布”证据。
- `action/arm-rate-limit` 通过隔离控制服务对相同部署、actor 和方法预置已耗尽档位。回执应证明命中同桶且不影响其他试次。
- `arm-after-dml` 绑定两个预分配请求 ID，必须提供已批准的隔离屏障，支持最多约 7 秒受控请求期间的等待，且失败、到期或收集器离线时自动回滚并释放。随后 `observe-first-dml` 确认指定真实请求已 DML、未提交。若有第二个请求，由 `observe-owner-lock-wait` 确认同账号 Oracle 锁等待。模块在 finally 调 `release`，result=commit 只在两步屏障见证后发送，其他情况请求 rollback。写后失败试次必须令实际业务回滚且在真实 HTTP 回执中出错。超时保留不明提交证据，不重试。上述 ack 只决定是否继续流程，实际顺序、锁定行及回滚仍需独立来源。

无现场适配器时可得到 HTTP 的真实部分结果，任何缺的来源或字段都会让唯一入口的该行 BLOCKED。见证器只导出 coverage 允许的键及脱敏值，receipt 各源独立。此交付无伪造观察、静态夹具通过结论，也未执行现场测试。
