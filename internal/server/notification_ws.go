// notification_ws.go 实现 WebSocket 实时网关（/_ws），统一承载通知推送、在线状态、私信事件、
// 聊天室频道动态订阅、输入状态（typing）信令与 WebRTC 通话信令的双向收发。
// 核心流程：RFC 6455 握手与 Origin 策略校验 -> Token 与活跃会话认证 -> 订阅用户事件源 -> 升级连接并进入单连接事件循环。
// 安全不变量：所有下发消息在写入前均二次校验会话存活性及资源访问权限；非 WebRTC 上行帧沿用 64KiB 大小限制。

package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"github.com/coder/websocket"
)

// validSocketHandshake 按 RFC 6455 校验 WebSocket 升级握手头：
// Upgrade=websocket、Sec-WebSocket-Version=13、Connection 包含 Upgrade 且 Sec-WebSocket-Key 解码后为 16 字节。
func validSocketHandshake(r *http.Request) bool {
	if !strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") || r.Header.Get("Sec-WebSocket-Version") != "13" {
		return false
	}
	connectionUpgrade := false
	for _, line := range r.Header.Values("Connection") {
		for _, token := range strings.Split(line, ",") {
			if strings.EqualFold(strings.TrimSpace(token), "upgrade") {
				connectionUpgrade = true
			}
		}
	}
	key, err := base64.StdEncoding.DecodeString(r.Header.Get("Sec-WebSocket-Key"))
	return connectionUpgrade && err == nil && len(key) == 16
}

// socketAccessToken 按优先级提取 WebSocket 鉴权令牌：Query token > Authorization Bearer > access_token Cookie。
func socketAccessToken(r *http.Request) string {
	if value := r.URL.Query().Get("token"); value != "" {
		return value
	}
	header := strings.TrimSpace(bearerPrefix.ReplaceAllString(r.Header.Get("Authorization"), ""))
	if header != "" {
		return header
	}
	if cookie, err := r.Cookie("access_token"); err == nil {
		if decoded, e := url.PathUnescape(cookie.Value); e == nil {
			return decoded
		}
		return cookie.Value
	}
	return ""
}

// socketOriginAllowed 校验 WebSocket 握手请求的 Origin 头：
// 缺失 Origin（原生客户端）允许；否则依次检查 CORS 白名单、站点 HTTPS BaseURL 及与当前请求 Host/TLS 一致的同源规则。
func socketOriginAllowed(r *http.Request, policy CorsPolicy, siteBaseURL string) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	if policy.allows(origin) {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || normalizeOrigin(origin) == "" {
		return false
	}
	if u.Scheme == "https" && origin == strings.TrimRight(strings.TrimSpace(siteBaseURL), "/") {
		return true
	}
	if u.Host != r.Host {
		return false
	}
	if r.TLS != nil {
		return u.Scheme == "https"
	}
	return u.Scheme == "http"
}

// validPresenceEvent 校验在线状态广播帧的数据段格式：须恰好 4 个字段、合法用户 ID、
// 状态为 online/offline/hidden 之一，且隐身（hidden）状态下不允许暴露非空 last_seen_at。
func validPresenceEvent(data map[string]json.RawMessage) bool {
	if len(data) != 4 {
		return false
	}
	var id int64
	var status, serverID string
	if json.Unmarshal(data["user_id"], &id) != nil || id <= 0 || id > 9007199254740991 || json.Unmarshal(data["online_status"], &status) != nil || json.Unmarshal(data["server_id"], &serverID) != nil || serverID == "" {
		return false
	}
	if status != "online" && status != "offline" && status != "hidden" {
		return false
	}
	last, exists := data["last_seen_at"]
	if !exists {
		return false
	}
	if string(last) == "null" {
		return true
	}
	var text string
	return status != "hidden" && json.Unmarshal(last, &text) == nil
}

