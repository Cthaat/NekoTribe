// 本文件实现基于 Redis Lua 脚本的 1v1 WebRTC 通话原子状态存储（webRTCRedisStore）及状态快照解码校验。
// 上游由 webrtc_socket.go 通过 webRTCStateStore 接口驱动状态流转与回查；
// 下游加载 contracts.WebRTCCallState 契约脚本并复用 webrtc_ice.go 的 RedisKeyPrefix 与超时阈值。
// 核心不变量：通话记录与主被叫用户占线键在单次 Lua EVAL 中原子变更（1.5 秒超时）；
// 显式拒绝 history_v1 标记的持久化通话历史状态记录，避免与持久化通话历史状态机互相篡改。
package server

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/redis/go-redis/v9"
)

// errWebRTCState 表示 Redis 不可用或状态机返回值破坏契约格式。
var errWebRTCState = errors.New("WebRTC state unavailable")

// webRTCStateScript 在启动期从嵌入契约拼装 Lua 状态机脚本，并注入 history_v1 隔离守卫：
// 若目标键由持久化通话历史状态机（call_history_state.lua）创建，则直接返回 forbidden 防止跨模式误改。
var webRTCStateScript = func() string {
	var script struct{ Lines []string }
	if json.Unmarshal(contracts.WebRTCCallState, &script) != nil || len(script.Lines) == 0 {
		panic("invalid WebRTC call state contract")
	}
	return strings.Replace(strings.Join(script.Lines, "\n"), "local call = cjson.decode(raw)",
		"local call = cjson.decode(raw)\nif call.history_v1 then return outcome('forbidden') end", 1)
}()

// webRTCCall 表示 Redis 中存储的通话实时状态快照。
// durableClockState 对应 JSON 中的 history_v1 标记；observedClock 保存由持久化状态机观测到的服务端毫秒时钟。
type webRTCCall struct {
	durableClockState bool
	observedClock     int64
	webRTCIdentity
	callerConnection, calleeConnection string
	stage                              string
	deadline                           int64
}

// webRTCTransition 封装提交给状态机执行的一次状态迁移输入参数。
type webRTCTransition struct {
	action, id, client, connection, mode string
	conversation, actor, peer, now       int64
}

// inviteIdentity 在邀请失败（占线/不可用）尚未产生状态快照时，按请求参数构造最小通话身份用于回包。
func (step webRTCTransition) inviteIdentity() webRTCIdentity {
	return webRTCIdentity{
		id: step.id, conversation: step.conversation, caller: step.actor, callee: step.peer,
		mode: step.mode, callerClient: step.client,
	}
}

// webRTCStateStore 抽象跨实例共享的 WebRTC 通话状态机存储接口。
type webRTCStateStore interface {
	apply(context.Context, webRTCTransition) (string, webRTCCall, error)
	find(context.Context, string) (webRTCCall, bool, error)
}

// webRTCRedisClient 限定 webRTCRedisStore 所需的最小 Redis 命令集（Eval 与 Get），便于单测注入替身。
type webRTCRedisClient interface {
	Eval(context.Context, string, []string, ...any) *redis.Cmd
	Get(context.Context, string) *redis.StringCmd
}

// webRTCRedisStore 是不带持久化历史时钟的轻量 Redis 通话状态机实现。
type webRTCRedisStore struct {
	client webRTCRedisClient
}

// apply 在 1.5 秒超时内原子执行 Lua 状态机脚本，同步维护通话键与主被叫双方占线键。
// 校验返回二元组 [status, entry]：终结/拒绝态要求空载荷，ok/timeout 态解码并核对通话标识与参与者一致性。
func (store webRTCRedisStore) apply(ctx context.Context, step webRTCTransition) (string, webRTCCall, error) {
	prefix := webRTCCallContract.RedisKeyPrefix
	actor := strconv.FormatInt(step.actor, 10)
	peer := strconv.FormatInt(step.peer, 10)
	keys := []string{prefix + "call:" + step.id, prefix + "user:" + actor, prefix + "user:" + peer}
	request, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	raw, err := store.client.Eval(request, webRTCStateScript, keys, step.action, step.id, strconv.FormatInt(step.conversation, 10),
		actor, peer, step.client, step.connection, step.mode, step.now, webRTCCallContract.RingMS, webRTCCallContract.ActiveMS).Result()
	values, ok := raw.([]any)
	if err != nil || !ok || len(values) != 2 {
		return "", webRTCCall{}, errWebRTCState
	}
	status, validStatus := values[0].(string)
	entry, validEntry := values[1].(string)
	if !validStatus || !validEntry {
		return "", webRTCCall{}, errWebRTCState
	}
	switch status {
	case "busy", "invalid_state", "not_found", "forbidden":
		if entry == "" {
			return status, webRTCCall{}, nil
		}
	case "ok", "timeout":
		call, ok := decodeWebRTCCallState(entry)
		if ok && call.id == step.id && call.conversation == step.conversation && call.peerOf(step.actor) == step.peer {
			return status, call, nil
		}
	}
	return "", webRTCCall{}, errWebRTCState
}

