-- R2 candidate. KEYS 1..3 are the existing call and two user keys. KEYS
-- 4..6 are deadlines, terminal facts/ACK markers, and pending, in {webrtc}.
-- WebRTC 持久化通话生命周期（B22 / history_v1）Redis 原子状态机脚本：
-- - KEYS[1..3]：活跃通话状态键（call:{id}）、当前操作者占线键（user:{actor}）、对端占线键（user:{peer}）。
-- - KEYS[4..6]：同属 `{webrtc}` hash tag 的超时索引 ZSET（deadlines）、终态事实/确认标记 HASH（terminal）、待落库队列 ZSET（pending）。
-- - 全程使用 Redis 服务端 `TIME` 生成毫秒时间戳，消除多实例时钟偏差；进入终态时原子落盘终态事实并安全释放占线锁。
-- 开启命令级复制，保证包含非确定性 `TIME` 调用的脚本在主从同步与 AOF 重放中行为一致。
redis.replicate_commands()
-- 解析输入参数：动作名、通话/会话/双方用户标识、客户端与 WebSocket 连接标识、通话模式，以及响铃与活跃期超时毫秒数。
local action, id, conversation, actor, peer = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
local client, connection, mode = ARGV[6], ARGV[7], ARGV[8]
local ring, active = tonumber(ARGV[9]), tonumber(ARGV[10])
-- 以 Redis 服务端当前时钟构造单调基准毫秒时间戳（秒*1000 + 微秒整除1000）。
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
-- 统一输出三元组：{状态码, 序列化后的通话记录或空串, 当前服务端毫秒时间戳}。
local function out(status, call)
  return {status, call and cjson.encode(call) or '', tostring(now)}
end
-- 校验目标键不存在或类型符合预期，防止脏键类型导致脚本运行期异常。
local function typed(key, expect)
  local k = redis.call('TYPE', key).ok
  return k == 'none' or k == expect
end
-- 入口防御：六个参与键的类型必须全部匹配，否则视为存储不可用直接中止。
if not typed(KEYS[1], 'string') or not typed(KEYS[2], 'string') or not typed(KEYS[3], 'string')
   or not typed(KEYS[4], 'zset') or not typed(KEYS[5], 'hash') or not typed(KEYS[6], 'zset') then
  return out('unavailable')
end
-- 同步持久化活跃通话 JSON 及其在 deadlines ZSET 中的超时分值，保持主记录与超时索引严格一致。
local function save(call)
  redis.call('SET', KEYS[1], cjson.encode(call))
  redis.call('ZADD', KEYS[4], call.deadline, id)
end
local raw = redis.call('GET', KEYS[1])
-- 发起呼叫（invite）：严禁复用历史 call_id，并检查主被叫双方均处于空闲状态后原子建单并加占线锁。
if action == 'invite' then
  -- 若活跃键、终态表、超时索引或待落库队列中任一处存在该 call_id，则拒绝复用。
  if raw or redis.call('HEXISTS', KEYS[5], id) == 1 or redis.call('ZSCORE', KEYS[4], id)
     or redis.call('ZSCORE', KEYS[6], id) then return out('invalid_state') end
  -- 只要主叫或被叫任一方当前存在占线键，即返回 busy。
  if redis.call('EXISTS', KEYS[2], KEYS[3]) > 0 then return out('busy') end
  -- 构造带 history_v1 标记的响铃态记录，并绑定主叫客户端与连接标识。
  local call = {call_id=id, conversation_id=conversation, caller_id=actor, callee_id=peer,
    mode=mode, caller_client_id=client, caller_connection=connection,
    history_v1=true, stage='ringing', deadline=now+ring, invited_at=now}
  save(call)
  redis.call('SET', KEYS[2], id)
  redis.call('SET', KEYS[3], id)
  return out('ok', call)
end
-- 除 invite 外的所有动作都要求活跃通话记录存在。
if not raw then return out('not_found') end
local call = cjson.decode(raw)
-- 校验操作者与对端是否构成该通话合法的主叫/被叫配对，且 call_id 与会话 ID 完全匹配。
local caller = actor == call.caller_id and peer == call.callee_id
local callee = actor == call.callee_id and peer == call.caller_id
if call.call_id ~= id or call.conversation_id ~= conversation or not (caller or callee) then
  return out('forbidden')
end
-- 校验持久化版本标记、时间戳类型、deadlines 分值一致性，并确认该 call_id 尚未落入终态或待落库队列。
if call.history_v1 ~= true or type(call.invited_at) ~= 'number' or type(call.deadline) ~= 'number'
   or tonumber(redis.call('ZSCORE', KEYS[4], id)) ~= call.deadline
   or redis.call('HEXISTS', KEYS[5], id) == 1 or redis.call('ZSCORE', KEYS[6], id) then
  return out('unavailable')
end
-- 校验阶段枚举合法性：非响铃阶段必须已经记录数值型 answered_at。
local ringing = call.stage == 'ringing'
if (not ringing and call.stage ~= 'await_offer' and call.stage ~= 'await_answer' and call.stage ~= 'connected')
   or (not ringing and type(call.answered_at) ~= 'number') then return out('unavailable') end
