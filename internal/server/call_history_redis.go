// call_history_redis.go 实现基于 Redis Lua 原子状态机的持久化 WebRTC 通话存储 durableWebRTCStore：
// 统一管理同哈希槽下的活跃通话、用户占用锁、超时死线、终态事实与待落库队列键，
// 负责执行状态跃迁与模糊响应恢复、分批扫描到期任务以及终态事实的拉取（claim）与条件确认（ack）。
package server

import (
	"context"
	_ "embed"
	"log"
	"strconv"
	"time"
)

// callHistoryStateScript 内嵌通话状态机与终态生成 Lua 脚本（与下方 go:embed 指令紧邻绑定）。
//go:embed call_history_state.lua
var callHistoryStateScript string

// durableWebRTCStore 封装基于隔离 Redis 实例的权威通话状态与历史队列操作。
// Isolated proposal. Mixed writers must use one agreed protocol before rollout.
type durableWebRTCStore struct{ client webRTCRedisClient }

// historyRedisKeys 返回共享同一哈希标签前缀的三个历史控制键：超时死线 ZSET、终态事实/ACK Hash 与待落库 ZSET。
func historyRedisKeys() (deadlines, terminal, pending string) {
	prefix := webRTCCallContract.RedisKeyPrefix + "history:v1:"
	return prefix + "deadlines", prefix + "terminal", prefix + "pending"
}

// durableKeys 按 Lua 脚本约定的 KEYS[1..6] 顺序组装单次状态跃迁涉及的全部同槽位 Redis 键。
func durableKeys(step webRTCTransition) []string {
	prefix := webRTCCallContract.RedisKeyPrefix
	deadlines, terminal, pending := historyRedisKeys()
	return []string{prefix + "call:" + step.id, prefix + "user:" + strconv.FormatInt(step.actor, 10),
		prefix + "user:" + strconv.FormatInt(step.peer, 10), deadlines, terminal, pending}
}

// redisCallNow 复用片段：使用 Redis 服务端 TIME 计算单调口径的毫秒级 Unix 时间戳字符串。
const redisCallNow = `
local t=redis.call('TIME')
local now=tostring(tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000))
`

// readCallProofSQL 原子读取活跃通话 JSON、已落终态凭证与当前 Redis 毫秒时间。
const readCallProofSQL = redisCallNow + `
return {redis.call('GET',KEYS[1]) or '',redis.call('HGET',KEYS[2],ARGV[1]) or '',now}`

// readProof 一次性获取指定 call_id 的活跃状态、终态凭证与 Redis 权威时钟，用于查询与模糊响应恢复。
func (s durableWebRTCStore) readProof(ctx context.Context, id string) (state, proof string, now int64, err error) {
	_, terminal, _ := historyRedisKeys()
	q, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	raw, err := s.client.Eval(q, readCallProofSQL, []string{webRTCCallContract.RedisKeyPrefix + "call:" + id, terminal}, id).Result()
	response, ok := raw.([]any)
	if err != nil || !ok || len(response) != 3 {
		return "", "", 0, errWebRTCState
	}
	state, stateOK := response[0].(string)
	proof, proofOK := response[1].(string)
	clock, clockOK := response[2].(string)
	now, err = strconv.ParseInt(clock, 10, 64)
	if !stateOK || !proofOK || !clockOK || err != nil || now <= 0 {
		return "", "", 0, errWebRTCState
	}
	return state, proof, now, nil
}

// apply 执行 call_history_state.lua 推进单次通话状态跃迁，并校验返回的状态码、通话实体与时钟一致性：
// 若 Redis Eval 因超时或连接中断返回模糊错误，会使用未取消上下文回读权威凭证——
// 仅当本次是 invite 且恰好观测到同身份、同连接、未超时的 ringing 态且无终态记录时才归因为成功，
// 其他跃迁一律交由权威状态/队列收敛，避免错误上报成功。
func (s durableWebRTCStore) apply(ctx context.Context, step webRTCTransition) (string, webRTCCall, error) {
	q, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	raw, err := s.client.Eval(q, callHistoryStateScript, durableKeys(step), step.action, step.id,
		strconv.FormatInt(step.conversation, 10), strconv.FormatInt(step.actor, 10), strconv.FormatInt(step.peer, 10),
		step.client, step.connection, step.mode, webRTCCallContract.RingMS, webRTCCallContract.ActiveMS).Result()
	values, ok := raw.([]any)
	if err != nil || !ok || len(values) != 3 {
		// Only an exact live invite can attribute success after an ambiguous
		// response. Other transitions are left to their authoritative facts.
		state, proof, now, readErr := s.readProof(context.WithoutCancel(ctx), step.id)
		call, valid := decodeWebRTCCallState(state)
		if readErr == nil && step.action == "invite" && valid && call.durableClockState &&
			call.webRTCIdentity == step.inviteIdentity() && call.callerConnection == step.connection &&
			call.stage == "ringing" && call.deadline > now && proof == "" {
			call.observedClock = now
			return "ok", call, nil
		}
		if fact, valid := decodeCallTerminal(proof); readErr == nil && valid && fact.ID == step.id {
			log.Print("call transition response unavailable; durable terminal recovered")
		} else {
			log.Print("call transition response unavailable; authoritative result unresolved")
		}
		return "", webRTCCall{}, errWebRTCState
	}
	status, statusOK := values[0].(string)
	entry, entryOK := values[1].(string)
	clock, clockOK := values[2].(string)
	now, err := strconv.ParseInt(clock, 10, 64)
	if !statusOK || !entryOK || !clockOK || err != nil || now <= 0 {
		return "", webRTCCall{}, errWebRTCState
	}
	switch status {
	case "ok", "timeout":
		call, valid := decodeWebRTCCallState(entry)
		if valid && call.durableClockState && call.id == step.id && call.conversation == step.conversation && call.peerOf(step.actor) == step.peer {
			call.observedClock = now
			return status, call, nil
		}
	case "invalid_state", "not_found", "busy", "forbidden":
		if entry == "" {
			return status, webRTCCall{}, nil
		}
	}
	return "", webRTCCall{}, errWebRTCState
}