// find 按 call_id 读取 Redis 中的当前通话快照；键不存在返回 (zero, false, nil)。
// 若 JSON 损坏、call_id 不一致或记录属于 history_v1 持久化状态机，则一律返回 errWebRTCState 拒绝读取。
func (store webRTCRedisStore) find(ctx context.Context, id string) (webRTCCall, bool, error) {
	request, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	entry, err := store.client.Get(request, webRTCCallContract.RedisKeyPrefix+"call:"+id).Result()
	if errors.Is(err, redis.Nil) {
		return webRTCCall{}, false, nil
	}
	call, ok := decodeWebRTCCallState(entry)
	if err != nil || !ok || call.id != id || call.durableClockState {
		return webRTCCall{}, false, errWebRTCState
	}
	return call, true, nil
}

// decodeWebRTCCallState 将 Redis 存储的 JSON 字符串反序列化为强类型 webRTCCall 并校验阶段不变量：
// ringing 阶段被叫客户端与连接必须为空；进入协商/接通阶段后被叫 UUID 与连接均必须非空。
func decodeWebRTCCallState(entry string) (webRTCCall, bool) {
	var row struct {
		ID               string `json:"call_id"`
		Conversation     string `json:"conversation_id"`
		Mode             string `json:"mode"`
		Caller           string `json:"caller_id"`
		Callee           string `json:"callee_id"`
		CallerClient     string `json:"caller_client_id"`
		CalleeClient     string `json:"callee_client_id"`
		CallerConnection string `json:"caller_connection"`
		CalleeConnection string `json:"callee_connection"`
		Stage            string `json:"stage"`
		Deadline         int64  `json:"deadline"`
		HistoryV1        bool   `json:"history_v1"`
	}
	if json.Unmarshal([]byte(entry), &row) != nil {
		return webRTCCall{}, false
	}
	// Lua cjson 以十进制字符串持久化 64 位整数 ID，避免双精度浮点精度丢失。
	conversation, err := strconv.ParseInt(row.Conversation, 10, 64)
	caller, callerErr := strconv.ParseInt(row.Caller, 10, 64)
	callee, calleeErr := strconv.ParseInt(row.Callee, 10, 64)
	call := webRTCCall{
		webRTCIdentity: webRTCIdentity{
			id: row.ID, mode: row.Mode, callerClient: row.CallerClient, calleeClient: row.CalleeClient,
			conversation: conversation, caller: caller, callee: callee,
		},
		callerConnection: row.CallerConnection, calleeConnection: row.CalleeConnection, stage: row.Stage, deadline: row.Deadline, durableClockState: row.HistoryV1,
	}
	if err != nil || callerErr != nil || calleeErr != nil || !call.valid() || call.callerConnection == "" || call.deadline <= 0 {
		return webRTCCall{}, false
	}
	switch call.stage {
	case "ringing":
		return call, call.calleeClient == "" && call.calleeConnection == ""
	case "await_offer", "await_answer", "connected":
		return call, webRTCClientID.MatchString(call.calleeClient) && call.calleeConnection != ""
	default:
		return webRTCCall{}, false
	}
}

// peerOf 根据当前操作者用户 ID 返回通话另一端用户 ID；若 actor 非本次通话参与者则返回 0。
func (call webRTCIdentity) peerOf(actor int64) int64 {
	switch actor {
	case call.caller:
		return call.callee
	case call.callee:
		return call.caller
	default:
		return 0
	}
}

// socketOf 返回指定参与者在本次通话中已绑定的 WebSocket 连接标识与客户端 UUID。
func (call webRTCCall) socketOf(actor int64) (connection, client string) {
	switch actor {
	case call.caller:
		return call.callerConnection, call.callerClient
	case call.callee:
		return call.calleeConnection, call.calleeClient
	default:
		return "", ""
	}
}
