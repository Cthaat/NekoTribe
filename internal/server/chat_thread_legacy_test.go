package server

import (
	"strings"
	"testing"
)

func TestChatLegacyVisibilityWithoutWritePermit(t *testing.T) {
	for _, sql := range []string{chatMessagePageSQL, chatMessageByIDSQL} {
		if got := chatThreadLegacyMessageSQL(sql, false); got != sql {
			t.Fatal("legacy schema received thread columns")
		}
		got := chatThreadLegacyMessageSQL(sql, true)
		for _, fragment := range []string{
			"m.thread_root_id IS NULL OR EXISTS",
			"tr.message_id=m.thread_root_id",
			"tr.group_id=m.group_id",
			"tr.thread_root_id IS NULL",
			"tr.is_deleted=0",
			"tr.message_id=rm.thread_root_id",
			"tr.channel_id=rm.channel_id",
			"cr.thread_root_id=m.message_id",
		} {
			if !strings.Contains(got, fragment) {
				t.Fatalf("missing %q from legacy projection", fragment)
			}
		}
	}
	summary := chatThreadLegacyChannelSQL(chatChannelByIDSQL, true)
	if !strings.Contains(summary, "tr.message_id=m.thread_root_id") ||
		!strings.Contains(summary, "tr.message_id=ml.thread_root_id") ||
		!strings.Contains(chatDeleteThreadSummarySQL, "tr.message_id=m.thread_root_id") {
		t.Fatal("missing message visibility in summary or recount")
	}
}
