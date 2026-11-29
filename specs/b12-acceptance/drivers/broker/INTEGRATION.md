# B1.2 broker 适配材料

契约作者将本目录四个文件放入唯一批量入口的 `drivers/broker/`。本材料只接收该入口通过标准输入传来的单个 broker ID，并遵守原有回执协议。适配器没有单独的调度、部署或服务端采集步骤。

## 归属与固定引用

- 批量入口为契约作者的 `run-b12.py`。已有 `drivers/backend/backend-ws.mjs` 在 HTTP/interop 的 `delivery-isolation` 中使用两台本人设备以及另一测试账号，覆盖会话撤销和 HTTP 对账。该用例没有 Redis 发布次数。broker 组复用同包 `backend-io.mjs` 的身份、部署版本、HTTP 和证据处理。既有后端适配包提交为 `997a2d40601b4ce0a30354e9d29cad75fcf0c052`。
- 冻结契约 #158 为 `7a5669a1151c479eb78070fc9579555ee5ca98bb`，文件 `specifications/scenarios/notification-websocket.json` 的 Git blob 为 `53c439e01e51e251a46edf0b2768ba23a2a0f9d9`。入口核对文件字节、ID 顺序及完整输入对象。其中 raw 只参与本地等值核对。
- 既有向量消费者为 Nuxt `795c6d7d3b946c034f12dfb317e2519a98dac536` 的 `tests/realtime-subscription.test.mjs`、Go `d25e78ebab63422452ad1cbacd65c16872652c66` 的 `internal/server/notification_ws_test.go`、Rust `1ca55dafe5192a3bc3325e9b83f59d980aaa0625` 的 `src/notification_websocket.rs`。Nuxt `server/utils/realtime-subscription.ts:55–56` 静态表明本人摘要会排除本实例来源。既有 `docs/audits/2026-11-13-nuxt-realtime-integration.md` 记录的是历史隔离回归。尚无绑定上述候选的逐 ID 实际 Redis / 双设备回执。

## 接入与证据

在现有 `live()` 增加 `group == "broker"` 分支，覆盖三个后端，调用 `["node", str(HERE/"drivers"/"broker"/"broker-driver.mjs")]`。沿用现有 24×3 循环、600 秒外层超时、执行策略和单一回执文件。验证返回的 evidence 位于当轮 `out/broker-evidence`，文件中的 id、run、status、observed、head、tree、contract、vectorBlob 均与调度一致。仅 product/conditional 三个 ID 有资格在达到条件后报 PASS。完整性检查使用覆盖表区分部分证据与缺证。标准输出含绝对证据路径；退出码 0、1、2 分别对应 PASS、FAIL、BLOCKED。

复用私有 `B12_BACKEND_CONFIG` 的 run、isolated、sites 和 cases[target][caseId]。每个可观测 ID 单独准备隔离夹具，site 与 peerSite 均直接固定到同一目标的两台不同实例，每个 origin 都能与实际部署的 head/tree 对账。两边连同一隔离 Redis。通过 a、device 两个本人独立会话观察；私信和房间场景另有授权操作账号 b。账号配置沿用 userId 和 tokenEnv。必须声明 quietExclusive、disposableWrites 和 readonlyRedisAcl。每个夹具独占本人通知或新消息，实例无其他操作。通知使用 notificationId；私信用 conversationId；房间用 groupId 和 channelId。连接异常或提交结果不明时，由批量负责人核对隔离数据后再安排后续，不能自动重发写操作。

`B12_BROKER_READONLY_URL` 来自隔离实例已有订阅专用凭据。由部署方确认 ACL 仅允许该夹具精确频道订阅及必要握手，连接 Nuxt 已锁定的 ws 与 ioredis 依赖。客户端只订阅本人用户频道，或三份成员身份均已通过产品 API 核实的房间。凭据、消息文本与 Redis 原文不写入回执。运行中仅保存固定字段、匹配布尔值、计数、请求关联号与时序。