// validSocketTimestamp 校验事件帧时间戳为 JS 安全范围内的非负整数毫秒值。
func validSocketTimestamp(timestamp *float64) bool {
	return timestamp != nil && *timestamp >= 0 && *timestamp <= 9007199254740991 && math.Trunc(*timestamp) == *timestamp
}

// Status frames are generated locally, never accepted from Redis channels.
// validRealtimeStatus 校验本地混合事件源生成的 realtime_status 系统通知帧，要求 user_id 匹配当前连接用户且状态值合法。
func validRealtimeStatus(kind string, data map[string]json.RawMessage, timestamp *float64, user int64) bool {
	if kind != "system_notification" || len(data) != 5 || !validSocketTimestamp(timestamp) {
		return false
	}
	var code, serverID, remote string
	var owner int64
	var local bool
	if json.Unmarshal(data["code"], &code) != nil || code != "realtime_status" || json.Unmarshal(data["user_id"], &owner) != nil || owner != user || owner <= 0 || owner > 9007199254740991 || json.Unmarshal(data["server_id"], &serverID) != nil || serverID == "" || json.Unmarshal(data["local_presence"], &local) != nil || !local || json.Unmarshal(data["remote_events"], &remote) != nil {
		return false
	}
	return remote == "connecting" || remote == "connected" || remote == "unavailable"
}

// socketEventMatchesChannel 判断从指定 Redis 频道收到的消息载荷是否属于该频道允许的事件白名单。
func socketEventMatchesChannel(channel, userChannel string, body []byte) bool {
	var event socketEventFrame
	if json.Unmarshal(body, &event) != nil || !validSocketTimestamp(event.Timestamp) || event.Data == nil {
		return false
	}
	if channel == userChannel {
		if isNotificationEvent(event.Type) || validUnreadHint(event.Type, body) || validDirectSocketEvent(event.Type, event.Data) || validUserSocketSignal(event.Type, body) {
			return true
		}
		_, valid := decodeWebRTCBrokerFrame(body, event.Type)
		return valid
	}
	return channel == "ws:presence" && event.Type == "presence_update" && validPresenceEvent(event.Data)
}

