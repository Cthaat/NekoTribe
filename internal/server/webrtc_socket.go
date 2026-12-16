// 本文件管理单条 WebSocket 连接上的 1v1 WebRTC 通话信令会话，涵盖上行信令处理、
// 振铃超时定时器、连接断开清理以及下行信令投递前的权限与状态一致性门禁。
// 上游由 WebSocket 事件循环调用 request/ringDeadline/expire/disconnect/canDeliver；
// 下游依赖 webRTCPeerAccess 校验单聊对端关系、webRTCStateStore 执行跨节点状态流转、webRTCCallTransport 广播信令。
// 核心不变量：每条连接同时至多绑定一通通话；控制事件双端广播，媒体信令（SDP/ICE）仅定向发往已绑定的对端连接；
// 控制事件发布失败时立即回滚刚绑定的通话状态，防止产生悬挂占线。
package server

import (
	"context"
	"time"
)

// webRTCPeerAccess 抽象私聊会话对端权限查询，用于核实当前用户是否有权与会话另一端交互。
type webRTCPeerAccess interface {
	DirectTypingPeer(context.Context, int64, int64) (int64, error)
}

// webRTCCallTransport 抽象跨实例 WebRTC 状态存储与信令发布能力。
type webRTCCallTransport interface {
	webRTCCallState() webRTCStateStore
	publishWebRTCCall(context.Context, string, webRTCEvent, ...int64) error
}

// webRTCSocket 维护单个 WebSocket 连接在当前通话上的绑定上下文与振铃超时定时器。
type webRTCSocket struct {
	actor      int64
	connection string
	access     webRTCPeerAccess
	transport  webRTCCallTransport
	state      webRTCStateStore
	clock      func() time.Time
	bound      webRTCTransition
	ring       *time.Timer
}

// newWebRTCSocket 为已鉴权的 WebSocket 连接初始化 WebRTC 信令会话并绑定状态/传输依赖。
func newWebRTCSocket(actor int64, connection string, repository SessionRepository, config RefreshConfig) *webRTCSocket {
	socket := &webRTCSocket{actor: actor, connection: connection, clock: config.clock}
	socket.access, _ = repository.(webRTCPeerAccess)
	if transport, ok := config.DirectEvents.(webRTCCallTransport); ok {
		socket.transport, socket.state = transport, transport.webRTCCallState()
	}
	return socket
}

// currentPeer 带 5 秒超时实时核对当前用户在指定私聊会话中的唯一合法对端 ID；无权限或拉黑/非私聊时返回 0。
func (socket *webRTCSocket) currentPeer(ctx context.Context, conversation int64) int64 {
	if socket.access == nil {
		return 0
	}
	check, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	peer, err := socket.access.DirectTypingPeer(check, socket.actor, conversation)
	if err != nil || peer <= 0 || peer > maxSocketID || peer == socket.actor {
		return 0
	}
	return peer
}

// stateClock 返回与状态存储对齐的毫秒时间戳：优先使用持久化状态机观测到的服务端时钟，缺省回退到本地时钟。
func (socket *webRTCSocket) stateClock(call webRTCCall) int64 {
	if call.observedClock > 0 {
		return call.observedClock
	}
	return socket.clock().UnixMilli()
}

