# A08 通知渠道与验收对照

本文记录 A07 集成候选的源码行为。核对时使用 Nuxt `19fb7b04`、Go `b84eb616`、Rust `59b1ce3f`，Flutter 以 `6e6112a0` 的通知面板为准。下表中的入口相对各自仓库。尚无生产或隔离推送服务的实际投递记录。

## A07 基线链路

| 渠道 | Nuxt | Go | Rust | 当前能证明的行为 |
| --- | --- | --- | --- | --- |
| 站内记录 | `server/services/v2/notifications.ts` 中的 `v2NotificationDelivery`、`canStore` | `internal/server/notification_store.go` 中的 `notificationDeliverySQL` | `src/auth/session_repository.rs` 中的 `type_enabled` | 核对接收账号是否活跃，读取 `n_notification_preferences.is_enabled` 决定是否记录对应类型。需用真实业务动作核实事务及未读数 |
| 在线事件 | 同文件中 `sendWsNotificationToUser`、`publishMessage` | `internal/server/direct_send.go`、`internal/server/notification_events.go` | `src/auth/login.rs`、`src/notification_events.rs` | `n_user_settings.push_notification_enabled` 参与在线通知决策。Redis 发布成功只能证明消息进入发布流程，仍需 WebSocket 收件与客户端消费证据 |
| B3.1 设置 | `server/services/b31/oracle-store.ts` | `internal/server/b31_oracle.go` | `src/b31/oracle_store.rs` | 偏好与浏览器订阅分别落在 `n_user_notif_prefs`、`n_push_subscriptions`。上述常规通知入口没有直接消费这份免打扰设置 |
| 离线 Web Push | `app/components/b31/B31PushAndPrefsPanel.vue`、`public/sw-push.js` | 未定位完整发送器 | 未定位完整发送器 | 浏览器可发起授权与登记。客户端有接收和点击处理。仍需确认是否已有外接投递进程、密钥托管、消费端及重试策略 |
| Flutter | `lib/features/b31/presentation/b31_push_prefs_sheet.dart` | 同一份 HTTP 偏好接口 | 同一份 HTTP 偏好接口 | 仍有手动注册端点与密钥的控件。需将普通用户操作收敛到可用渠道，原生通知能力另行验收 |

## A08 第一批候选

