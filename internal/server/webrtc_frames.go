// 本文件定义 1v1 WebRTC 通话信令类型、核心数据结构以及入站/跨节点 Broker 帧的严格解码校验逻辑。
// 上游由 webrtc_socket.go 与 WebSocket 事件网关消费；依赖 webrtc_ice.go 的 webRTCCallContract 尺寸上限，
// 以及通用 JSON 严格校验辅助（strictSocketSignalData、validJSONSurrogates、hasTooManyJSONMembers）。
// 核心不变量：所有入站和 Broker 帧均强制检查合法 UTF-8、无孤立代理项、无未知字段、UUID 格式标识及契约内负载大小上限。
package server

import (
	"encoding/json"
	"regexp"
	"unicode/utf8"
)

// webRTCClientID 约束 call_id、caller_client_id 与 callee_client_id 必须为标准小写 UUID。
var webRTCClientID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// 1v1 WebRTC 通话在 WebSocket 与 Broker 通道上使用的标准信令事件名常量。
const (
	webRTCInvite      = "call_invite"
	webRTCAccept      = "call_accept"
	webRTCReject      = "call_reject"
	webRTCCancel      = "call_cancel"
	webRTCOffer       = "call_sdp_offer"
	webRTCAnswer      = "call_sdp_answer"
	webRTCIce         = "call_ice"
	webRTCHangup      = "call_hangup"
	webRTCTimeout     = "call_timeout"
	webRTCBusy        = "call_busy"
	webRTCUnavailable = "call_unavailable"
)

// webRTCIceCandidate 表示单条 ICE 候选传输对象，对应浏览器的 RTCIceCandidateInit 字段子集。
type webRTCIceCandidate struct {
	Candidate string  `json:"candidate"`
	Mid       *string `json:"sdp_mid,omitempty"`
	LineIndex *uint16 `json:"sdp_mline_index,omitempty"`
}

// webRTCSignal 封装媒体协商阶段的载荷（SDP 字符串或批量 ICE 候选列表，二者按信令类型互斥）。
type webRTCSignal struct {
	sdp        string
	candidates []webRTCIceCandidate
}

// webRTCInput 表示从客户端上行 JSON 帧中解码并校验后的通话操作输入。
type webRTCInput struct {
	id, client, mode string
	conversation     int64
	signal           webRTCSignal
}

// webRTCIdentity 唯一标识一通 1v1 通话及其参与者、通话模式与已绑定的主被叫客户端 ID。
type webRTCIdentity struct {
	id, mode, callerClient, calleeClient string
	conversation, caller, callee         int64
}

// webRTCEvent 表示在跨节点 Broker 与 WebSocket 之间流转的完整通话事件（身份信息 + 可选媒体信令）。
type webRTCEvent struct {
	call   webRTCIdentity
	signal webRTCSignal
}

// webRTCAction 将客户端/Broker 信令事件名映射为 Redis 状态机脚本识别的动作名；非客户端触发事件返回空串。
func webRTCAction(kind string) string {
	switch kind {
	case webRTCInvite:
		return "invite"
	case webRTCAccept:
		return "accept"
	case webRTCReject:
		return "reject"
	case webRTCCancel:
		return "cancel"
	case webRTCOffer:
		return "offer"
	case webRTCAnswer:
		return "answer"
	case webRTCIce:
		return "ice"
	case webRTCHangup:
		return "hangup"
	}
	return ""
}

// isWebRTCBrokerEvent 判断事件类型是否允许经由跨实例 Broker 转发（包含所有客户端动作以及服务端生成的超时事件）。
func isWebRTCBrokerEvent(kind string) bool {
	return webRTCAction(kind) != "" || kind == webRTCTimeout
}

// isWebRTCSignal 判断事件类型是否属于媒体协商载荷（SDP Offer/Answer 或 ICE 候选），用于决定路由与校验分支。
func isWebRTCSignal(kind string) bool {
	return kind == webRTCOffer || kind == webRTCAnswer || kind == webRTCIce
}