// request 处理客户端上行 WebRTC 信令帧：
// 解码校验 -> 核实私聊对端 -> 提交状态机原子流转 -> 按结果处理占线/超时/转发，并在必要时维护本地绑定与振铃计时器。
// 若需向当前连接直接返回同步错误或状态通知（error/call_busy/call_unavailable），则以非空 response 返回。
func (socket *webRTCSocket) request(ctx context.Context, kind string, raw []byte) (response string, data map[string]any) {
	invalid := func() (string, map[string]any) {
		return "error", map[string]any{"message": "通话请求无效"}
	}
	input, valid := decodeWebRTCInput(raw, kind)
	if !valid {
		return invalid()
	}
	peer := socket.currentPeer(ctx, input.conversation)
	if peer == 0 {
		return invalid()
	}
	step := webRTCTransition{
		action: webRTCAction(kind), id: input.id, client: input.client, connection: socket.connection, mode: input.mode,
		conversation: input.conversation, actor: socket.actor, peer: peer, now: socket.clock().UnixMilli(),
	}
	// 仅发起邀请遇到后端状态/总线不可用时返回 call_unavailable，其他动作降级为通用请求无效。
	unavailable := func() (string, map[string]any) {
		if kind != webRTCInvite {
			return invalid()
		}
		return webRTCUnavailable, (webRTCEvent{call: step.inviteIdentity()}).payload("")
	}
	if socket.state == nil {
		return unavailable()
	}
	status, call, err := socket.state.apply(ctx, step)
	if err != nil {
		return unavailable()
	}
	switch status {
	case "busy":
		if kind == webRTCInvite {
			return webRTCBusy, (webRTCEvent{call: step.inviteIdentity()}).payload("")
		}
		return invalid()
	case "timeout":
		// 状态机检测到原通话已超期并完成了终结，清理本地绑定并向双端补发超时/挂断通知。
		socket.clearBound(call.id)
		socket.publishControl(ctx, callDeadlineEvent(call), call)
		return "", nil
	case "ok":
	default:
		return invalid()
	}

	// 媒体信令（SDP Offer/Answer、ICE）只单播给对端，不改变本地连接绑定。
	if isWebRTCSignal(kind) {
		if err := socket.transport.publishWebRTCCall(ctx, kind, webRTCEvent{call.webRTCIdentity, input.signal}, peer); err != nil {
			return unavailable()
		}
		return "", nil
	}

	// 控制信令：邀请与接听将当前 WebSocket 绑定到该通话（主叫侧同步启动振铃倒计时），终态动作解除绑定。
	switch kind {
	case webRTCInvite, webRTCAccept:
		socket.stopRing()
		socket.bound = step
		if kind == webRTCInvite {
			milliseconds := max(0, call.deadline-socket.stateClock(call))
			socket.ring = time.NewTimer(time.Duration(milliseconds) * time.Millisecond)
		}
	case webRTCReject, webRTCCancel, webRTCHangup:
		socket.clearBound(call.id)
	}
	// 控制事件必须双端广播；若广播失败且刚刚建立 invite/accept 绑定，立即触发 disconnect 回滚状态机避免占线残留。
	if socket.publishControl(ctx, kind, call) != nil {
		if kind == webRTCInvite || kind == webRTCAccept {
			socket.disconnect(ctx)
		}
		return unavailable()
	}
	return "", nil
}

// publishControl 将通话控制事件同时广播给主叫与被叫双方（用于多端状态同步）。
func (socket *webRTCSocket) publishControl(ctx context.Context, event string, call webRTCCall) error {
	return socket.transport.publishWebRTCCall(ctx, event, webRTCEvent{call: call.webRTCIdentity}, call.caller, call.callee)
}

// ringDeadline 暴露当前振铃定时器通道供外层 select 循环监听；无振铃定时器时返回 nil 通道（永久阻塞）。
func (socket *webRTCSocket) ringDeadline() <-chan time.Time {
	if socket.ring == nil {
		return nil
	}
	return socket.ring.C
}

// stopRing 停止并释放本地振铃定时器，避免已应答或已结束的通话继续触发超时回调。
func (socket *webRTCSocket) stopRing() {
	if socket.ring != nil {
		socket.ring.Stop()
		socket.ring = nil
	}
}

// clearBound 仅在当前连接绑定的通话 ID 与 callID 匹配时清空绑定并停表，防止旧通话终态误清后续新通话。
func (socket *webRTCSocket) clearBound(callID string) {
	if socket.bound.id == callID {
		socket.bound = webRTCTransition{}
		socket.stopRing()
	}
}

