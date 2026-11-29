# B2.1 历史驱动接入

b21_history.py 负责冻结 #185 的 history 十个 ID，每个在 Nuxt、Go、Rust 各一行。Python 3.10+ 标准库。将模块与唯一入口的冻结 candidates.json 放在同一目录。已有站点 collector 按 group=history 分流，将 b21-observation/1 单个 stdin JSON 原样传给 python3 b21_history.py，收单个 stdout JSON；其余 group 沿用各自模块。总入口、普通业务端点和现场配置仍由各自负责人维护。

## 现场配置

导出 B21_SITE_FILE，指向只读私有 JSON，路径同时传给唯一入口的 --site。模块复核 isolated、binding、authority、固定目标 head/tree 和 deployment receipt。新增 history.helper.{executable,sha256} 为站点方提供的绝对路径、非符号链接可执行程序及 SHA-256；history.origins 将各隔离实例或本地隧道标号映射到 {url,stack,head,tree,receipt}，url 仅接受显式端口的 127.0.0.1 或 [::1]。默认实例以栈名作标号并匹配 deployments 中的回执。替代实例用于 T25/T13、默认关闭或时区试次，仍须是同一栈及固定制品并有对应独立部署回执。翻页间另一端写入须提供不同栈的固定制品和同一隔离库；驱动在旧游标翻页前额外读最新修订以确认出现了新版本。现场保证各角色、普通帖、独立组帖、资源、候选实例和所有故障夹具均属于批准的跑次。模块不接收任意 HTTP 路径或方法，不走代理或重定向。

controller 独立于正式 B2.1 runner。每次调用 helper 都在 stdin 提交 b21-history-site/1 单个 JSON，包含 {protocol,request,action,phase,...}。request 是 runner 已给的 b21-observation/1 完整身份。成功回 {status:"ok",trial,action,phase,...}；任一缺权、缺夹具或缺相应证据可回 status:"blocked"。helper 命令不应依赖进程内跨调用状态，可在仅现场可访问的目录按 run/trial 保存会话。调用与已批准操作者身份和 Oracle 证据关联。必要的 timeout 或屏障失败后主动恢复隔离试次。

- prepare 的 phase 是场景 ID。验证批准的隔离边界与源绑定，建立本行证据采集窗口，准备只属于该试次的资源；没有启用该能力时拒绝执行。
- fixture 的 phase 是模块里固定的请求名称。回 fixture: {origin,post,authorization,payload?,ageRevisionNos?}。origin 是上面的标号，post 是合法安全整数。仅 anonymous 的 authorization 为 null；撤销会话夹具返回实际已撤销的合成 Bearer。编辑 payload 由现场提供，键只接受 content/markdown/media_ids，清除 Markdown 要用 JSON null，严禁使用生产会话。UTC 两个请求给同一 Oracle 观察中的 younger/exactly/older 顺序的三枚 revision_no。经读取、编辑或撤权联动的 fixture 使用同一普通帖。仅独立负例使用另一条隔离记录或独立形态。
- control 的 phase 对应模块同名操作。所有改动、暂停、时间控制、限流、DBA 入口与故障必须来自已有受控现场机制。phase 的 -arm、-waiting、-act、-release 均带 requestId 及 post，并发有 peerId；-waiting 必须见证请求实际到达屏障，-act 绑定轮换/故障或第二事务的实际锁状态，-release 在任何分支解除该屏障。竞争擦除另带 operationId，与 peerId 一致。缓存审计阶段只在旁路确有逐请求遥测时返回 staleCacheHits。SCN、事务标识、池排队、正式提交、错误和配置版本保留在现场。缺现场设施即阻断对应行。
- finish 的 phase 是场景 ID，收到 observations 中每个普通请求的 requestId、响应 ID、状态、时间、部署回执及有界的 LOB 长度和 SHA-256。只将其用于关联真实服务日志、Oracle 或管理见证。禁止以请求声称的身份或状态替代独立证明。helper 回 evidence.<source>，字段与 b21-observation/1 一致。HTTP 也需要独立的站点请求回执，但 values 由驱动从实际响应计算，其他来源的 values 仅由对应独立来源提供。各 source 回执必须互异，且完成时间位于对应调用内。缺项留空或 blocked，由总入口逐行处理；绝不填入期望值。
- abort 带已经观测的同样字段，释放该试次的屏障和受控资源，保留已收证据。业务模块没有迁移、清库、管理员 CLI 或 Oracle 写凭据。

