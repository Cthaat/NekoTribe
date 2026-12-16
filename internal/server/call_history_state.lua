-- call_history_state.lua 实现 B2.2 WebRTC 通话的原子 Redis 状态机与终态事实生成器：
-- 通过 Redis 单槽位多键原子执行 invite/accept/reject/cancel/offer/answer/ice/hangup/disconnect/expire/recover，
-- 统一以 Redis TIME 毫秒时钟为权威基准，并在通话结束时一次性写入 terminal Hash 与 pending ZSET 供异步落库。
-- R2 candidate. KEYS 1..3 are the existing call and two user keys. KEYS
-- 4..6 are deadlines, terminal facts/ACK markers, and pending, in {webrtc}.
-- 因脚本依赖非确定性命令 TIME，启用按命令复制模式保证主从/AOF 状态一致。
redis.replicate_commands()
local action, id, conversation, actor, peer = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
local client, connection, mode = ARGV[6], ARGV[7], ARGV[8]
local ring, active = tonumber(ARGV[9]), tonumber(ARGV[10])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
-- 统一输出 {status, call_json_or_empty, redis_now_ms} 三元组。
local function out(status, call)
  return {status, call and cjson.encode(call) or '', tostring(now)}
end
-- 校验目标键不存在或类型与预期完全一致，防止脏数据类型污染状态机。
local function typed(key, expect)
  local k = redis.call('TYPE', key).ok
  return k == 'none' or k == expect
end
if not typed(KEYS[1], 'string') or not typed(KEYS[2], 'string') or not typed(KEYS[3], 'string')
   or not typed(KEYS[4], 'zset') or not typed(KEYS[5], 'hash') or not typed(KEYS[6], 'zset') then
  return out('unavailable')
end
-- 持久化活跃通话 JSON 并同步刷新 deadlines ZSET 中的超时时间戳。
local function save(call)
  redis.call('SET', KEYS[1], cjson.encode(call))
  redis.call('ZADD', KEYS[4], call.deadline, id)
end
local raw = redis.call('GET', KEYS[1])
-- 发起呼叫：禁止复用曾存在/待落库/已终结的 call_id，且要求主被叫双方当前均空闲。
if action == 'invite' then
  if raw or redis.call('HEXISTS', KEYS[5], id) == 1 or redis.call('ZSCORE', KEYS[4], id)
     or redis.call('ZSCORE', KEYS[6], id) then return out('invalid_state') end
  if redis.call('EXISTS', KEYS[2], KEYS[3]) > 0 then return out('busy') end
  local call = {call_id=id, conversation_id=conversation, caller_id=actor, callee_id=peer,
    mode=mode, caller_client_id=client, caller_connection=connection,
    history_v1=true, stage='ringing', deadline=now+ring, invited_at=now}
  save(call)
  redis.call('SET', KEYS[2], id)
  redis.call('SET', KEYS[3], id)
  return out('ok', call)
end
-- 非 invite 动作要求活跃通话存在，且调用者/对端/会话 ID 与记录严格匹配。
if not raw then return out('not_found') end
local call = cjson.decode(raw)
local caller = actor == call.caller_id and peer == call.callee_id
local callee = actor == call.callee_id and peer == call.caller_id
if call.call_id ~= id or call.conversation_id ~= conversation or not (caller or callee) then
  return out('forbidden')
end
-- 完整性自检：确认协议版本、deadlines 分值一致且尚未生成终态凭证，拒绝损坏或已收敛状态。
if call.history_v1 ~= true or type(call.invited_at) ~= 'number' or type(call.deadline) ~= 'number'
   or tonumber(redis.call('ZSCORE', KEYS[4], id)) ~= call.deadline
   or redis.call('HEXISTS', KEYS[5], id) == 1 or redis.call('ZSCORE', KEYS[6], id) then
  return out('unavailable')
end
local ringing = call.stage == 'ringing'
if (not ringing and call.stage ~= 'await_offer' and call.stage ~= 'await_answer' and call.stage ~= 'connected')
   or (not ringing and type(call.answered_at) ~= 'number') then return out('unavailable') end
-- 时钟单调性防回拨校验：确保 invited_at <= answered_at <= now 且 deadline 不早于起始时间。
if now < call.invited_at or call.deadline < call.invited_at
   or (not ringing and (call.answered_at < call.invited_at
   or now < call.answered_at or call.deadline < call.answered_at)) then
  return out('unavailable')
end
-- 终结通话：原子写入 terminal 事实与 pending 落库队列，移除 deadline，并仅释放仍指向本 call_id 的用户占用锁。
local function finish(status, outcome, ended)
  local fact = {call_id=id, conversation_id=call.conversation_id, caller_id=call.caller_id,
    callee_id=call.callee_id, mode=call.mode, outcome=outcome,
    invited_at=call.invited_at, answered_at=call.answered_at or cjson.null, ended_at=ended}
  redis.call('HSET', KEYS[5], id, cjson.encode(fact))
  redis.call('ZADD', KEYS[6], ended, id)
  redis.call('ZREM', KEYS[4], id)
  for i = 2, 3 do
    if redis.call('GET', KEYS[i]) == id then redis.call('DEL', KEYS[i]) end
  end
  redis.call('DEL', KEYS[1])
  return out(status, call)
end
-- 后台超时回收分支：仅允许在 now >= deadline 后收敛，振铃态记为 missed，已接通态记为 disconnected，结束时间取 deadline。
-- Recovery only needs the previously persisted call and its matching deadline.
-- finish releases each user key only if it still points to this call.
if action == 'recover' then
  if now < call.deadline then return out('invalid_state') end
  return finish('timeout', ringing and 'missed' or 'disconnected', call.deadline)
end
-- 在线信令动作要求主被叫双方的用户占用锁仍指向本通话。
if redis.call('GET', KEYS[2]) ~= id or redis.call('GET', KEYS[3]) ~= id then
  return out('unavailable')
end
-- 校验操作方绑定客户端与连接标识，按当前阶段（振铃中 / 已应答）裁决动作合法性。
local caller_bound = caller and client == call.caller_client_id and connection == call.caller_connection
local callee_bound = callee and client == call.callee_client_id and connection == call.callee_connection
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
-- 若合法信令抵达时已触达 deadline，直接按超时终结，防止越权动作伪造终态事实。
-- An ineligible socket action cannot create the first terminal fact at deadline.
if now >= call.deadline then
  return finish('timeout', ringing and 'missed' or 'disconnected', call.deadline)
end
if action == 'expire' then return out('invalid_state') end
-- 按合法动作推进阶段状态或触发即时终结（reject->declined, ringing cancel/disconnect->canceled, connected hangup->completed）。
if action == 'accept' then
  call.callee_client_id, call.callee_connection = client, connection
  call.stage, call.deadline, call.answered_at = 'await_offer', now+active, now
elseif action == 'reject' then
  return finish('ok', 'declined', now)
elseif ringing then
  return finish('ok', 'canceled', now)
elseif action == 'hangup' or action == 'disconnect' then
  local result = action == 'hangup' and call.stage == 'connected' and 'completed' or 'disconnected'
  return finish('ok', result, now)
elseif action == 'ice' then
  return out('ok', call)
elseif action == 'offer' then
  call.stage = 'await_answer'
else
  call.stage = 'connected'
end
save(call)
return out('ok', call)
