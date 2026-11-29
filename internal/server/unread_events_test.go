package server

import "testing"

func TestUnreadHintScopeAndWire(t *testing.T) {
	const own = "ws:user:42"
	valid := []byte(`{"type":"unread_summary_invalidated","data":{"server_id":"go-1"},"timestamp":42}`)
	if !socketEventMatchesChannel(own, own, valid) {
		t.Fatal("owner channel rejected")
	}
	for _, other := range []string{"ws:user:9", "ws:presence", "ws:chat:7"} {
		if socketEventMatchesChannel(other, own, valid) {
			t.Fatal("accepted foreign channel", other)
		}
	}
	for _, bad := range []string{
		`{"type":"unread_summary_invalidated","data":{"server_id":"go-1","user_id":42},"timestamp":42}`,
		`{"type":"unread_summary_invalidated","room":null,"data":{"server_id":"go-1"},"timestamp":42}`,
		`{"type":"unread_summary_invalidated","data":{"server_id":""},"timestamp":42}`,
		`{"type":"unread_summary_invalidated","data":{"server_id":"a","server_id":"b"},"timestamp":42}`,
		`{"type":"unread_summary_invalidated","data":{"server_id":"a"},"timestamp":-1}`,
	} {
		if socketEventMatchesChannel(own, own, []byte(bad)) {
			t.Fatal("accepted invalid hint", bad)
		}
	}
}