| 端 | 提交与检查 | 变化 |
| --- | --- | --- |
| Web | [#340](https://github.com/Cthaat/NekoTribe/pull/340) · [944455b0 CI](https://github.com/Cthaat/NekoTribe/actions/runs/52211407886) | 仅用当前浏览器登记。拒绝直接复用未归属当前账号的已有本机订阅，换号即清空。区分账号登记移除与本机取消。通知只显示通用标题，点击时再次检查站内目标 |
| Flutter | [#341](https://github.com/Cthaat/NekoTribe/pull/341) · [ba86f46d CI](https://github.com/Cthaat/NekoTribe/actions/runs/52211360528) | 移除手动录入端点和密钥。按服务商域名与创建时间显示浏览器登记。可调整偏好和移除指定记录。换号中止请求并清屏，未启用原生推送 |

两个客户端仅接受目标 ID 相同且 deleted 为布尔真值的回执。A07 三端 Oracle 实现先按账号和订阅编号查询，再单独删除。下列增量已改为核对实际删除行数。现有 DDL 的 uq_push_sub_user_ep 只约束账号内端点唯一。两个账号仍可能同时登记同一端点，客户端拦截不能代替服务端隔离。当前仅适合验证设置流程，尚不能宣称离线送达。

## A08 第二批候选

| 端 | 分支与 CI | 事务回归内容 |
| --- | --- | --- |
| Nuxt | [#344](https://github.com/Cthaat/NekoTribe/pull/344) · [1eb21386](https://github.com/Cthaat/NekoTribe/actions/runs/52214176949) | 先锁账号再查已有登记与配额。满额可续订。缺失、异常行数与锁失败回滚 |
| Go | [#345](https://github.com/Cthaat/NekoTribe/pull/345) · [f50477d3](https://github.com/Cthaat/NekoTribe/actions/runs/52214370597) | 使用测试驱动调用实际处理函数，核对锁、查重和计数顺序及删除回执 |
| Rust | [#346](https://github.com/Cthaat/NekoTribe/pull/346) · [2f71fcb7](https://github.com/Cthaat/NekoTribe/actions/runs/52214541040) | 核对锁失败、配额拒绝、删除行数和提交失败后的回滚 |

三条分支分别包含本端 A07 集成历史。上述 CI 都已通过，使用受控数据库边界。所有 Oracle 写入端都升级后，预期同一个用户的订阅变更均先取得该用户行锁。等候上限为 5 秒，失败不应取得成功回执。若部分实例仍使用旧版，写入顺序不能保证。部署前还需观察与导出等同样锁定用户行的操作是否发生争用。

### 上线前要验证的并发与归属

- 同一账号登记第 10 台设备时同时发起两个新增请求。仅允许一个成功，库内不超过 10 条。使用相同端点并发重试时应返回同一记录。
- 两个实例同时删除一条记录。核对单次实际删除、第二次 40401 和事务失败时的回滚。删除不存在或不属于本人的记录都应返回 40401。只有恰好删除一行并提交成功后才应给出回执。
- 登录新账号不能继承原账号推送。启用发送器之前按脱敏聚合核实跨账号重复端点数量，存在歧义时暂停该端点投递，要求在原浏览器重新确认。禁止仅依据提交的 URL 转移或删除其他账号的记录。
- 独立服务器使用三个不同回环端口连接同一个测试库。每轮固定使用 9 条初始记录。按 Nuxt 与 Go、Go 与 Rust、Rust 与 Nuxt 三组交叉请求，分别执行不同端点争抢剩余一位、同端点续订、重复删除、同端点首次登记并发重放。由第三个实例核对结果。保留事务时间和脱敏行数，任何失败都要检查剩余的合成记录。

## A08 第三批候选与 R3 联合验收

| 端 | 草稿 | 候选提交与 CI |
| --- | --- | --- |
| nuxt | [#349](https://github.com/Cthaat/NekoTribe/pull/349) | [cc931b2f](https://github.com/Cthaat/NekoTribe/actions/runs/52217823809) |
| go | [#351](https://github.com/Cthaat/NekoTribe/pull/351) | [70c171ba](https://github.com/Cthaat/NekoTribe/actions/runs/52219132314) |
| rust | [#350](https://github.com/Cthaat/NekoTribe/pull/350) | [292e7d73](https://github.com/Cthaat/NekoTribe/actions/runs/52219170102) |
| flutter | [#348](https://github.com/Cthaat/NekoTribe/pull/348) | [e76d0823](https://github.com/Cthaat/NekoTribe/actions/runs/52217823244) |

这组候选已包含前两批订阅改动。Nuxt 还包括公开分享与问答复核材料。Flutter 继承 A07 与浏览器订阅管理，仅新增结构清单及联动检查。四端草稿按同组分支检查契约，日志记录每个检出的版本。改为正式 PR 时恢复默认分支配对并重新校验。冻结验收以 R3 中的提交和源码树为准，任一端变更都需重新确认组合。

四个链接对应的 GitHub CI 均已成功。最新的 [Rust 联合契约任务](https://github.com/Cthaat/NekoTribe/actions/runs/52219170102/job/161480771032) 使用上述 Nuxt、Go、Flutter 提交和与 Rust 候选同树的临时合并提交。覆盖 158 项、250 个操作、187 份场景和 425 份共享文件，业务验收标记仍为 0。Nuxt 通过索引与冲突回归，Go 通过 vet 和全量测试，Flutter 通过 1685 项，Rust 四组通过 278 项并跳过依赖 ffprobe 和专用 Redis 的 2 项。首轮 Go 校验值过期及 Rust 取行数类型错误已在本组修正。独立服务器验收待回传。

### 账号归属

同一端点只能有一名登记人。按 HTTPS 域名、默认端口、路径与片段规范化后保留区分大小写的推送令牌。同账号可刷新密钥并保留订阅编号。不同账号争用时依靠唯一索引仲裁，失败一方返回 42201，不能覆盖密钥、收到对方记录或得到成功回执。非所有者删除仍返回 40401。原账号移除后，新登记会使用新编号。不能凭持有 URL 判定设备所有权，离线发送仍需独立验证浏览器订阅和当前账号的关联。

### 升级和恢复

[迁移说明](https://github.com/Cthaat/NekoTribe/blob/cc931b2f60afd65b10889a325fa1f546499e2160/docs/architecture/schema-migrations.md) 记录预检 SQL、停写与恢复条件。显式追加 `a08-push-endpoint-unique-v1`，保留旧的账号内约束，补充 `UQ_PUSH_ENDPOINT`。统一清单由 112 步增加到 113 步。禁止将旧版 B2.3 冻结范围清单当成新的统一清单。若历史端点重复或使用旧地址格式，先暂停，保留记录，由授权人员核实。缺失索引会影响同一 B3.1 结构检查下的其他接口，需覆盖列表、串帖、偏好和导出。不要单栈上线或单独回退迁移账本。

### 独立服务器取证

先对新库、旧库干净副本、重复登记及错误索引副本分别验收，再运行单账号配额竞争与两个账号的六组跨端竞争。核实旧账号数据不变、竞争失败无成功回执、原账号明确移除后可重新登记。使用脱敏行数与时间线，数据库唯一性、业务 API 和真实设备收件分别给结论。没有同库实测和设备证据前，保留待验状态。

## A08 第四批候选与 R4 联合验收

R4 包含 R3 的订阅归属与 113 步清单，未追加迁移。联合验收使用 R4 四个固定提交，R3 仅作回归对照。旧库升级单独从 R2 的 112 步开始。

| 端 | 草稿与检查 | 本轮增量 |
| --- | --- | --- |
| Nuxt | [#352](https://github.com/Cthaat/NekoTribe/pull/352) · [f83d4224 CI](https://github.com/Cthaat/NekoTribe/actions/runs/52220913973) | 在线事件应用偏好。修改分类保留免打扰草稿，状态标识使用保存值 |
| Go | [#353](https://github.com/Cthaat/NekoTribe/pull/353) · [54c9497f CI](https://github.com/Cthaat/NekoTribe/actions/runs/52221327316) | 通知入库前决定是否提醒，私信写入、已读推进和通知沿用原事务 |
| Rust | [#354](https://github.com/Cthaat/NekoTribe/pull/354) · [e0ce4a76 CI](https://github.com/Cthaat/NekoTribe/actions/runs/52220912536) | 统一普通通知、私信和群邀请判断，按 IANA 时区处理夏令时 |
| Flutter | [#355](https://github.com/Cthaat/NekoTribe/pull/355) · [5d94d1bf CI](https://github.com/Cthaat/NekoTribe/actions/runs/52220912603) | 六个分类开关逐项保存，保留未保存的时间输入 |

### 一条通知何时会提醒

先按原有接收人、业务授权和 `n_notification_preferences.is_enabled` 决定是否生成站内通知。原有 `n_user_settings.push_notification_enabled` 关闭时仍不发提醒。以下社区事件还需通过收件人 `n_user_notif_prefs.push_enabled`、分类开关和免打扰检查。没有偏好行采用默认全开、免打扰关闭。查询失败或开启免打扰时窗口无效，静默处理这条社区提醒。关闭偏好编辑入口不会解除已经保存的静默设置。

| 偏好字段 | 对应的通知类型 | 业务来源 |
| --- | --- | --- |
| `mentions` | `mention` | 帖子提及 |
| `replies` | `comment`、`reply` | 普通评论与回复。部分入口把回复记为 comment |
| `likes` | `like` | 帖子、评论点赞 |
| `follows` | `follow` | 新关注 |
| `directMessages` | `direct_message` | 私信产生的通知 |
| `groupEvents` | `group_invite`、`group_post`、`group_comment` | 群邀请、群帖、群评论，仍保留群内偏好与授权检查 |
| 无单独分类 | `retweet` | 转发，仅应用总开关和时段 |

免打扰按收件人时区计算，含开始分钟、不含结束分钟，可跨午夜，起止相同表示全天。纽约 08:00 至 09:00 在 2026 年 1 月 1 日 12:30 UTC 放行，7 月 1 日同一 UTC 时间静默。登录告警和未列出的系统、通话事件沿用各自原规则。增加新类型时需明确是否属于社区提醒。

静默只拦截这条通知的 `notification_created` 在线事件。站内记录、未读提示以及私信双方的 `direct_message` 独立处理。已打开的通知列表可能要刷新才能看到静默记录。用真实动作分别检查两实例事件、未读汇总与刷新后的列表。拒绝权限、查库故障或断线均需单独验证，避免把接收链路异常计为免打扰通过。

四端 GitHub CI 均通过。[最终组合检查](https://github.com/Cthaat/NekoTribe/actions/runs/52221327316/job/161487699626) 使用与 Go 候选同树的合并提交及另外三端上述提交，核对 158 项、250 个操作、187 份场景和 425 份共享文件，业务验收标记仍为 0。Nuxt 通知专项通过 20 项。Go 首轮三项测试读到偏好查询的参数，现已将偏好读取移到通知写入之前并保留原有断言，最终 vet 与全量测试通过。Rust 本次 CI 通过 295 项，跳过依赖 ffprobe 与专用 Redis 的 2 项。Flutter 静态分析和 1686 项测试通过。

当前范围不含离线发送器、手机原生推送、浏览器持有证明或实机回执。独立服务器仍需验证跨后端偏好读写、Oracle 事务与回滚、跨实例静默、换号与设备提醒。

## R9 单次浏览器回执

[Nuxt #369](https://github.com/Cthaat/NekoTribe/pull/369) 与 [Go #370](https://github.com/Cthaat/NekoTribe/pull/370) 继承 R8。Rust 和 Flutter 仍用 R8 的源码树。两个开关默认关闭。该功能只供获准的隔离测试使用。没有新 HTTP 接口、持久化授权或后台推送队列。

| 观察点 | 成立条件 | 证据限制 |
| --- | --- | --- |
| 本机登记 | 根作用域由本站 sw-push.js 管理。登记前确认 VAPID 公钥，保存后重读端点、订阅密钥和账号回执 | 不能推断服务商接受 |
| 页面票据 | 开启 NUXT_PUBLIC_BROWSER_PUSH_CHECK=1，使用已登记的受控标签页。Worker 报告该客户端编号，页面生成随机值和两分钟期限。票据校验值覆盖订阅、账号、标签页、期限与公钥 | 票据只用于关联本轮操作。禁止记录、转发或作为身份凭证 |
| 服务商受理 | 隔离 Go 命令显式启用，指定预期账号。按原账号和编号查有效登记，检查重复端点、实时总开关和免打扰。只向受支持的 HTTPS 服务商发送一个加密测试请求，TTL 为 0 | 2xx 记录为 provider_accepted。设备状态未知，不自动重试 |
| 标签页收到 | 锁屏只显示站点名。Worker 只把随机回执发往指定窗口。页面核对发送方、随机值、时限、登记与当前订阅。设备、控制器或身份变化时不能继续确认 | 不能推断用户已点击或其他设备也能收到 |
| 命令确认 | 操作员将本页回执输入原进程。进程核对回执且在到期前再次读取账号、偏好、订阅与密钥，成功输出 browser_receipt_confirmed | 仅适用于这一次交互。票据在期限内可以由另一获准进程再次输入，各进程回执相互独立。撤销和网络发送无法原子完成 |

### 操作约束

仅在批准的专用设备、隔离 HTTPS 站点、临时密钥和可销毁数据库上由操作员执行。Web 配置 NUXT_PUBLIC_VAPID_PUBLIC_KEY。Go 在私密终端注入常规隔离 Oracle 配置及下列变量，私钥不得进入 Nuxt 或构建环境。

- GO_B31_ENABLE=1、NEKO_B31_PUSH_CHECK=1、NEKO_B31_PUSH_CHECK_USER 指定获准的正整数账号。
- NEKO_B31_VAPID_PUBLIC_KEY 与浏览器配置相同，NEKO_B31_VAPID_PRIVATE_KEY 是匹配的 P-256 私钥，均为无填充 Base64URL。NEKO_B31_VAPID_CONTACT 使用公开 HTTPS 联系页。
- 只支持 fcm.googleapis.com/fcm/send/、updates.push.services.mozilla.com/wpush/v2/ 和 web.push.apple.com/ 下受限的令牌路径。遇到受限地址、代理要求、跳转或其他提供商时停止，不能绕过网络限制。
- 关闭录屏、回显和历史采集。运行 `nekotribe-go push-check --send`，等候输入后从已刷新的设置页开始验证，按顺序通过标准输入交付票据和回执。终端与浏览器时钟需要同步。结束后清除凭据并移除测试登记。禁止在聊天、截图、日志或命令行参数中暴露操作数据。

[Nuxt 4f31b982 CI](https://github.com/Cthaat/NekoTribe/actions/runs/52230035167) 通知专项 24 项通过，无失败或跳过。[Go 619c2064 CI](https://github.com/Cthaat/NekoTribe/actions/runs/52230034981) 的 vet 与全量测试通过。两轮契约任务均使用 Rust d97d492a 与 Flutter 2f2b918c。两份临时合并提交的源码树分别与对应候选一致。

自动化使用模拟传输和浏览器事件，未触达真实推送服务。仍需隔离 Oracle、真实设备与授权服务商回执。面向正式社区事件的提交后投递、去重、重试、离线恢复、失效端点处置和原生推送仍待单独实现与验证。

## 实施顺序

1. 先统一用户能看见的状态。区分浏览器权限、浏览器订阅、服务端登记、发送服务可用与实际收到。删除普通用户手填端点和密钥的表单。取消订阅时分别检查服务端与本机结果，保留失败重试。切换账号后丢弃旧请求和旧设备信息。
2. 按 R4 分类表复核偏好冲突、静默、未读同步和私信投递。保留关闭分类期间的站内记录。核实登录告警、系统通知与通话继续沿用既有规则。
3. 确认已有发送基础设施后再选择接入方式。仅对已提交的通知进行投递，使用通知、接收账号和设备的唯一组合抑制重复，发送前重查账号关系、权限和订阅。失败重试需要上限、过期时间以及清除失效订阅的依据。通知正文默认不包含私信、受限资料或敏感操作内容。点击跳转限站内目标，进入详情重新授权。
4. 在授权测试环境分别保存事件编号、服务端处理状态、供应方接受状态、设备收到以及用户点击的时间。仅记录脱敏标识，禁止记录完整端点、密钥、令牌与消息正文。

## 服务器验收矩阵

| 场景 | 必须记录 |
| --- | --- |
| 同一事件正常发送、事务回滚、重复消费 | 站内记录数、未读差值、两实例在线事件数、每台设备接收数 |
| 关闭具体类型、全局关闭、各偏好表意见相反 | 三渠道各自结果与实际读取的偏好，不用一个渠道推断其他渠道 |
| 跨午夜、相同起止、夏令时转换、修改时区 | 记录 UTC 与本地时间。按草案开始时刻包含、结束时刻排除，相同起止为全天 |
| 取消订阅、设备换号、停用、双向拉黑、权限变更 | 旧账号、旧设备和失去权限的对象无新提醒，旧通知点击不能读取已撤销内容 |
| 网络断开、跨实例重启、设备离线恢复 | 重试与去重状态、通知中心补读、两端未读收敛 |
| 没有获准的推送服务或设备 | 离线投递标记 BLOCKED，仍可独立验收设置和站内记录 |
