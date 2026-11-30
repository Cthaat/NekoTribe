package server

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestR3ForwardReservationRejectsBeforeChannelWrites(t *testing.T) {
	for _, raw := range []string{`{"content":"draft","forward_from_message_id":9}`, `{"content":"draft","forward_from_message_id":null}`} {
		r := httptest.NewRequest("POST", "/api/v2/chat/channels/2/messages", strings.NewReader(raw))
		if _, failure := parseChatSend(r, true); failure != reservedChatForward {
			t.Fatal(failure)
		}
		r = httptest.NewRequest("POST", "/api/v2/chat/channels/2/messages", strings.NewReader(raw))
		if _, failure := parseChatSend(r, false); failure != "" {
			t.Fatal(failure)
		}
	}
}

func TestCallHistoryTerminalWireRejectsExtraStateAndLossyIdentity(t *testing.T) {
	raw := `{"call_id":"e69d4567-e89b-42d3-a456-426614174000","conversation_id":"9007199254740991","caller_id":"42","callee_id":"19","mode":"voice","outcome":"missed","invited_at":1795950000000,"answered_at":null,"ended_at":1795950030000}`
	fact, ok := decodeCallTerminal(raw)
	if !ok || fact.Conversation != "9007199254740991" || fact.Ended != 1795950030000 || fact.Answered != nil {
		t.Fatal("valid fact was lost")
	}
	for _, bad := range []string{
		strings.Replace(raw, `"missed"`, `"completed"`, 1),
		strings.Replace(raw, `"42"`, `42`, 1),
		strings.Replace(raw, `"answered_at":null`, `"answered_at":null,"connection":"redacted"`, 1),
		strings.Replace(raw, `"answered_at":null`, `"answered_at":null,"answered_at":null`, 1),
		raw + `{}`,
	} {
		if _, ok := decodeCallTerminal(bad); ok {
			t.Fatal("invalid fact accepted")
		}
	}
}

func TestChatGlobalSearchR2MicrosecondsAreNeverTruncated(t *testing.T) {
	for input, want := range map[string]string{
		"2026-11-29T08:00:00.123456+08:00":  "2026-11-29T00:00:00.123456Z",
		"2026-11-29T08:00:00+08:00":         "2026-11-29T00:00:00.000000Z",
		"2026-11-29T08:00:00.1234567+08:00": "",
		"2026-02-29T08:00:00Z":              "",
	} {
		if got := normalizeChatGlobalSearchBound(input); got != want {
			t.Fatal(input, got, want)
		}
	}
	q, ok := parseChatGlobalSearch("q=a&start_at=2026-11-29T00:00:00.123456Z&end_at=2026-11-29T00:00:00.123457Z")
	if !ok || q.filter.start == q.filter.end {
		t.Fatal("distinct microsecond bounds collapsed")
	}
}
