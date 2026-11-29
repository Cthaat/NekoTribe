package server

import (
	"encoding/json"
	"io"
	"strconv"
	"strings"
	"time"
)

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
	if _, err = d.Token(); err != nil {
		return fact, false
	}
	if _, err = d.Token(); err != io.EOF {
		return fact, false
	}
	return fact, len(seen) == 9 && fact.valid()
}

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

func (f callTerminal) same(other callTerminal) bool {
	return f.ID == other.ID && f.Conversation == other.Conversation && f.Caller == other.Caller &&
		f.Callee == other.Callee && f.Mode == other.Mode && f.Outcome == other.Outcome &&
		f.Invited == other.Invited && f.Ended == other.Ended && sameCallAnswer(f.Answered, other.Answered)
}

func sameCallAnswer(left, right *int64) bool {
	if left == nil || right == nil {
		return left == right
	}
	return *left == *right
}

func callDBTime(ms int64) string { return time.UnixMilli(ms).UTC().Format(chatThreadCursorLayout) }

func callDBID(id string) int64 {
	n, _ := strconv.ParseInt(id, 10, 64)
	return n
}
