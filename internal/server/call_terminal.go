// call_terminal.go 定义由 Redis 状态机产出的通话终态事实模型（callTerminal）及其严格反序列化与业务校验：
// 通过流式 JSON Token 解码强制要求恰好包含 9 个已知字段、无重复键且无尾随垃圾数据，
// 并验证参与者、模式、时间单调性及终态结果与接听时间（answered_at）的契约不变量。
package server

import (
	"encoding/json"
	"io"
	"strconv"
	"strings"
	"time"
)

// callTerminal 对应 Redis terminal Hash 中存储的单条通话不可变终态事实（时间字段均为 Unix 毫秒）。
type callTerminal struct {
	ID           string `json:"call_id"`
	Conversation string `json:"conversation_id"`
	Caller       string `json:"caller_id"`
	Callee       string `json:"callee_id"`
	Mode         string `json:"mode"`
	Outcome      string `json:"outcome"`
	Invited      int64  `json:"invited_at"`
	Answered     *int64 `json:"answered_at"`
	Ended        int64  `json:"ended_at"`
}

// decodeCallTerminal 使用流式 json.Decoder 严格解析终态事实 JSON：
// 限制载荷 <= 2048 字节，拒绝重复键、未知键、缺键或闭合花括号后的多余 token，并在末尾校验业务不变量。
func decodeCallTerminal(raw string) (callTerminal, bool) {
	var fact callTerminal
	if len(raw) > 2048 {
		return fact, false
	}
	d := json.NewDecoder(strings.NewReader(raw))
	start, err := d.Token()
	if err != nil || start != json.Delim('{') {
		return fact, false
	}
	seen := make(map[string]bool, 9)
	for d.More() {
		token, err := d.Token()
		field, ok := token.(string)
		if err != nil || !ok || seen[field] {
			return fact, false
		}
		seen[field] = true
		var dest any
		switch field {
		case "call_id":
			dest = &fact.ID
		case "conversation_id":
			dest = &fact.Conversation
		case "caller_id":
			dest = &fact.Caller
		case "callee_id":
			dest = &fact.Callee
		case "mode":
			dest = &fact.Mode
		case "outcome":
			dest = &fact.Outcome
		case "invited_at":
			dest = &fact.Invited
		case "answered_at":
			dest = &fact.Answered
		case "ended_at":
			dest = &fact.Ended
		default:
			return fact, false
		}
		if d.Decode(dest) != nil {
			return fact, false
		}
	}
	// 读取闭合 `}` 并确认输入流恰好到达 EOF，防范拼接多段 JSON 载荷。
	if _, err = d.Token(); err != nil {
		return fact, false
	}
	if _, err = d.Token(); err != io.EOF {
		return fact, false
	}
	return fact, len(seen) == 9 && fact.valid()
}

// valid 核验终态事实的领域不变量：
// 合法 ID、主被叫互异且在 Oracle 10 位用户 ID 范围内、mode 为 voice/video、ended >= invited 且年份 <= 9999；
// 未接通终态（declined/canceled/missed）必须无 answered_at，已接通终态（completed/disconnected）必须满足 invited <= answered <= ended。
func (f callTerminal) valid() bool {
	_, conv := parseChatReadID(f.Conversation)
	caller, lo := parseChatReadID(f.Caller)
	callee, hi := parseChatReadID(f.Callee)
	if !webRTCClientID.MatchString(f.ID) || !conv || !lo || !hi || caller == callee || caller > 9999999999 || callee > 9999999999 ||
		(f.Mode != "voice" && f.Mode != "video") || f.Invited <= 0 || f.Ended < f.Invited || time.UnixMilli(f.Ended).UTC().Year() > 9999 {
		return false
	}
	switch f.Outcome {
	case "declined", "canceled", "missed":
		return f.Answered == nil
	case "completed", "disconnected":
		return f.Answered != nil && *f.Answered >= f.Invited && *f.Answered <= f.Ended
	default:
		return false
	}
}

// same 判断两条终态事实的全部业务字段（含可为空的接听时间）是否逐一相等，用于 Oracle 落库幂等比对。
func (f callTerminal) same(other callTerminal) bool {
	return f.ID == other.ID && f.Conversation == other.Conversation && f.Caller == other.Caller &&
		f.Callee == other.Callee && f.Mode == other.Mode && f.Outcome == other.Outcome &&
		f.Invited == other.Invited && f.Ended == other.Ended && sameCallAnswer(f.Answered, other.Answered)
}

// sameCallAnswer 比较两个可为空的毫秒时间戳指针是否同为空或指向相等的值。
func sameCallAnswer(left, right *int64) bool {
	if left == nil || right == nil {
		return left == right
	}
	return *left == *right
}

// callDBTime 将毫秒时间戳格式化为 Oracle TO_TIMESTAMP 所需的 UTC 字符串布局。
func callDBTime(ms int64) string { return time.UnixMilli(ms).UTC().Format(chatThreadCursorLayout) }

// callDBID 将已校验过的十进制数字字符串转为 Oracle 绑定用的 int64。
func callDBID(id string) int64 {
	n, _ := strconv.ParseInt(id, 10, 64)
	return n
}
