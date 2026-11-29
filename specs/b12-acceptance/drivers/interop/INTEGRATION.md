# B1.2 interop 八项

交契约作者集成于唯一的 `run-b12.py`。本目录没有独立批量入口。当前八项均为 **未执行 / BLOCKED**，等待同轮隔离设备、服务、预置屏障及独立观察器。本材料不提供现场回执。

## 接入

将本树原样放到 `drivers/interop/`。仅当原批量项为 `group=interop`、`target=five-targets` 且 ID 属于下表时，把原 JSON stdin 交给 `[sys.executable, str(HERE / "drivers/interop/interop.py")]` 一次。原批量入口继续负责 draft 闸门、五路候选和正式构建。其他组原路派发，在独立种子上运行。interop 不读取或合并任何其他组的 PASS。

相邻 `drivers/backend` 复用提交 `224d026867adedc71776a1fcbb4b204d3538046c`（父 `997a2d40601b4ce0a30354e9d29cad75fcf0c052`）的 Observer、runCase、专用事务屏障及 WS 模块。相邻 `drivers/client` 复用 `a060f5bae2859b3a4f730c7c3ea2af2811471a14` 的 Observation、Surface 与 HTTP/WS 采集和中继。`modules.json` 固定八个依赖文件的字节摘要。保持 LF。规范取自 #158 `7a5669a1151c479eb78070fc9579555ee5ca98bb`，输入整条 case 必须与固定检出相符。

每项独占 `<run>/interop-evidence/<case>.claimed`，先占用后动作。崩溃、中途失败、写入结果不明均保留占用标记和已有观察。不可清除标记重放业务写入。程序输出一行原批量收据，含 id、run、status、observed、evidence，退出码依次为 PASS 0、FAIL 1、BLOCKED 2。请在批量入口复读 evidence，核对上述字段、heads、trees 和 trial。完整步骤、客户端 flow 和后端请求 ID 在私有文件；对外汇总用脱敏副本。

## 每项的覆盖与动作归属

|冻结 ID|唯一业务操作与原模块|同一轮要观察什么|会阻塞的现场条件|
|---|---|---|---|
|partial-commit|Go1 的固定 runCase 调用 Nuxt 批量 PUT 一次，随后按向量另做一笔回滚；同一模块查 Go1 命中、Rust 权威结果和持久未读行|两个设备的 GET 与真实六徽标中通知、提及均为 1；关联同一批次 UUID、部分提交与回滚|少第二行失败、原样本未满五秒、独立回滚或缓存见证|
|snapshot-consistency|Nuxt runCase 在并发冷读期间发送一次普通 DM，由原业务事务产生通知|同一事务重叠见证，Go/Rust 与两端 UI 收敛到 [1,1,0,0,0,0]，两台设备采集窗口内每个 200 均是允许快照|无 Oracle 读写交错或设备请求无法归到这笔写入|
|moderator-revoked|Go1 专用 runCase 单独持有名单变更与旧填充释放；另两台真实设备均为 A@Go1|看到原审核数 2、已知撤权后待答时六项清空、新答为 0；旧填充释放、Rust 权威、普通群主、客户端连续窗口|缺选择性挂起旧样本、撤权通知、限时释放或渲染观察|
|delivery-isolation|Go 的原 delivery 模块独占已读变更、本人撤销 Flutter 会话以及规范要求的第二次状态变更|Web@Go、Flutter@Rust 和他人 Web@Nuxt 各自 WS 计数，前后两个窗口、本人 UI、撤销的连接关闭；最终绑定 broker 观察|需要真实 Flutter 会话和固定模块中 device 是同一会话。既有旁观的负向控制或 Redis 观察缺失，整项 BLOCKED，保留正向证据|
|cache-unavailable|预置旧受限样本与 Redis 故障，三端只读复用 runCase|按每个 GET UUID 证实权威重算，三个审核数为 0，两台设备六数匹配其各自 GET|旧样本、Redis 故障或 Oracle 权威读取不可观测|
|reconnect|两台设备独占 WS 中继，同时断开；现场准备器仅一次正常业务动作更新权威数据|旧订阅确已关闭，新连接 ID、同轮各一次 GET、零提示、两个 UI 的新六数，恢复先于旧样本 TTL|少设备、连接中继、同步时钟或无法完成规范所需离线变更|
|late-backend-response|应用内执行三条真实账号/端点切换；每条独立准备种子和预设响应顺序，两设备共享对应准备动作|逐跳挂起时旧六数消失；同毫秒目标成功。逐设备、逐旧代验证晚成功、503、旧 WS 提示；另查替换连接及同连接重叠 GET|仅有代理全局 hold 或页面重载不足。缺逐回调观察、同进程端点切换或隔离时序则 BLOCKED|
|revoked-retry|现场准备器仅一次提交审核撤权；按既定顺序释放当前 503 和旧成功，真实 UI 点击重试|两台 A@Go1 撤权即隐藏、当前 503 的 GET/flow、陈旧控件、旧成功未回填、重试六数及审核数归零|少选择性屏障、审核资格信号、陈旧观察或失败注入见证|

