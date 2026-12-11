package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestChatThreadSendExactIDAndForwardReservation(t *testing.T) {
	makeRequest := func(root string) *http.Request {
		return httptest.NewRequest("POST", "/api/v2/chat/channels/7/messages", strings.NewReader(`{"content":"draft","thread_root_id":`+root+`}`))
	}
	input, failure := parseChatSend(makeRequest("9007199254740991"), true)
	if failure != "" || input.threadRoot == nil || *input.threadRoot != maxSocketID {
		t.Fatal(input.threadRoot, failure)
	}
	for _, root := range []string{"0", "-1", "null", `"9"`, "9007199254740991.1", "9007199254740992"} {
		if _, failure := parseChatSend(makeRequest(root), true); failure != invalidChatThreadRoot {
			t.Fatal(root, failure)
		}
	}
	if input, failure := parseChatSend(makeRequest("12"), false); failure != "" || input.threadRoot != nil {
		t.Fatal("legacy send changed", input.threadRoot, failure)
	}
	raw := `{"thread_root_id":9,"content":"draft","forward_from_message_id":null}`
	req := httptest.NewRequest("POST", "/api/v2/chat/channels/7/messages", strings.NewReader(raw))
	if _, failure := parseChatSend(req, true); failure != reservedChatForward {
		t.Fatal(failure)
	}
}

func TestChatThreadSendLocksRootAndQuoteBeforeMutation(t *testing.T) {
	for _, tc := range []struct {
		name    string
		targets map[int64]driver.Value
		quote   int64
		want    []int64
		err     error
	}{
		{"root quote", map[int64]driver.Value{8: nil}, 8, []int64{8}, nil},
		{"same thread", map[int64]driver.Value{8: nil, 9: int64(8)}, 9, []int64{8, 9}, nil},
		{"missing or hidden root", map[int64]driver.Value{}, 9, []int64{8}, errChatThreadMissing},
		{"child is not a root", map[int64]driver.Value{8: int64(5)}, 9, []int64{8}, errChatThreadMissing},
		{"foreign thread", map[int64]driver.Value{8: nil, 9: int64(7)}, 9, []int64{8, 9}, errChatThreadMissing},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := &chatChannelConnector{locked: true, threadTargets: tc.targets}
			db := sql.OpenDB(fixture)
			defer db.Close()
			ctx := context.Background()
			tx, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			root := int64(8)
			err = lockChatThreadTargets(ctx, tx, chatSendInput{threadRoot: &root, reply: &tc.quote,
				thread: chatThreadConfig{messageOffset: "+08:00", membershipOffset: "+00:00"}}, 42, 7, 6)
			if !errors.Is(err, tc.err) || !slices.Equal(fixture.threadLocks, tc.want) || fixture.writes != 0 {
				t.Fatal(err, fixture.threadLocks, fixture.writes)
			}
		})
	}
}