// validWebRTCMode 校验通话模式仅允许 voice 或 video。
func validWebRTCMode(mode string) bool {
	return mode == "voice" || mode == "video"
}

// webRTCString 严格将单个 JSON 字段解码为非 null 字符串，拒绝非字符串类型与显式 null。
func webRTCString(raw json.RawMessage) (string, bool) {
	var value *string
	if json.Unmarshal(raw, &value) != nil || value == nil {
		return "", false
	}
	return *value, true
}

// decodeWebRTCInput 严格解码客户端上行 WebRTC 帧并按事件类型精确校验字段集合与值域。
// 任意格式异常、非法代理项、多余字段或超限载荷都会直接返回 false，由上层拒绝该请求。
func decodeWebRTCInput(raw []byte, kind string) (webRTCInput, bool) {
	var out webRTCInput
	if !utf8.Valid(raw) || !validJSONSurrogates(raw) {
		return out, false
	}
	// 外层仅允许 type 与 data 两个键，防止夹带未声明字段。
	data := strictSocketSignalData(raw, "type", "data")
	out.id, _ = webRTCString(data["call_id"])
	out.client, _ = webRTCString(data["client_id"])
	out.conversation = numericChatSocketID(data["conversation_id"])
	if !webRTCClientID.MatchString(out.id) || !webRTCClientID.MatchString(out.client) || out.conversation == 0 {
		return out, false
	}
	switch {
	case kind == webRTCInvite:
		// 发起邀请必须恰好包含 call_id、client_id、conversation_id、mode 四个字段。
		out.mode, _ = webRTCString(data["mode"])
		return out, len(data) == 4 && validWebRTCMode(out.mode)
	case isWebRTCSignal(kind):
		// SDP/ICE 信令必须恰好包含基础 3 字段 + sdp/candidates 负载字段。
		if len(data) != 4 {
			return out, false
		}
		var ok bool
		out.signal, ok = decodeWebRTCSignal(kind, data)
		return out, ok
	default:
		// 其余控制动作（accept/reject/cancel/hangup）仅允许基础 3 字段。
		return out, webRTCAction(kind) != "" && len(data) == 3
	}
}

// decodeWebRTCBrokerFrame 严格解码经由 Redis/消息总线广播的跨实例 WebRTC 事件帧。
// 通过逐项计数期望字段数（fields）并与 len(data) 精确比对，保证不会透传任何未声明字段。
func decodeWebRTCBrokerFrame(raw []byte, kind string) (webRTCEvent, bool) {
	var out webRTCEvent
	if !isWebRTCBrokerEvent(kind) || !utf8.Valid(raw) || !validJSONSurrogates(raw) {
		return out, false
	}
	data := strictSocketSignalData(raw, "type", "timestamp", "data")
	call := &out.call
	call.id, _ = webRTCString(data["call_id"])
	call.mode, _ = webRTCString(data["mode"])
	call.callerClient, _ = webRTCString(data["caller_client_id"])
	call.conversation = numericChatSocketID(data["conversation_id"])
	call.caller = numericChatSocketID(data["caller_id"])
	call.callee = numericChatSocketID(data["callee_id"])
	if !call.valid() {
		return out, false
	}
	fields := 6
	if value, present := data["callee_client_id"]; present {
		call.calleeClient, _ = webRTCString(value)
		if !webRTCClientID.MatchString(call.calleeClient) {
			return out, false
		}
		fields++
	}
	// 接听、挂断及所有媒体协商帧必然发生在被叫绑定之后，因此 callee_client_id 为强制必填项。
	if kind == webRTCAccept || kind == webRTCHangup || isWebRTCSignal(kind) {
		if call.calleeClient == "" {
			return out, false
		}
	}
	// 跨节点广播允许附带非空 server_id 用于溯源/去重，空字符串视为非法帧。
	if value, present := data["server_id"]; present {
		serverID, _ := webRTCString(value)
		if serverID == "" {
			return out, false
		}
		fields++
	}
	if isWebRTCSignal(kind) {
		var ok bool
		out.signal, ok = decodeWebRTCSignal(kind, data)
		if !ok {
			return out, false
		}
		fields++
	}
	return out, len(data) == fields
}

