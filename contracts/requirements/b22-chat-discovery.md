# B2.2 跨会话消息检索、频道子话题与通话记录

草稿，目标为 master。既有单会话四过滤器、普通频道回复、WebSocket 通话信令及 ICE 接口沿原契约。新增三项 GET。频道写入复用现有 POST，只有启用版本识别新增可选字段。授权数据、查询与有效期来自同一权威只读快照。v2 JSON 信封和限流沿用，响应为 `private, no-store`，三个 GET 均无已读、业务状态或 DDL 写入。鉴权层既有会话触达单独记账。

## 跨会话消息检索

`GET /api/v2/chat/messages/search` 必须登录。必填 `q` 去首尾空白后最少 1、最多 400 UTF-8 字节。沿原单会话语义，不区分大小写，普通文本子串，包括字面 `%`、`_` 和转义字符。绑定所有筛选值，不把排序、来源或通配符串插入 SQL。可选 `scope=all|channel|direct` 默认 all、`sender_id`、`start_at`（包含）、`end_at`（排除），与 q 一同按 AND 过滤。两个范围值用 RFC 3339、Z 或显式 ±HH:MM、0–6 位小数，转换至 UTC 微秒后比较，非法日历值或超过六位拒绝。拒绝重复、未知、非法键及倒置范围。消息文本只取当前正文；附件名、引文、历史正文及通话元数据不参与匹配。

先确定当前可读集合，再匹配与分页。私信和通话历史共用会话读权限：未删会话、本人是有效参与者、双方账号活跃且无任一方向的拉黑。归档本身保留读取资格。陌生人发信偏好沿既有发信路径。首版沿用全局软删，单条本人隐藏延期。隔离候选须证明数据及所有写端均无本人隐藏能力，未知或混用时涉及新私信搜索的请求返回 50301。

频道要求有效频道、活跃群和本人具备当前频道读权。有权的新查询以本次连续授权生效时点作为下界，等点包含。审批以批准生效起算，申请时间不作为获权证据。立即加入、退出后重加、封禁解除、频道 ACL 失权后复授都以本次获权生效时刻开启新窗口。禁言但读权连续有效时沿原窗口。有效历史证据须能唯一关联本次授权和频道，早于本次获权的根、子消息、引文、计数和摘要均不进入新结果。当前已获权但时间不可证明时，受影响的频道搜索、all 搜索及线程读取返回 50301，既有读取沿原规则。删除、权限和根条件共同约束结果及 has_next。全局搜索不提供全量计数、附件 URL、历史引用或来源用户资料，返回 kind、对应 conversation_id/channel_id、message_id、sender_id、当前 content、created_at。每页重核当前授权。

排序 `created_at DESC, source_rank DESC, message_id DESC`，频道 rank=2、私信 rank=1。limit 默认 20 最大 50，鉴权及过滤完成后取 limit+1。续页三个键 `before_at`、`before_kind`、`before_id` 全给或全省，元组严格小于上一页最后项。meta 只含 has_next 和 next_before，末页 null。时间使用精确 UTC RFC 3339（输出固定 6 位小数）。既有无时区 Oracle 列须按来源和写入时期证明时基：频道消息和成员行默认使用数据库宿主的 SYSTIMESTAMP，私信默认使用写入会话的 CURRENT_TIMESTAMP。按已证明的时基转换后再比较，保留微秒，旧 AT LOCAL、FF3、当前会话/宿主或进程时区不得代用。历史来源未知、时区变更未分段或 DST 折叠无法消歧时，涉及该源的已启用请求返回 50301，避免分页悄然缺项。默认 225 保留原单会话分页及已读行为。

## 频道单层话题

`GET /api/v2/chat/channels/{channel_id}/messages/{message_id}/thread` 接受当前频道中可见的未删根。不可见频道、错误频道、根不存在、已删、加入前或把子回复作根，统一 40401。子消息按自身及根的同一权限、加入边界和删除条件重新过滤。返回 root 与 replies，回复按 created_at、message_id 倒序，以 before_at/before_id 独占续页。root 的 thread_reply_count 是当前用户可读未删回复总数，页内容与计数使用同一快照；其他消息上该字段为 0。现行 reply_to 投影必须重新校验被引目标的当前可见和加入时间。thread_root_id 只在关联根当前可见时投影；两字段为旧 DTO 可选新增，旧行未回填。不创建嵌套话题；根不是子回复。旧 reply_to_message_id 不自动改写为话题。