先等 Redis 对单个频道的 SUBSCRIBE 确认，两台本人设备均收到本人 welcome 与 connected 且 server_id 不同；房间还要求两端 chat_channel_ready。之后通过一次正常业务写入触发，记录 Redis、本实例设备、另一实例设备的三路匹配次数。完整记录从写入前至 HTTP 返回后至少 2500 ms 的窗口，核对三路时间戳、本人频道或消息 ID。窗口内重复可直接观察；零重复只证明该窗口的外部结果。内部是否实际走本实例回声过滤，须另有既存、同请求与实例关联的授权服务端日志；本材料未找到这样的运行回执。因连接中断、身份或实例无法证明、资源占用而失去观测时计 BLOCKED。隔离实例固定、观测完整但断言失败时保留三路原始计数供定位。

## 逐 ID 覆盖

以下每一行在 Nuxt、Go、Rust 均缺固定候选运行回执，即 72 项均待观察。`product` 指动态合法身份与事件时钟下可验证业务语义。逐字节、特殊数字形式或拒绝分支只按实际证据计数。

| 冻结 ID | 可判定范围 | 触发方法或仍缺的观测 |
|---|---|---|
| `summary-self` | 正常操作可判定 | 把本人一条未读通知标为已读，核对单次发布、两实例本人各收一次及来源实例。 |
| `summary-other` | 仅静态 | 缺少自然产生的错投本人频道样本；其他设备静默无法证明拒绝分支。 |
| `summary-room` | 仅静态 | 缺少自然出现在房间频道的摘要提示。 |
| `summary-presence` | 仅静态 | 缺少自然出现在 presence 频道的摘要提示。 |
| `summary-extra-actor` | 仅静态 | 合法提示只带 server_id，缺少含 actor 的拒绝观测。 |
| `summary-extra-resource_id` | 仅静态 | 缺少含 resource_id 的拒绝观测。 |
| `summary-extra-moderation_pending` | 仅静态 | 缺少含 moderation_pending 的拒绝观测。 |
| `summary-extra-top` | 仅静态 | 缺少顶层出现 room 的摘要提示拒绝观测。 |
| `summary-missing-server-id` | 仅静态 | 缺少自然产生的来源字段缺失样本。 |
| `summary-empty-server-id` | 仅静态 | 缺少自然产生的来源字段空字符串样本。 |
| `summary-clock` | 仅静态 | 正常产品时钟不提供负值样本。 |
| `notification-raw` | 仅静态 | 缺少含单个未配对 UTF-16 代理项转义的合法原始通知及逐字节投递回执。 |
| `notification-negative-clock` | 仅静态 | 缺少自然产生的负数通知时钟。 |
| `notification-fractional-clock` | 仅静态 | 缺少自然产生的非整数通知时钟。 |
| `notification-overflow-clock` | 仅静态 | 缺少自然产生的超过安全整数上限的通知时钟。 |
| `direct-matches` | 只取部分证据 | 正常发送私信可核对双层会话 ID 和双设备投递，缺少 12/12.0 原始字面量与零时钟的组合证据。 |
| `direct-mismatched-ids` | 仅静态 | 缺少内外会话 ID 不一致的真实事件。 |
| `direct-wrong-user-channel` | 仅静态 | 缺少本人合法观察范围内且投错目标频道的真实事件。 |
| `direct-delete-matches` | 正常操作可判定 | 由原发送人删除本轮新建私信，核对消息 ID、会话、来源与三路计数。 |
| `direct-delete-no-content` | 仅静态 | 冻结反例实际携带额外 content；合法删除事件无此字段。 |
| `chat-matches` | 有条件可判定 | 正常在已加入频道发言可观测投递；仅 broker 真正出现显式 room:null 才能闭合该变体。 |
| `chat-on-user-channel` | 仅静态 | 缺少房间消息自然发至用户频道的样本。 |
| `chat-missing-channel` | 仅静态 | 缺少已加入频道内自然缺少 data.channel_id 的样本。 |
| `chat-empty-room` | 仅静态 | 缺少合法频道业务产生的空字符串 room 样本。 |

Nuxt 的 `server/services/v2/chat.ts` 中 `v2PublishChatEvent` 生成命名房间。出现命名房间时保留三路投递数据，`chat-matches` 最终报 BLOCKED。`direct-matches` 保留真实会话匹配与投递计数，最终报 BLOCKED。其余 20 个仅静态的 ID 在读取任何凭据之前就返回对应缺口。
