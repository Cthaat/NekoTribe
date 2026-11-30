# B2.2 R5 线程现场观察

唯一入口由契约作者维护。把本目录置于 `drivers/thread`，用 `node drivers/thread/thread-driver.mjs` 接收 `b22-observation/1` 的一个 stdin JSON。将 B2.1 已有 `drivers/interop/backend-io.mjs` 放在本批次共享的 `drivers/shared/backend-io.mjs`，保持原 `Observer`。跨端分页调用 Web 组的 `drivers/search/continue-page.mjs`。WebSocket 沿用 B1.2 的 Node `ws` 连接参数与本人 welcome 校验，增加聊天频道订阅与双连接观察。运行依赖 Node 和已有 `ws` 包。

静态对接使用的共享 HTTP 模块 SHA-256 为 `8996eeac82e0d204aad6ddc22853765901491dd5dad30a44e53f5d66c3901866`。Web 续页模块为 `54e8390cab67f4409def96a8f8b87547ec8777ee6a59a7aa94328e2733d89bc7`。

权威固定于 R5 `3df83021ef446d8ed6ca786ef0fa5c239cc4d3b2`。从 `B22_CANDIDATES_FILE` 读取各端 head/tree，从 `B22_SITE_FILE` 读取隔离配置。模块只使用 runner 请求里的 measurement source/key，整棒 runner 负责比较其冻结期望。每个完整的测量值来自本试次观察。证据不全时，已有结果仍保留，缺少的键由 runner 标记 BLOCKED。stdout 协议只有 binding/status/evidence。私有文件记录请求 ID、阶段、状态、计数和未完成项。

## 配置与试次绑定

站点包含 `isolated`、`binding` 和 `sourceBindings`，绑定值与 runner 请求一致。配置 `thread.receiptDir` 和 `thread.witnessDir` 为隔离环境中的绝对目录。前者由本模块写脱敏关联记录，后者由独立 DBA 或部署观察方提供只读文件。没有来源绑定的测量保持缺项。同一 run 的 fixture lease 仅被使用一次，未知提交重跑需部署方重新分配隔离夹具。

`thread.deployments[alias]` 包含 `backend,head,tree,origin,receipt`。每个真实使用的 HTTP/WS origin 均须与固定制品及部署回执关联。有方向的 target 只用于线程续页，别名依次对应 producer 与 consumer。`thread.fixtures[case][target]` 需要 `lease,disposableWrites:true,enabled,actors`。各角色的 `userId,tokenEnv` 使用现有 Observer 配置，其中 `tokenEnv` 指向现场 `B12_*` 环境变量。HTTP 请求日志中的 `X-B12-Step` 包含 `b22-<trial>-<step>`，WS 升级带 `X-B22-Run`、`X-B22-Trial` 与独立 `X-Request-ID`。

| 向量 | 真实驱动及所需夹具 | 独立见证和证据缺口 |
| --- | --- | --- |
| thread-root-first-and-next | `channelId,rootId,replyIds,quotes,ordinaryId,ordinaryQuoteId`。replyIds 是显示顺序的三条已知回复，前两条同微秒、第三条仍在当前获权窗口内。quotes 以根及子 ID 指向可见引用或 null。真实首末页、独占续页、根计数与旧列表字段。跨端另有 `consumer`，把 producer 原响应交共享分页函数。 | `oracle-fixture.threadFixtureBound` 核真实获权、时点和种子，`oracle-scn.rootAndCountShareSnapshot` 核同请求的同快照。HTTP 结果只证明页面一致性。 |
| thread-hidden-root-and-target | `hidden` 下需要 wrong-channel、hidden-root、soft-deleted-root、pre-join-root、child-as-root、public-nonmember、outbound-block、inbound-block。每项给 `{channelId,rootId,actor}`，实际 GET 和原 POST 分别记录 40401 和空 data/meta。 | `oracle-fixture.hiddenTargetMatrix` 证明各拒绝种子，`oracle-audit.refusedBusinessDml` 核零业务写。缺种子时保留子项。 |
| thread-create-rollback | `channelId,rootId` 的普通引用及合法单层发送，旧列表和新线程分别读取。可加 `otherRootChildId,mutedActor` 观察跨根 40401 与禁言 40301。两条 WS 路径分别看两账户的同条新子消息和实际接收次数。 | 完整 HTTP 矩阵仍需经许可的软删时序、关写后遮挡、旧私密附件 GET/HEAD/Range、摘要/引文/搜索/计数控制。完整 WS 矩阵还需排队撤权、重复投递、回滚零事件与删根顺序的独立观察。Oracle 回滚零写、根删顺序及级联由审计/事务见证。缺这些控制时保留正常观测，完整矩阵 BLOCKED。 |
| forward-projection | `channelId,rootId,absentId,attachmentId`。测试独立转发字段仅来源、正文加来源、null，再用不存在来源复核。普通正文引用、附件和合法线程回复为实际对照。WS 在本地与 Redis 拒绝试次分别计帧。 | 需隔离发送窗口、完整 drain 及两连接路径证明才能定性零事件；Oracle 审计核零业务 DML。 |
| thread-schema-partial | `channelId,rootId,broken,disabled`。broken 为 missing-column、wrong-self-fk、missing-index 对应部署别名。同一向量读写各观察 50301，关闭部署观察新线程无路由，以及普通发送和列表可用。 | Oracle 字典确认三种物理形状，审计确认请求零 DDL，显式管理迁移记录第二次零新增。 |

## WS 与独立见证

设置 `fixture.delivery.local`、`fixture.delivery.redis`。每项有 `sender,receiver,channelId,rootId,windowMs`，转发子项另需 `absentId`。两账户须是不同的已授权成员，有独占频道和足够观察时间。local 的两连接连同一实例，独立报告 Redis 已关闭。redis 的连接落不同实例，要求实际订阅 ACK 并由 broker 观察证明该来源。环境配置与同机回环只决定向哪里发请求。待采集 drain 确认后才输出带来源的 WS measurement。来源缺失时私有记录仍保留双端接收次数。正向成功检测使用消息 ID 和线程根 ID。

独立观察方写 `<trial>.<source>.json`。文件完整回显 `request` 信封，并含 `binding,trial,complete:true,receipt,observer,startedAt,finishedAt,requestIds,values`。窗口在请求打开后，且结束时间不可在未来。requestIds 指向该 trial 的实际业务请求，不能使用预检或其他 trial 的 UUID。观察方可用 HTTP request header 实时关联，或读取本模块完成产品动作后写出的 `<trial>.requests.json`。最终私有记录为 `<trial>.json`。受保护的 receipt/observer/brokerReceipt 使用无凭据的短索引。

WS 独立文件另给 `delivery:{source,drained,connectionRequests,senderInstance,receiverInstance,redisDisabled,redisObserved,brokerReceipt,threadMatrixComplete}`。connectionRequests 顺序为发送者与接收者的升级 UUID。requestIds 须同时包含两个升级与该路径的实际 POST UUID。source 为 local 或 redis，local 证明同一 sender/receiver instance 与 redisDisabled，redis 证明不同 instance、redisObserved 及真实 brokerReceipt。完整的回滚向量可由独立观察方提交 `values.threadDeliveryMatrix` 和 `threadMatrixComplete`，前提是已有真实时序控制及完整观测。

现场缺少 Oracle、部署或 broker 证据时，对应测量保持缺项。当前只静态核查，运行由独立服务器的整棒入口执行。