现有 `POST /api/v2/chat/channels/{channel_id}/messages` 在启用线程写入时增加可选 `thread_root_id`（正安全整数）。按既有权限校验发言，禁言等已认证拒绝仍为 40301。现有回复目标若指定，必须属于同一话题或是根。事务沿群→成员→消息加锁，在锁内复核发言、根、引文与附件。跨根、子作根、根早于本次授权或删除均返回 40401。根先删则写失败，子先提交则后续读及投递须重核根。根软删除后，新旧列表、搜索、引文、摘要、计数及本地/Redis 投递均须遮挡子行和旧根。物理硬删通过 FK 同步清除子行。升级先完成相关读写端及 readiness，随后开放新增写入。关闭线程新写入后，读侧继续遮挡已存在的子行。

事项 #26 e530 已批准首版暂缓独立转发。OpenAPI 和客户端不提供该字段或入口，启用候选收到 `forward_from_message_id`（含空值）返回 40001，且不读取来源、不写入、不发送转发事件。既有普通发言及其他已发布能力沿原契约。

## 本人通话记录

`GET /api/v2/calls/history` 必须登录。只含自己是参与者、当前仍有权读取对应私信会话且当前未被阻断的已结束通话。另一个参与者可见的 peer_id 仅取当前授权数据，不展示 IP、网络、设备或会话标识。字段仅含 call_id、conversation_id、peer_id、direction=incoming|outgoing、mode=voice|video、outcome=completed|declined|canceled|missed|disconnected、invited_at、answered_at（可空）、ended_at。发起未获服务器准入或忙线不落库。没有录音、SDP、ICE、TURN/设备字段。不同 call_id 的时间相等按 ended_at DESC、call_id 字节 DESC，以 before_at/before_call_id 整组续页。按 Oracle UTC 保留 90 天，刚好到期从读侧移除，后台按同一界限有界重试，不修改旧信令协议外壳。

### 终态、占线与补偿

三端同槽物理键、原始字节认领和确认见 [Redis 交接](b22-call-redis-wire.md)。

由同槽 Redis 原子状态转换取 Redis TIME 的 UTC 毫秒。应答时间取合法 ACCEPT，成功接收 SDP ANSWER 才进入 connected。到期判定先于同一毫秒的客户端动作，超时的 ended_at 取权威截止时点，迟到扫描使用原时点。已接受后延续同一 active 截止，SDP 与 ICE 不续期。正常终止映射如下。

| 合法触发 | outcome |
| --- | --- |
| 响铃时受邀方拒绝 | declined |
| 响铃时发起方取消或绑定连接断开 | canceled |
| 响铃截至等点 | missed |
| await_offer 或 await_answer 的挂断、绑定连接断开或到期 | disconnected |
| connected 的主动挂断 | completed |
| connected 的绑定连接断开或到期 | disconnected |

未准入、忙线、非绑定连接或不合法状态不生成终态。准入与独立 deadline 索引同槽原子写入，阶段变化更新该索引。至少保留可重放的状态事实及占线归属直到终态确证，连接定时器只作辅助。后台在无 socket 时按到期索引扫描，以同一转换入口重验阶段、截止和归属，原子完成首个终态、登记待确认事件、删除该 deadline、仅释放仍归属该 call_id 的占线。终态信号经过原有 WS 类型和外壳。首次终态之后的重试或冲突不得重新创建同一 call_id 或覆盖事实。状态有效期、重复凭据与队列保存不得依赖可自然消失的过期 key；部署须证明持久性、故障转移和不驱逐，不得对未确认项按长度或时间盲裁剪。

待确认记录只允许 call_id、conversation_id、caller_id、callee_id、mode、outcome、invited_at、answered_at、ended_at。ID 值按真实身份无损传递，时间按 UTC 毫秒无损传递。禁止附带 WebRTC 原状态、SDP、ICE、TURN、连接、设备、IP 或令牌。Oracle 无应答时不改变已证明成立的信令结果。Redis 未知提交须重读同一 call_id 状态或原子终态证据，无证据不得声称持久化成功或补造终态。