// notificationWebSocket 处理单个用户的 WebSocket 全生命周期，协调读协程、定时保活、聊天室订阅与用户事件下发。
func notificationWebSocket(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, cors CorsPolicy, config RefreshConfig) {
	// 第一阶段：握手合法性、Origin 防跨站劫持与 JWT 会话鉴权。
	if !validSocketHandshake(r) {
		respond(w, 400, 40001, "请求参数错误", nil)
		return
	}
	if !socketOriginAllowed(r, cors, config.Storage.BaseURL) {
		respond(w, 403, 40301, "Forbidden", nil)
		return
	}
	token := socketAccessToken(r)
	if token == "" {
		respond(w, 401, 40101, "请先登录", nil)
		return
	}
	claims, err := codec.Verify(token, auth.Access)
	if err != nil {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	if n, e := repository.Touch(r.Context(), claims); e != nil || n != 1 {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	source, chatSource := config.NotificationEvents, config.ChatChannelEvents
	if source == nil {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	// 先订阅事件源再升级连接，确保事件通道不可用时仍能返回标准 HTTP 503 JSON 响应。
	events, stop, err := source.Subscribe(ctx, claims.UserID)
	if err != nil || events == nil || stop == nil {
		if stop != nil {
			stop()
		}
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	defer stop()
	// Origin was checked against the exact application policy above.
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	metrics := requestTelemetryFrom(ctx).telemetry
	metrics.changeSocketConnections(1)
	defer metrics.changeSocketConnections(-1)
	// 放宽底层读限额至 256KiB 以容纳大型 WebRTC SDP，对普通业务帧仍在解码前执行 64KiB 限额检查。
	const legacySocketReadLimit = 65536
	conn.SetReadLimit(262144)
	id, err := randomUUID()
	if err != nil {
		return
	}
	callSocket := newWebRTCSocket(claims.UserID, "ws_"+id, repository, config)
	defer callSocket.disconnect(ctx)
	write := func(kind string, data map[string]interface{}) bool {
		body, e := json.Marshal(map[string]interface{}{"type": kind, "data": data, "timestamp": time.Now().UnixMilli()})
		if e != nil {
			return false
		}
		writeCtx, finish := context.WithTimeout(ctx, 5*time.Second)
		defer finish()
		return conn.Write(writeCtx, websocket.MessageText, body) == nil
	}
	if !write("system_notification", map[string]interface{}{"message": "WebSocket connected", "session_id": "ws_" + id, "user_id": claims.UserID}) {
		return
	}
	type incoming struct{ body []byte }
	in := make(chan incoming, 1)
	// 启动独立读协程读取客户端帧，仅向主循环投递文本帧；遇到超长非文本帧立即按 1009 关闭连接。
	go func() {
		defer close(in)
		for {
			kind, body, e := conn.Read(ctx)
			if e != nil {
				return
			}
			if kind != websocket.MessageText {
				if len(body) > legacySocketReadLimit {
					_ = conn.Close(websocket.StatusMessageTooBig, "message too large")
					return
				}
				continue
			}
			select {
			case in <- incoming{body: body}:
			case <-ctx.Done():
				return
			}
		}
	}()
	// alive 周期性及在关键消息处理前复验令牌有效期与数据库会话活跃态，吊销后及时断开长连接。
	alive := func() bool {
		current, e := codec.Verify(token, auth.Access)
		if e != nil || current.UserID != claims.UserID || current.SessionID != claims.SessionID {
			return false
		}
		n, e := repository.Touch(ctx, current)
		return e == nil && n == 1
	}
	chatAccess, _ := repository.(chatChannelAccess)
	chatDelivery, _ := repository.(chatThreadDeliveryStore)
	directAccess, _ := repository.(directMessageAccess)
	signalAccess, _ := repository.(directSignalAccess)
	typing, _ := config.DirectEvents.(typingPublisher)
	lastTyping := make(map[string]time.Time, 2)
	typingInterval := time.Duration(chatRealtimeDetails.TypingMinIntervalMS) * time.Millisecond
	rooms := make(map[int64]*chatSocketRoomSubscription)
	// leaveRoom 取消指定聊天室订阅并递减对应频道指标，连接退出时通过 defer 统一清理所有已加入房间。
	leaveRoom := func(channelID int64) {
		if room := rooms[channelID]; room != nil {
			room.cancel()
			delete(rooms, channelID)
			metrics.changeSocketChannel(channelID, -1)
		}
	}
	defer func() {
		for channelID := range rooms {
			leaveRoom(channelID)
		}
	}()
	chatEvents := make(chan chatSocketDelivery, 16)
	canReadRoom := func(id int64) (bool, error) {
		checkCtx, finish := context.WithTimeout(ctx, 5*time.Second)
		defer finish()
		return chatAccess.CanReadChatChannel(checkCtx, claims.UserID, id)
	}
	writeBody := func(body []byte) bool {
		writeCtx, finish := context.WithTimeout(ctx, 5*time.Second)
		defer finish()
		return conn.Write(writeCtx, websocket.MessageText, body) == nil
	}
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	// 主事件循环：单协程串行执行所有写连接、房间状态变更与鉴权检查，消除并发写冲突。
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if !alive() {
				return
			}
		case <-callSocket.ringDeadline():
			callSocket.expire(ctx)
		case message, ok := <-in:
			// 处理客户端上行消息。
			if !ok || !alive() {
				return
			}
			var value struct {
				Type string                     `json:"type"`
				Data map[string]json.RawMessage `json:"data"`
			}
			decodeErr := json.Unmarshal(message.body, &value)
			// 超过 64KiB 的文本消息仅放行合法 WebRTC 信令，其余直接以 StatusMessageTooBig 断开。
			if len(message.body) > legacySocketReadLimit && (decodeErr != nil || webRTCAction(value.Type) == "") {
				_ = conn.Close(websocket.StatusMessageTooBig, "message too large")
				return
			}
			if decodeErr != nil {
				// 兼容纯文本心跳包含 "ping" 的旧客户端，其余非法 JSON 返回错误提示帧。
				if strings.Contains(string(message.body), "ping") {
					value.Type = "ping"
				} else {
					if !write("error", map[string]interface{}{"message": "消息格式错误"}) {
						return
					}
					continue
				}
			}
			// 优先路由 WebRTC 通话信令并回写同步应答。
			if webRTCAction(value.Type) != "" {
				reply, data := callSocket.request(ctx, value.Type, message.body)
				if reply != "" && !write(reply, data) {
					return
				}
				continue
			}
			switch value.Type {
			case "ping":
				if !write("pong", map[string]interface{}{"timestamp": time.Now().UnixMilli()}) {
					return
				}
			case "typing_start", "typing_stop":
				// 按最小时间间隔对输入状态信令做节流，并分别校验群聊频道或私信对端权限后再广播。
				conversation, channel := parseTypingIngress(message.body)
				now := time.Now()
				if typing == nil || (conversation == 0 && channel == 0) || now.Sub(lastTyping[value.Type]) < typingInterval {
					continue
				}
				lastTyping[value.Type] = now
				signal := typingSignal{kind: value.Type, actor: claims.UserID, conversation: conversation, channel: channel}
				if channel != 0 {
					if rooms[channel] == nil {
						continue
					}
					if allowed, err := canReadRoom(channel); err != nil || !allowed {
						continue
					}
				} else {
					if signalAccess == nil {
						continue
					}
					checkCtx, finish := context.WithTimeout(ctx, 5*time.Second)
					peer, err := signalAccess.DirectTypingPeer(checkCtx, claims.UserID, conversation)
					finish()
					if err != nil || peer == 0 {
						continue
					}
					signal.peer = peer
				}
				_ = typing.PublishTyping(ctx, signal)
			case "chat_join_channel", "chat_leave_channel":
				// 兼容 camelCase（channelId）与 snake_case（channel_id）两种字段名。
				raw := value.Data["channelId"]
				if len(raw) == 0 || string(raw) == "null" {
					raw = value.Data["channel_id"]
				}
				channelID := chatSocketID(raw)
				if value.Type == "chat_leave_channel" {
					leaveRoom(channelID)
					continue
				}
				var failure string
				switch {
				case channelID == 0:
					failure = "channelId 参数错误"
				case chatAccess == nil || chatSource == nil:
					failure = "服务暂不可用"
				default:
					allowed, err := canReadRoom(channelID)
					if err != nil {
						failure = "服务暂不可用"
					} else if !allowed {
						failure = "无权访问该聊天频道"
					} else if rooms[channelID] == nil && len(rooms) >= maxSocketChatChannels {
						failure = "加入的聊天频道已达上限"
					}
				}
				if failure != "" {
					if !write("error", map[string]interface{}{"message": failure, "channel_id": channelID}) {
						return
					}
					continue
				}
				// 首次加入时启动独立聊天室订阅协程；重复加入幂等返回成功确认。
				if rooms[channelID] == nil {
					roomCtx, stopRoom := context.WithCancel(ctx)
					room := &chatSocketRoomSubscription{id: channelID, cancel: stopRoom}
					rooms[channelID] = room
					metrics.changeSocketChannel(channelID, 1)
					go runChatSocketRoom(roomCtx, room, chatSource, chatEvents, cancel)
				}
				if !write("system_notification", map[string]interface{}{"message": "chat channel joined", "channel_id": channelID, "room": chatSocketRoom(channelID)}) {
					return
				}
			default:
				if !write("error", map[string]interface{}{"message": "不支持的 WebSocket 消息类型", "type": value.Type}) {
					return
				}
			}
		case delivery := <-chatEvents:
			// 处理已加入聊天室的下行投递：丢弃过期订阅实例消息，并再次核验会话与频道可读权限。
			if rooms[delivery.room.id] != delivery.room {
				continue
			}
			if !alive() {
				return
			}
			allowed, err := canReadRoom(delivery.room.id)
			if err != nil || !allowed {
				leaveRoom(delivery.room.id)
				continue
			}
			// body 为 nil 代表该聊天室底层订阅已就绪，向客户端发送 chat_channel_ready 通知。
			if delivery.body == nil {
				if !write("system_notification", map[string]interface{}{"code": "chat_channel_ready", "channel_id": delivery.room.id, "room": chatSocketRoom(delivery.room.id)}) {
					return
				}
				continue
			}
			event := delivery.frame
			body := delivery.body
			if isTypingEvent(event.Type) {
				// 过滤自身发出的、已过期的或发送者无频道权限的 typing 事件。
				actor := numericChatSocketID(event.Data["user_id"])
				if actor == 0 || actor == claims.UserID || !freshTypingSignal(event.Timestamp, time.Now()) {
					continue
				}
				checkCtx, finish := context.WithTimeout(ctx, 5*time.Second)
				allowed, err := chatAccess.CanReadChatChannel(checkCtx, actor, delivery.room.id)
				finish()
				if err != nil || !allowed {
					continue
				}
			}
			if !isTypingEvent(event.Type) {
				// 非 typing 聊天事件按当前观察者视角补全线索上下文与存储 URL，若被过滤则跳过推送。
				checkCtx, finish := context.WithTimeout(ctx, 5*time.Second)
				body = chatThreadDeliveryBody(checkCtx, chatDelivery, claims.UserID, delivery.room.id, event, body, config.Storage)
				finish()
				if body == nil {
					continue
				}
				if !alive() {
					return
				}
			}
			if !writeBody(body) {
				return
			}
		case body, ok := <-events:
			// 处理用户专属频道与在线状态频道的下行消息，做体积、结构、事件白名单与逐条投递鉴权。
			if !ok {
				return
			}
			if len(body) > 262144 {
				continue
			}
			var event socketEventFrame
			if json.Unmarshal(body, &event) != nil || event.Data == nil || !validSocketTimestamp(event.Timestamp) {
				continue
			}
			call, callEvent := decodeWebRTCBrokerFrame(body, event.Type)
			if !callEvent && !isNotificationEvent(event.Type) && !(config.unreadSummary && validUnreadHint(event.Type, body)) && !(event.Type == "presence_update" && validPresenceEvent(event.Data)) &&
				!validDirectSocketEvent(event.Type, event.Data) && !validUserSocketSignal(event.Type, body) &&
				!validRealtimeStatus(event.Type, event.Data, event.Timestamp, claims.UserID) {
				continue
			}
			if !alive() {
				return
			}
			// 针对私信消息、已读/输入信号以及 WebRTC 帧，按数据库权威状态二次核验当前用户是否允许接收。
			if isDirectRealtimeEvent(event.Type) {
				if directAccess == nil {
					continue
				}
				conversation, message := directSocketMessageIDs(event.Type, event.Data)
				checkCtx, finish := context.WithTimeout(ctx, 5*time.Second)
				allowed, err := directAccess.CanDeliverDirectMessage(checkCtx, claims.UserID, conversation, message, event.Type == "direct_message_deleted")
				finish()
				if err != nil || !allowed {
					continue
				}
			} else if event.Type == directReadUpdatedEvent || isTypingEvent(event.Type) {
				if signalAccess == nil || !canDeliverUserSignal(ctx, signalAccess, claims.UserID, event) {
					continue
				}
			} else if callEvent && !callSocket.canDeliver(ctx, event.Type, call) {
				continue
			}
			if !writeBody(body) {
				return
			}
		}
	}
}