// decodeWebRTCSignal 按信令类型校验并提取 SDP 文本或 ICE 候选数组，强制执行契约内的字节与条数上限。
func decodeWebRTCSignal(kind string, data map[string]json.RawMessage) (webRTCSignal, bool) {
	var signal webRTCSignal
	if kind == webRTCOffer || kind == webRTCAnswer {
		signal.sdp, _ = webRTCString(data["sdp"])
		return signal, signal.sdp != "" && len(signal.sdp) <= webRTCCallContract.MaxSDPBytes
	}
	var items []json.RawMessage
	if json.Unmarshal(data["candidates"], &items) != nil || len(items) == 0 || len(items) > webRTCCallContract.MaxICECandidates {
		return signal, false
	}
	for _, raw := range items {
		item, ok := decodeWebRTCIceCandidate(raw)
		if !ok {
			return webRTCSignal{}, false
		}
		signal.candidates = append(signal.candidates, item)
	}
	return signal, true
}

// decodeWebRTCIceCandidate 严格校验单条 ICE 候选 JSON 对象：
// 拒绝重复键与未知键，强制 candidate 非空且不超契约字节上限，sdp_mid（可选）不超过 128 字符，sdp_mline_index（可选）为有效 uint16。
func decodeWebRTCIceCandidate(raw json.RawMessage) (webRTCIceCandidate, bool) {
	var candidate webRTCIceCandidate
	var data map[string]json.RawMessage
	if json.Unmarshal(raw, &data) != nil || hasTooManyJSONMembers(raw, len(data)) {
		return candidate, false
	}
	candidate.Candidate, _ = webRTCString(data["candidate"])
	if candidate.Candidate == "" || len(candidate.Candidate) > webRTCCallContract.MaxICEBytes {
		return candidate, false
	}
	fields := 1
	if raw, present := data["sdp_mid"]; present {
		mid, valid := webRTCString(raw)
		if !valid || utf8.RuneCountInString(mid) > 128 {
			return candidate, false
		}
		candidate.Mid = &mid
		fields++
	}
	if raw, present := data["sdp_mline_index"]; present {
		if json.Unmarshal(raw, &candidate.LineIndex) != nil || candidate.LineIndex == nil {
			return candidate, false
		}
		fields++
	}
	return candidate, len(data) == fields
}

// valid 校验通话身份核心不变量：合法 UUID、合法模式、会话/主叫/被叫 ID 在安全范围内且主被叫非同一用户。
func (call webRTCIdentity) valid() bool {
	return webRTCClientID.MatchString(call.id) && webRTCClientID.MatchString(call.callerClient) && validWebRTCMode(call.mode) &&
		call.conversation > 0 && call.conversation <= maxSocketID && call.caller > 0 && call.caller <= maxSocketID &&
		call.callee > 0 && call.callee <= maxSocketID && call.caller != call.callee
}

// payload 将通话事件组装为标准 JSON map 供 Broker 广播或直接回传给 WebSocket 客户端。
// 仅在对应字段非空时写入 callee_client_id、server_id、sdp 与 candidates，保持与严格解码器字段集对称。
func (event webRTCEvent) payload(serverID string) map[string]any {
	call := event.call
	data := map[string]any{"call_id": call.id, "conversation_id": call.conversation, "caller_id": call.caller,
		"callee_id": call.callee, "mode": call.mode, "caller_client_id": call.callerClient}
	if call.calleeClient != "" {
		data["callee_client_id"] = call.calleeClient
	}
	if serverID != "" {
		data["server_id"] = serverID
	}
	if event.signal.sdp != "" {
		data["sdp"] = event.signal.sdp
	}
	if event.signal.candidates != nil {
		data["candidates"] = event.signal.candidates
	}
	return data
}