## 隔离现场输入

沿用固定模块的 `B12_UI_CONFIG`、`B12_BACKEND_AUDIT_DIR`，后端 Observer 的配置另由 `B12_INTEROP_BACKEND_CONFIG` 提供，格式同 backend/INTEGRATION.md。每个 cases.<backend>.<id> 额外绑定 interopRun 和 exclusiveTrial。partial-commit 的主实例为 Go1，writerSite 为 Nuxt，authoritySite 为 Rust；delivery-isolation 的 site/peerSite/otherSite 须依次对应 Go/Rust/Nuxt。同一次观察的 UI A 与 HTTP a 必须为同一用户，device 对应同一个 Flutter 会话，他人 B 使用独立会话。各身份、制品、站点和设备链路由隔离租约方核对。不要交付真实凭据。

`B12_INTEROP_CONFIG` 为私有 JSON，含 `isolated: true`、`run`、`cases.<id>.trial`（每项一个 UUID）及 `cases.<id>.controlDir`（专属绝对路径）。设备在项开始前已通过正常认证；适配器检查身份、收件箱/摘要面板和当前 connected 的 WS flow，并独占设备锁。适配器默认 Web@Go 与 Flutter@Rust；撤权两项及换端起点均为 A@Go1；delivery 额外租用 Web@Nuxt 的 B。设备必须提供原 UI 动作 identityA/B、ensurePanel、panelReady；撤权重试另配 staleVisible（只检查可见错误提示）和 retry（实际控件）。换端轮在第二、三条路径前以 restore-A@Go1 操作回到同实例起点，再观察新种子的实际 GET。代理和中继按原客户端文档运行，由服务器提供其构建和载入版本证明。

### 预设时序协议

该协议是对现场准备器和独立观察器的接面。适配器不会安装它们，也不会把预期值当作实测。固定向量到达时，现有准备器需预先知道本轮各阶段。普通业务写只由上表的执行者发起；另一观察者可暂停或放行该操作，不能重做。确保相同账号、实例、试验种子且无其他写入。现场能力不足时准备器回应 unavailable，或等待期限到后返回 BLOCKED。

1. interop 在 controlDir 原子发布 `<nonce>.request.json`，包含 run、case、trial、seq、phase、nonce、heads、trees、refs。refs 携带已取得的业务请求 UUID、各设备的 WS/HTTP flow ID 和角色。每次仅一个唯一阶段请求；准备器按 trial 和 seq 拒绝重复执行，未知阶段不产生动作。prepare 只检查种子与专用观察器；bind-devices 从已登记会话和代理映射核对实际所有者，不登录、不写业务。
2. 准备器原样携带这些绑定字段，写 `<nonce>.observed.json`，含 available 与 witnessSHA256。成功前，独立采集方须把实际观测原子写到 `witness/<nonce>.json`，含同样绑定、refs、facts。由不同权限的进程持有写权；控制文件与观察文件的 SHA-256、nonce、顺序和候选均须吻合。承认动作成功但缺少实际观测时不能 PASS。commit-while-offline 与 commit-revocation 的独立见证另含实际 businessRequest UUID；后端 runCase 的正常写由其原模块生成并记录 UUID。没有“再次执行”动作或自动写重试。
3. 全部阶段名、测量字段和判定在 interop_cases.py。seal 关联本次完整 refs、已提交事务、请求/会话映射和设备轨迹，核对 mutationReplays=0、otherWriters=0。保存原始脱敏见证、服务端审计与设备 wire；协议字段需从实际采集导出。布尔回执或手填期望不能代替独立观测。
4. 换端阶段以真实设备回调观察为准。facts.callbacks 必须按 device、obsoleteIndex（最早旧代为 0）、kind（old200、old503、oldHint）提供不同于 currentFlow 的旧 flow、beforeCounts、afterCounts、stale、errorVisible、extraGETs。每条旧代和每种适用晚回各自隔离。替换连接覆盖三类；同连接重叠 GET 只覆盖两类 HTTP。设备能力不能区分关闭 WS 后的回调、旧 GET 已被客户端取消而无法观察时，不用其它轮的日志替代。
5. delivery 的 broker 负向项只接受同一 trial、同一个 A 会话、关联既有独立观察的发布数和投递数。interop 适配器不制造负向帧，不另发业务写以取得该子项的证据。缺证时保留整项 BLOCKED。控制器/观察器原始日志须留在私有隔离环境，回传只用授权字段。

本次交付限代码、覆盖表与静态一致性核对。所有业务结果等待契约作者纳入唯一入口后，由主人另行安排。
