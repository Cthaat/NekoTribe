# B1.2 后端 HTTP、本人 WS 与提交后对账适配器

集成单位为同目录的 `backend-driver.mjs`、`backend-cases.mjs`、`backend-io.mjs` 和 `backend-ws.mjs`。Linux 入口有 Node shebang，须保留 100755。总分派器可将对应项的标准输入原样交给该入口，透传 stdout 和退出码。版本依据为 #158 `7a5669a1151c479eb78070fc9579555ee5ca98bb`。代码准备阶段没有访问测试服务。

## 服务器配置

使用既有 Node 22、Git 及 run-b12.py 已安装的 Nuxt 锁定依赖 `ws`。普通 HTTP 使用 Node 原生传输，不需要另装包。以私有绝对路径环境变量 `B12_BACKEND_CONFIG` 传入按本轮配好的 JSON。格式见 fixtures.example.json。配置文件和 token 留在服务器，示例中的域名保留给文档。请求完全由固定路由生成，无自定义 URL、SQL、回调命令或代理转发。

- `run` 对应本轮输出目录名，`isolated` 为 true。`sites.<别名>` 为独立测试实例的 origin、backend、实际部署的 Git head/tree。部署方从制品记录填入；适配器与总入口的 head/tree 对比。HTTP 本身不能证明远端二进制的来源，制品记录由总验收单独归档。正式对照实例用本轮 formal 检出和相应 tree 校验。
- 每个目标和每个向量独立预置在 `cases.<backend>.<caseId>`。设置 `site` 及 `actors`。每个角色提供数字 userId 和凭据的环境变量名（B12_ 前缀）。`a` 为被观察账号，`b` 为另一账号。正常业务写额外需要 `disposableWrites:true`。各向量用不同的可丢弃数据或单独复位的服务。任何部分提交后重试前恢复基线，驱动不自动重试写入。HTTPS 使用主机证书验证；隔离端口也支持 HTTP。配置方须确保 origin 专用于该轮隔离数据。
- 每个请求带 UUID `X-Request-ID`，以及 `X-B12-Run`（URI 编码）、`X-B12-Target`、`X-B12-Case`。需内部证据的向量由独立服务器观察器将实际采集结果原子写入 `$B12_BACKEND_AUDIT_DIR/<UUID>.json`，字段为 `request,run,case,head,tree,facts`。必须与同一请求、运行和目标一致。facts 是该次观察得到的数值或布尔量，具体字段由下表及代码中的 witness 调用给出。缺证时保留外部请求与断言，返回 BLOCKED。不要用手工录入的期望或共享场景 JSON 充当运行证据。
- 端到端证据写入 `<运行目录>/backend-evidence/<组.目标.场景>-<uuid>.json`，保留顺序、时刻、请求关联、状态码、业务码、计数、断言和差异。原始响应、帧、URL 查询、token、邮箱、消息内容与会话 ID 均不写入回执。PASS/FAIL/BLOCKED 退出码依次为 0/1/2。依赖未就绪、缺观察器或仅完成子步骤会保留 BLOCKED。已经测得的断言差异返回 FAIL。

## 分派给本适配器的项目