### Oracle 确认、撤权与擦除

独立消费者校验白名单、时序和终态后，锁对应会话行，核对未删和双方身份，串行化同一会话的消费与获准擦除。会话身份不可复用。关系暂时阻断按每页当前查询 ACL 生效；该读取限制独立于终态写入资格。会话永久删除会阻断对旧会话的写入，硬删事务由 FK 同步移除已有记录。许可存续时，按 call_id 插入首个合法终态。重复或提交丢答须以同 call_id 与完全一致的白名单事实回读才 ACK。冲突、不明锁/事务和无法确证归属留待复核，不把冲突当成功。已证实永久撤销、到期或匹配防重放记录时可终结消费并 ACK，须有相应的权威证据。未来于 Oracle 当前 UTC 的 Redis 终态先阻塞并检查时钟，禁止以入库时间改写事实。

保留窗口以 ended_at 起算，固定 90 天。Oracle 同一快照时间判定 ended_at > now − 窗口可读/可入库，等点及更早不可读/不可入库；清扫按同一界限有界幂等执行。单条通话擦除仅可经既有获批管理流程。获批后，在相同会话锁下从已证实的终态取 call_id 与原 ended_at，同一事务插入/核对 `N_CALL_REPLAY_SUPPRESSION(call_id, reject_until)` 并清除历史。该最小拒绝标记仅存到原重放窗口届满，清扫按 reject_until <= Oracle UTC，严禁用擦除时间延长或用重投递时间刷新。擦除提交未知时须证实历史为空且标记存在，或证实已无重放资格。消费者先查拒绝标记再尝试恢复；会话整删路径由父键和会话不可复用保证。公开 API 不提供单条擦除。信令路径不写 Oracle，通话持久化由独立生命周期消费者负责。

## 结构与发布

Oracle T13 追加 chat-threads 两步，call-history 六步，后两步为防重放标记和清扫索引。保留全部历史校验和。迁移只能由显式管理 CLI 应用，运行时只读字典和账本；带扩展的读取/写入缺需要的结构统一 50301，原选项关闭时行为保持。全局检索沿原消息表和索引起步，需在真实数据量按授权集合及 LIMIT 检查执行计划。后续若加索引另行冻结迁移。B2.1 与本稿的精确目录并集见 [组合账本](b22-combined-ledger.md)。

显式候选为独立 B2.2 增量，基于正式 225，对应 228 个操作。既有 B1/B2.1 草稿的发布与严格门禁仍是前序部署约束，组合后重新核对实际操作数、严格账本目录与 Go/Rust/Flutter 副本。新端点的 40001、40101、40401、42901、50301 与可达发言 40301 均使用 v2 信封。任何数据缺口或未知等待由现场逐项记证。

Nuxt 固定候选发现用 `node scripts/b22-nitro-discovery.mjs CANDIDATE_TREE off|on`。分别在独立工作树检出 #206 `9e283c5259b6c8d9ff1b42c59e70063bdcae13dc` 或 #212 `52b6a05eeea519295369ae9a0a9e3e28c56e300d` 并安装锁定依赖。关闭模式用原始树，开启模式只从本契约固定提交装配 `server/database/schema-definition.mjs`，blob 为 `8077d7f3296746f2cf324550765bd119bac3ba59`。脚本加载真实 Nuxt 配置，比对 OpenAPI 路径、实际 GET 和 Git handler。#206 证明搜索和线程两路，开启时仍缺通话历史。#212 开启时增加 `GET /api/v2/calls/history`，handler 是 `server/handlers/call-history/history.get.ts`，blob 为 `1cf81c4c39dc8daf71602bcfa70a288944f0ea7e`。`complete` 仅表示 Nuxt 三个新增 handler 的发现是否齐全。四树严格门禁与现场运行仍用实际组合候选分别验证。

事项 #26 e530 确认首版的本人隐藏、复授权窗口、转发与通话保留规则。硬删根级联及运维能力仍须通过向量验收。