-- 校验时间线单调不变量（invited_at <= answered_at <= now 且 deadline 不早于起点），防御时钟异常或数据损坏。
if now < call.invited_at or call.deadline < call.invited_at
   or (not ringing and (call.answered_at < call.invited_at
   or now < call.answered_at or call.deadline < call.answered_at)) then
  return out('unavailable')
end
-- 终态提交原语：原子写入 9 字段白名单终态事实、入队 pending、移除 deadlines，并按值校验释放双方占线键与活跃键。
local function finish(status, outcome, ended)
  local fact = {call_id=id, conversation_id=call.conversation_id, caller_id=call.caller_id,
    callee_id=call.callee_id, mode=call.mode, outcome=outcome,
    invited_at=call.invited_at, answered_at=call.answered_at or cjson.null, ended_at=ended}
  redis.call('HSET', KEYS[5], id, cjson.encode(fact))
  redis.call('ZADD', KEYS[6], ended, id)
  redis.call('ZREM', KEYS[4], id)
  -- 仅当用户占线键仍指向当前通话时才删除，避免误释放该用户后续建立的新通话锁。
  for i = 2, 3 do
    if redis.call('GET', KEYS[i]) == id then redis.call('DEL', KEYS[i]) end
  end
  redis.call('DEL', KEYS[1])
  return out(status, call)
end
-- Recovery only needs the previously persisted call and its matching deadline.
-- finish releases each user key only if it still points to this call.
-- 后台定时回收分支（recover）：到达 deadline 后无需校验连接绑定，以 deadline 作为准确结束时间提交终态（响铃超时记 missed，其余记 disconnected）。
if action == 'recover' then
  if now < call.deadline then return out('invalid_state') end
  return finish('timeout', ringing and 'missed' or 'disconnected', call.deadline)
end
-- 常规实时信令要求双方用户占线键仍然一致指向当前通话。
if redis.call('GET', KEYS[2]) ~= id or redis.call('GET', KEYS[3]) ~= id then
  return out('unavailable')
end
-- 判定当前请求是否来自已绑定到本通话的精确 client_id 与 WebSocket 连接。
local caller_bound = caller and client == call.caller_client_id and connection == call.caller_connection
local callee_bound = callee and client == call.callee_client_id and connection == call.callee_connection
-- 按当前阶段校验动作权限：响铃期仅被叫可接听/拒接、已绑定主叫可取消/断连/到期；非响铃期仅已绑定连接可操作且严格约束 Offer/Answer 顺序。
if ringing then
  local callee_response = callee and (action == 'accept' or action == 'reject')
  local caller_control = caller_bound and (action == 'cancel' or action == 'disconnect' or action == 'expire')
  if not (callee_response or caller_control) then return out('invalid_state') end
else
  if not (caller_bound or callee_bound) then return out('forbidden') end
  local controls = action == 'hangup' or action == 'disconnect' or action == 'ice'
  local offer = action == 'offer' and caller_bound and call.stage == 'await_offer'
  local answer = action == 'answer' and callee_bound and call.stage == 'await_answer'
  if not (controls or offer or answer) then return out('invalid_state') end
end
-- An ineligible socket action cannot create the first terminal fact at deadline.
-- 惰性超时结算：只有通过前述资格校验的合法动作，才允许在到达 deadline 时首次触发超时终态落盘。
if now >= call.deadline then
  return finish('timeout', ringing and 'missed' or 'disconnected', call.deadline)
end
-- 未到达 deadline 时提前触发的 expire 请求视为非法状态。
if action == 'expire' then return out('invalid_state') end
-- 执行具体状态机迁移或终态结算。
if action == 'accept' then
  -- 被叫接听：绑定被叫客户端与连接，进入等待 SDP Offer 阶段，刷新活跃期超时并记录接听时刻。
  call.callee_client_id, call.callee_connection = client, connection
  call.stage, call.deadline, call.answered_at = 'await_offer', now+active, now
elseif action == 'reject' then
  -- 被叫拒接：直接以 declined 结束通话。
  return finish('ok', 'declined', now)
elseif ringing then
  -- 响铃阶段其余合法动作（主叫 cancel/disconnect）：以 canceled 结束通话。
  return finish('ok', 'canceled', now)
elseif action == 'hangup' or action == 'disconnect' then
  -- 活跃期挂断或断连：仅主动挂断且已完成握手（connected）记为 completed，其余记为 disconnected。
  local result = action == 'hangup' and call.stage == 'connected' and 'completed' or 'disconnected'
  return finish('ok', result, now)
elseif action == 'ice' then
  -- ICE 候选转发无需变更通话阶段或刷新 deadline，原样返回当前记录供上层路由。
  return out('ok', call)
elseif action == 'offer' then
  -- 主叫发送 SDP Offer：推进至等待被叫 Answer 阶段。
  call.stage = 'await_answer'
else
  -- 唯一剩余合法分支为被叫发送 SDP Answer：双方协商完成，进入 connected 阶段。
  call.stage = 'connected'
end
save(call)
return out('ok', call)