// expire 在主叫本地振铃定时器到期时触发，向状态机提交 expire；仅在状态机确认超时时清理绑定并广播 call_timeout。
func (socket *webRTCSocket) expire(ctx context.Context) {
	socket.stopRing()
	if socket.bound.id == "" {
		return
	}
	step := socket.bound
	step.action, step.now = "expire", socket.clock().UnixMilli()
	status, call, err := socket.state.apply(ctx, step)
	if err == nil && status == "timeout" {
		socket.clearBound(call.id)
		socket.publishControl(ctx, webRTCTimeout, call)
	}
}

// disconnect 在 WebSocket 连接关闭或控制发布回滚时清理已绑定的通话状态。
// 使用 context.WithoutCancel 派生 3 秒清理上下文，确保即便连接读循环已取消仍能通知状态机并向对端补发取消/挂断/超时事件。
func (socket *webRTCSocket) disconnect(ctx context.Context) {
	socket.stopRing()
	if socket.bound.id == "" {
		return
	}
	step := socket.bound
	socket.clearBound(step.id)
	step.action, step.now = "disconnect", socket.clock().UnixMilli()
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	status, call, err := socket.state.apply(cleanup, step)
	if err != nil {
		return
	}
	switch {
	case status == "timeout":
		socket.publishControl(cleanup, callDeadlineEvent(call), call)
	case status == "ok" && call.stage == "ringing":
		socket.publishControl(cleanup, webRTCCancel, call)
	case status == "ok":
		socket.publishControl(cleanup, webRTCHangup, call)
	}
}

// canDeliver 作为下行 WebRTC 事件推送到当前 WebSocket 连接前的最终门禁：
// 核实私聊对端权限、校验实时状态机快照与过期时间，并确保媒体信令仅投递给绑定了该通话的指定客户端连接。
func (socket *webRTCSocket) canDeliver(ctx context.Context, kind string, event webRTCEvent) bool {
	call := event.call
	peer := call.peerOf(socket.actor)
	if peer == 0 || socket.currentPeer(ctx, call.conversation) != peer {
		return false
	}
	// 终态控制事件（拒接/取消/超时/挂断）始终放行以收敛各端 UI，并同步解除当前连接的本地绑定。
	switch kind {
	case webRTCReject, webRTCCancel, webRTCTimeout, webRTCHangup:
		socket.clearBound(call.id)
		return true
	}
	if socket.state == nil {
		return false
	}
	// 非终态事件必须回查状态机：确认通话仍存在、身份完全匹配且未超过 deadline，拦截乱序或滞后的 Broker 消息。
	current, found, err := socket.state.find(ctx, call.id)
	if err != nil || !found || current.webRTCIdentity != call || current.deadline <= socket.stateClock(current) {
		return false
	}
	switch kind {
	case webRTCInvite:
		return current.stage == "ringing"
	case webRTCAccept:
		if current.stage == "ringing" {
			return false
		}
		// 主叫收到接听通知时停止本地振铃定时器，允许主叫/被叫多端同步进入已接听状态。
		if socket.bound.id == call.id {
			socket.stopRing()
		}
		return true
	}
	// 媒体信令（SDP/ICE）严格限定仅投递到已绑定该通话且 client_id 与 connection 均吻合的单个活跃连接。
	connection, client := current.socketOf(socket.actor)
	if current.stage == "ringing" || socket.bound.id != call.id || socket.bound.client != client || socket.connection != connection {
		return false
	}
	// 校验 SDP 方向与协商阶段匹配：Offer 仅发给被叫，Answer 仅发给主叫，ICE 在接通协商期双向放行。
	switch kind {
	case webRTCOffer:
		return socket.actor == call.callee && (current.stage == "await_answer" || current.stage == "connected")
	case webRTCAnswer:
		return socket.actor == call.caller && current.stage == "connected"
	case webRTCIce:
		return true
	}
	return false
}