### 十项覆盖

| history ID | 驱动入口 | 必须由现场提供的独立见证 |
|---|---|---|
| reader-matrix | 六种身份 GET 同一普通帖的历史 | 分派、有效/撤销会话及零业务 DML/DDL |
| revoked-next-page | 保留实际旧游标，逐次比较失去资格后的第二页；另设池等待、授权后本人或无关名单轮换 | 隐藏、软删、撤派、关案、轮换提交和无缓存；各屏障真实到达 |
| ordinary-post-scope | 组帖独立 ID、无记录 ID、非普通帖 ID 的 GET | 来源证明与零群历史查询 |
| descending-continuation | GET 首两条、另一栈 PATCH、GET 最新和旧游标下一页 | 同库同帖及请求零 DDL，纯读请求零业务 DML |
| full-lob-and-markdown | PATCH 长正文尾段，PUT 替换 Markdown，PATCH 清空，GET 快照 | 4000 字符及字节后仍有差异；完整 CLOB 按客户端输入及真实 Oracle 的摘要比对，同事务与单调序号 |
| no-op-rollback-and-race | 相同正文、附件变更、归档 DML 后故障、同帖 PATCH/PUT 竞争 | 实际发生后的回滚、正文/计数恢复、两次有序提交和每次前像 |
| retention-utc-edge | 两种 SESSIONTIMEZONE 的普通 GET、两次真实清理、清理后 PATCH/GET | Oracle 首条 ACL UTC 和存储列的实际精度、三年龄分类、清扫窗口和单调计数 |
| synchronous-erasure | 获准硬删、现有维护 CLI、失败回滚、并发编辑和读取 | 批准回执、真实入口、实际 FK、同帖锁、无擦除值再归档；T25 absent 可执行，登记后缺表/别名应零 DML |
| readiness-and-rollout | 默认关闭下普通编辑/详情；启用后的表/索引/计数不完整 GET 和四种 T25 PATCH | 实际 T13/T28/T25 结构、先升级写端、显式首轮和二轮、拒绝零 DML/DDL |
| invalid-query | 固定五个非法请求与已安排的受控限流 GET | 独立限流夹具、标准封套、私有响应和请求零 DML/DDL |

readiness 的 t25ArchiveStates 顺序是 absent、ready、已记账缺表、同名别名。synchronous-erasure 的 approved-hard-delete 使用站点批准的硬删边界，不将普通软删除当硬删；Nuxt 维护脚本、Go/Rust 的 post-revisions 子命令由管理员调用。并发与后置故障两组，旁路须看到实际 DML、事务/锁和最终状态而非仅看到 HTTP 状态。对读取类零 DML 计数，与认证触达和准备阶段写入分账；回滚发生过的 DML 不能算作零。驱动另外生成 noopAttachmentRaceCodes、rollbackRequestRefused 和 afterPurgeHttpCodes 三个 HTTP 观测键，供覆盖表所有者选入现有行；冻结表未要求时仅留在现场请求回执。

### 名单轮换与留存

revoked-next-page 的 supplementary 带 pool-wait-self、pool-wait-unrelated、in-flight-self、in-flight-unrelated 的实际 HTTP 状态、业务码和请求 ID。对 Nuxt 同页轮换单独使用 in-flight-*、对应现场 source=control 回执以及各请求的部署标签，不能拿 Go 返回前重读、池等待或下一页结果代替。覆盖表中 inFlightSelfAndUnrelatedRecorded 仅证明两类在途试次已采样，不预先指定 HTTP 结果。原始值留现场并通过独立不透明回执查阅。若窗口、配置版本或实际发出的请求不可证，则本行 BLOCKED。

暂无现场 helper、会话、Oracle、批准及受控故障资源的执行证据。本交付只包含模块和接线协议，未调用 collector、管理入口或产品路由。
