# B2.2 通话 Redis 交接

Nuxt、Go、Rust 共用这一组键与编码。来源是 Go #210 `8d4d0676fb30fa48450ab3c0e0cbcc1be43e2f07` 的实际 [Lua](https://github.com/Cthaat/NekoTribe/blob/8d4d0676fb30fa48450ab3c0e0cbcc1be43e2f07/internal/server/call_history_state.lua) 和 [adapter](https://github.com/Cthaat/NekoTribe/blob/8d4d0676fb30fa48450ab3c0e0cbcc1be43e2f07/internal/server/call_history_redis.go)，Git blob 分别为 `a78d67530750e5e7d74b9972bc2331209008b464`、`0a2899d43c89fd910f8c5f4bcdcb66883b2e0637`。取 Lua 原始字节，三端装配后的 blob 必须一致。读取、扫描、认领确认遵循 adapter 所固定的格式。

## 键、状态和事件

前缀 `nt:{webrtc}:`，六键按以下顺序传给转换 Lua。

| KEYS | 后缀 | Redis 类型和数据 |
| --- | --- | --- |
| 1 | `call:<call_id>` | STRING，活动状态 JSON，`history_v1:true`，毫秒 deadline 和 invited_at，合法 ACCEPT 后增加 answered_at |
| 2、3 | `user:<actor_id>`、`user:<peer_id>` | STRING，当前占线的 call_id |
| 4 | `history:v1:deadlines` | ZSET，成员 call_id，分数为 Redis UTC 截止毫秒 |
| 5 | `history:v1:terminal` | HASH，字段 call_id，值为待确认终态的原始 JSON 字节或已确认标志 `done` |
| 6 | `history:v1:pending` | ZSET，成员 call_id，分数为终态 ended_at |

活动记录只供状态机内部使用，可包含连接归属。待确认终态必须是 UTF-8 JSON 对象，正好九个字段。call_id 为小写规范 UUID；conversation_id、caller_id、callee_id 为不带符号或前导零的正十进制字符串，按数据库身份无损解析，禁止先经 JavaScript Number。mode 为 voice 或 video。outcome 为 completed、declined、canceled、missed、disconnected。invited_at、ended_at 为 UTC 整数毫秒，answered_at 为同类型值或显式 null。字段顺序无语义，禁止额外字段；比较 Redis 确认证据时必须使用读取的原字节。禁止把活动记录、连接名、设备、SDP、ICE、TURN 等写入终态。

已确认标志只保存 call_id 和常量 `done`，不留身份或载荷。v1 无安全删除标记的协议。部署应估算标记容量，保护待确认事件与截止索引，不用 TTL、驱逐或长度裁剪代替消费确认。

## 返回与消费

- 状态转换 ARGV 依序为 action、call_id、conversation_id、actor_id、peer_id、client_id、connection_id、mode、ring_ms、active_ms。ID 文本按上面的规则。Lua 从 Redis TIME 取毫秒。返回三元组 `[status, stateJsonOrEmpty, nowMsDecimal]`。ok/timeout 带活动状态快照，invalid_state、not_found、busy、forbidden、unavailable 的第二项为空。客户端只沿既有 WebSocket 线协议。原子结果未知时用只读证明 `[activeJsonOrEmpty, terminalRawOrDoneOrEmpty, nowMsDecimal]` 复核同一 call_id，活动或终态证据缺失则保留未知。
- 截止与待确认集使用 Redis TIME 同槽扫描。以游标字符串调用 ZSCAN，返回 `[nextCursorDecimal, dueCallIDs]`，分数小于等于读取时钟才可处理。从 `0` 开始到 `0` 结束，COUNT 32 是提示值，允许重复和空白页。独立 recover 必须重读权威活动记录和参与者，重新核对截止、阶段及索引后才推进，不信任扫描读出的 ID 作为结果。
- claim 原子读取 `[terminalRaw, endedScoreDecimal]`，均为空表示没有待办。已有 done 且无待办项同样为空。双方都有才可处理，并核对 call_id 与 ended_at 分数。半边状态、错身份或错分数按完整性失败保留。认领为非排他快照，多个栈可能并发交同一事实给 Oracle。消费方沿共用 Oracle 会话锁、主键与原事实一致性校验。
- Oracle 确证写入、同事实已提交或已有权威永久撤销/到期证据后，才用 `call_id + terminalRaw` 原子 CAS ACK。同值且仍待确认时写 done、移出 pending，返回整数 1。已确认且不在 pending 返回 2，原字节不符或待确认条件不成立返回 0；禁止把 0 或未知 Redis 返回当作已确认。Redis ACK 丢答后可安全重发同一证据。确认前不得删除待确认字节。

## 两处共享实现的验收前置

独立 recover 在状态与截止索引确证时仍须为过期旧通话落终态，即使其中一方占线已归属新通话。仅释放仍等于旧 call_id 的占线键。普通状态推进要求完整占线归属。来自不具备该动作资格或连接归属的套接字，即使请求恰逢截止也不能产首终态。合法动作遇截止时按超时优先，或由服务器可信 recover 结束。这两处在固定 Lua 中已有对应分支，现场须分别验收。

用三端同一隔离 Redis，交叉验收写入、扫描、认领、Oracle 提交与 ACK。证明旧写端停流、耐久/故障恢复、同槽和不可重用 ID。验收还须区分实际会话硬删、既有获批管理事务和内部擦除原语。三个正式基线尚未找到可操作的通话单条管理入口；管理接线证据缺失时该项按阻塞，仍可验收独立 Redis/Oracle 路径。