// find 读取并验证指定活跃通话的当前持久化状态，同时填充本次观测到的 Redis 权威时钟。
func (s durableWebRTCStore) find(ctx context.Context, id string) (webRTCCall, bool, error) {
	state, _, now, err := s.readProof(ctx, id)
	if err != nil || state == "" {
		return webRTCCall{}, false, err
	}
	call, valid := decodeWebRTCCallState(state)
	if !valid || !call.durableClockState || call.id != id {
		return webRTCCall{}, false, errWebRTCState
	}
	call.observedClock = now
	return call, true, nil
}

// scanCallWorkLua 对目标 ZSET 执行一页 ZSCAN（COUNT 32），并筛选出 score <= Redis 当前毫秒时间的到期成员。
const scanCallWorkLua = redisCallNow + `
local page=redis.call('ZSCAN',KEYS[1],ARGV[1],'COUNT',32)
local due={}
for i=1,#page[2],2 do
 if tonumber(page[2][i+1])<=tonumber(now) then table.insert(due,page[2][i]) end
end
return {page[1],due}`

// scanWork 推进 ZSCAN 游标并返回当前页中已到期的 call_id 列表；失败时原样回传旧游标。
func (s durableWebRTCStore) scanWork(ctx context.Context, key, cursor string) (string, []any, error) {
	q, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	raw, err := s.client.Eval(q, scanCallWorkLua, []string{key}, cursor).Result()
	out, ok := raw.([]any)
	if err != nil || !ok || len(out) != 2 {
		return cursor, nil, errWebRTCState
	}
	next, a := out[0].(string)
	ids, b := out[1].([]any)
	if !a || !b {
		return cursor, nil, errWebRTCState
	}
	return next, ids, nil
}

// claimCallFactLua 原子读取 pending ZSET 分值与 terminal Hash 载荷；若均不存在或已标记 done 且不在 pending 中，返回空对跳过。
const claimCallFactLua = `
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
local raw=redis.call('HGET',KEYS[1],ARGV[1])
if not score and not raw then return {'',''} end
if not score and raw=='done' then return {'',''} end
return {raw or '',score or ''}`

// ackCallFactLua 条件确认终态事实已落库：
// 已是 done 且不在 pending 中时幂等返回 2；仅当 Hash 值仍精确匹配本次落库的 raw 且仍在 pending 中时置为 done 并移出 pending（返回 1），否则返回 0。
const ackCallFactLua = `
local current=redis.call('HGET',KEYS[1],ARGV[1])
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
if current=='done' and not score then return 2 end
if current~=ARGV[2] or not score then return 0 end
redis.call('HSET',KEYS[1],ARGV[1],'done')
redis.call('ZREM',KEYS[2],ARGV[1])
return 1`

// claim 从 Redis 拉取指定 call_id 的待落库终态事实，并强校验 JSON 载荷解码、call_id 与 pending 分值（ended_at）完全一致。
func (s durableWebRTCStore) claim(ctx context.Context, id string) (callTerminal, string, error) {
	_, terminal, pending := historyRedisKeys()
	q, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	raw, err := s.client.Eval(q, claimCallFactLua, []string{terminal, pending}, id).Result()
	out, ok := raw.([]any)
	if err != nil || !ok || len(out) != 2 {
		return callTerminal{}, "", errWebRTCState
	}
	value, a := out[0].(string)
	score, b := out[1].(string)
	if a && b && value == "" && score == "" {
		return callTerminal{}, "", nil
	}
	fact, valid := decodeCallTerminal(value)
	millis, err := strconv.ParseInt(score, 10, 64)
	if !a || !b || !valid || err != nil || millis != fact.Ended || fact.ID != id {
		return callTerminal{}, "", errWebRTCState
	}
	return fact, value, nil
}

// ack 在 Oracle 权威落库成功后向 Redis 确认终态事实（以 raw 做 CAS 匹配），防止并发状态篡改。
func (s durableWebRTCStore) ack(ctx context.Context, id, raw string) error {
	_, terminal, pending := historyRedisKeys()
	q, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	result, err := s.client.Eval(q, ackCallFactLua, []string{terminal, pending}, id, raw).Result()
	if err != nil || result != int64(1) && result != int64(2) {
		return errWebRTCState
	}
	return nil
}
