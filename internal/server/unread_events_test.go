package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"strings"
	"testing"
)

type unreadHintRecorder []int64

func (h *unreadHintRecorder) publishUnread(_ context.Context, ids ...int64) error {
	*h = append(*h, ids...)
	return nil
}

func TestUnreadChannelRecipientBind(t *testing.T) {
	state := &driverState{queryRows: map[string]driver.Value{unreadChannelRecipients: int64(42)}}
	db := sql.OpenDB(testConnector{state})
	defer db.Close()
	var delivered unreadHintRecorder
	ctx := context.WithValue(context.Background(), unreadPublisherKey{}, unreadChanges{publisher: &delivered})
	OracleSessions{db}.unreadChannelChanged(ctx, 17)
	if len(state.args) != 1 || state.args[0].Name != "channel_id" || state.args[0].Value != int64(17) ||
		!strings.Contains(state.sql, "c.channel_id=:"+state.args[0].Name+" ") {
		t.Fatal("channel recipients query and named argument disagree")
	}
	if len(delivered) != 1 || delivered[0] != 42 {
		t.Fatal("channel recipient missed owner hint")
	}
}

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