| 组与场景 | 预置及实际观察 |
|---|---|
| mode.enabled | 已启用候选、账号 a。核验本人、GET 完整封套、六整数及 UTC 毫秒、private/no-store、旧通知收件箱。仅提供后端 HTTP 模式证据。 |
| mode.default | 默认候选与同栈 `formalSite`，两个服务可验证同一测试账号。对比同路径实际状态、媒体类型和响应结构，复验本人和旧收件箱；向观察器核对 activeOperations=225、summaryRouteRegistered=false。 |
| http.overlap | a 的六数均为零；b 可发送 DM、发提及帖子并从 groupId 向 a 定向邀请，已存在 conversationId、通知开启。依次真实提交提及、私信、邀请；验证三种通知与返回的 invite_id，只标记这一条通知已读，再核对六数。 |
| http.notification-retention | a 的 deletedMentionId 为已删除、已读的提及。核对两个列表，调用恢复，验证读标志、未读通知数与提及数；观察器补证提及目标不可见、邀请 actor 已拉黑及有未投递提及关系。 |
| http.channel-scope | a 为受限群 moderator，manager 为单独有权账号，groupId 仅用于本向量。真实降为 member，再移除成员，分别观察 4→2→0；观察器补证初始群内禁言、角色、个人静音、本人未读发言和缺私密游标。 |
| http.dm-history | 独立账号 a/b，已有冻结会话与消息。实际观察基线、两次反向的单向拉黑（各自解除后再换方向）、静音，逐阶段核对 dm_unread=1。使公开资料不可见的第五步交权威数据适配器，单独运行此项为 BLOCKED。 |
| http.delivery-isolation | a、device 为同一用户不同测试会话，b 为其他用户；site、peerSite、otherSite 是三个不同服务地址，订阅必须已报告 connected。notificationId 为 a 的已投递未读通知。观察三路 welcome/远程订阅，普通写入改已读、核对提示 [1,1,0] 和两个 owner HTTP 快照；a 从自己的会话列表确认并撤销 device，改回未读，核对 [1,0,0]、连接关闭、撤销凭据 401、本人对账。每次提交后观察完整 2.5 秒，记录重复/遗漏。服务器 socket 代替真实 Web/Flutter；真实客户端控制及伪发/Redis 发布数由相应适配器验收，整向量在本驱动为 BLOCKED。 |
| http.snapshot-consistency | 独立的 a/b、conversationId、开启来信通知；从全零开始，并发 GET 与普通 DM 提交，保留读结果和提交后快照；完整判定要求同请求的事务重叠、一致性快照和单笔 DM+通知事务证据。 |
| http.readonly-and-errors / http.http-bad-input | 连续两次 GET，或四组查询参数及原始两字节 GET body，逐项验封套、头和对应状态。需要观察器核对业务表零写入、实际请求体字节数或初始无游标/默认频道；正常会话 touch 可另记 sessionTouches。 |
| http.http-unauthenticated | 无凭据、固定无效串、预先正常撤销的 `revoked` 会话。三个响应各自验 40101，观察器按请求核对零写入，最后一项另证实会话已撤销。 |
| http.http-forbidden / http.http-dependency | 服务器预先安排认证后停用屏障或三个专用 `faultSites`（sessionLookupUnavailable、authorizationUnavailable、counterUnavailable），驱动只发常规 GET。核验 40301 或三个 50301 脱敏封套，并匹配故障及零业务写证据。 |
| http.http-rate-limit / http.cache-unavailable | 服务器提供已经填满的隔离 Read 桶及固定剩余时间，或 Redis 失联、旧受限样本和新资格。只发单个 GET；分别校验 42901 与四个头、或 200 与审核数零，并从观察器核实实际准入或权威重算。 |

四项专用 HTTP 观察由同一个 backend-driver.mjs 入口分派给 backend-boundaries.mjs。broker、policy、interop 和客户端生命周期各由相应适配器观察。本入口的 PASS 仅覆盖对应 target 的 HTTP 子项；客户端屏幕、实际消费撤权信号和原始多端组合仍需各自回执。

## 四项专用 HTTP 观察的服务器交接

冻结向量为 #158 的 7a5669a1151c479eb78070fc9579555ee5ca98bb。每个 run、目标、用例单独配置同一权限域内的测试账号、数据和直接实例地址，独占这份夹具，避免并行写入冲突。主实例匹配批次 target；原向量的 Go1 仅在 target=go 时由该实例承担。authoritySite 指向另一实例的固定 Rust 服务，writerSite 指向固定 Nuxt 服务。两者及主站共享测试数据库域。每个身份先通过该站 /users/me 核身。

原批次照常独立调用每个格子。各用例需在 cases[target][id] 内指定 site、actors.a、domain 和 fixtureCommand。后者是私有可执行程序的绝对路径及字面参数数组，使用客户端交接的 fixtureAction stdin 约定。仅允许启用服务器事先配置的下列屏障。随原请求附加 fixtureAction、request（此次 HTTP UUID）、step、site、domain、owner；成功确认需输出 run、action、request 并以 0 退出。安装、白名单及执行权限由隔离服务器配置。回执到达前驱动不会假定时钟、权限或事务已变更。屏障必须在驱动中断时自行过期并释放。

