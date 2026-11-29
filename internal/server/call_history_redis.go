package server

import (
	"context"
	_ "embed"
	"log"
	"strconv"
	"time"
)

//go:embed call_history_state.lua
var callHistoryStateScript string

// Isolated proposal. Mixed writers must use one agreed protocol before rollout.
type durableWebRTCStore struct{ client webRTCRedisClient }

func historyRedisKeys() (deadlines, terminal, pending string) {
	prefix := webRTCCallContract.RedisKeyPrefix + "history:v1:"
	return prefix + "deadlines", prefix + "terminal", prefix + "pending"
}

func durableKeys(step webRTCTransition) []string {
	prefix := webRTCCallContract.RedisKeyPrefix
	deadlines, terminal, pending := historyRedisKeys()
	return []string{prefix + "call:" + step.id, prefix + "user:" + strconv.FormatInt(step.actor, 10),
		prefix + "user:" + strconv.FormatInt(step.peer, 10), deadlines, terminal, pending}
}

const redisCallNow = `
local t=redis.call('TIME')
local now=tostring(tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000))
`
const readCallProofSQL = redisCallNow + `
return {redis.call('GET',KEYS[1]) or '',redis.call('HGET',KEYS[2],ARGV[1]) or '',now}`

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

const scanCallWorkLua = redisCallNow + `
local page=redis.call('ZSCAN',KEYS[1],ARGV[1],'COUNT',32)
local due={}
for i=1,#page[2],2 do
 if tonumber(page[2][i+1])<=tonumber(now) then table.insert(due,page[2][i]) end
end
return {page[1],due}`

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

const claimCallFactLua = `
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
local raw=redis.call('HGET',KEYS[1],ARGV[1])
if not score and not raw then return {'',''} end
if not score and raw=='done' then return {'',''} end
return {raw or '',score or ''}`
const ackCallFactLua = `
local current=redis.call('HGET',KEYS[1],ARGV[1])
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
if current=='done' and not score then return 2 end
if current~=ARGV[2] or not score then return 0 end
redis.call('HSET',KEYS[1],ARGV[1],'done')
redis.call('ZREM',KEYS[2],ARGV[1])
return 1`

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