沿用 B12_BACKEND_AUDIT_DIR 内的只读 request.json（文件名为 UUID.json）；被挂起响应的采样证据另用 UUID.held.json。生产者须以临时文件写完后原子发布，核对源请求 X-Request-ID、X-B12-Run、X-B12-Case、X-B12-Target 和 X-B12-Step，并独立记录服务实际 head、tree、实例别名 site、target、step、认证 owner 的数值 ID、domain、facts。held 记录另含 stage=held。控制器的成功回执只允许推进流程；事实来自服务观察器。facts 的精确字段及单位见 backend-boundaries.mjs 各 c.witness 调用；observer 读不到相应事实时该格 BLOCKED。证据不含凭据。

| 向量 | 驱动的实际观察 | 须预置的服务器能力 |
| --- | --- | --- |
| moderator-revoked | 保留原 GET 并核对冻结前采样 2；撤权后同实例新 GET 为 0；释放旧填充和旧 HTTP 后在主站与 Rust 复读为 0；独立群主在 ALLOW_ALL 下读 0。 | 配置 authoritySite、actors.groupOwner。arm-old-fill 允许真实采样后挂起响应及回填，commit-moderator-revocation 提交测试名单变更并向客户端发信，release-old-fill 释放两者。两份 UUID 证据应记录 releaseSinceSampleUs 及实际挂起、提交和释放。客户端是否显示旧数由客户端观察。 |
| invite-expiry | 同一实例四次 GET 分别读 2、2、1、0；比对数据库实际采样偏移与两个到期点的微秒值。 | arm-invite-0、arm-invite-1000000、arm-invite-1000001、arm-invite-3000001 对应数据库求值时刻；配置两个合格邀请和四类排除项。时刻来自数据库，保留微秒，期间仅自然到期。前台显示由客户端观察。 |
| snapshot-ttl | 执行初次填充和两次 GET；验证实际填充完成于 +3000ms，+4999ms 命中，+5000ms 重采样；比对响应 updated_at 和六数。 | arm-ttl-0、arm-ttl-4999、arm-ttl-5000 预置数据库时钟、延迟填充及可观测真实缓存；固定账号资格且无邀请。缓存开关、命中与完成时刻由服务证据给出。 |
| partial-commit | 核对两个未读 mention ID、暖填充与命中，通过正常 Nuxt PUT 批量设置状态；核对第一行提交、第二行未提交、无整批成功广播，5 秒内原实例复读、Rust 直读、独立单行回滚后复读均为 (1,1)，收件箱只余 B。 | 配置 disposableWrites=true、writerSite、authoritySite、mentionA、mentionB。arm-second-row-failure 和 arm-separate-rollback 仅对随后的指定普通 PUT 生效。需真实事务边界、广播计数、暖样本年龄和 Rust 缓存旁路观察。测试数据由服务器在每格开始前独立播种。 |

本次交接提供四项用例的调用方与断言；交接树内尚无上述时钟、事务、撤权屏障生产者及对应运行回执。服务器已有等效能力时可映射上述动作及 witness；缺哪个动作或证据，该格即记录具体 BLOCKED，其他组继续由原入口执行。

## 复用来源

- 批次目录的 run-b12.py 给出一项一进程的 stdin/stdout、退出码与检出目录协议。fixtures 与 expected bounds 均依据冻结的 specifications/scenarios/unread-summary.json。
- 握手遵循同源 Origin、header bearer、/_ws、欢迎帧和 realtime_status.connected。服务端契约位于 specifications/requirements/notification-websocket.md 与 local-presence.md。直接载入候选 Nuxt checkout 的锁定 ws 包。
- 现有 tests/helpers/realtime-route.mjs 安装内存鉴权与订阅替身，适用于路由单测。其他作者的 b12-ws-owner-r2.py 用于更新规范登记。本驱动在隔离服务上采集真实请求及帧的必要字段。
