package server

import (
	"strings"
	"testing"
)

func TestChatLegacyVisibilityWithoutWritePermit(t *testing.T) {
	view := chatThreadViewer{id: 42, cfg: chatThreadConfig{effectiveJoinVerified: true, messageOffset: "+08:00", membershipOffset: "+00:00"}}
	for _, sql := range []string{chatMessagePageSQL, chatMessageByIDSQL} {
		if got := chatThreadLegacyMessageSQL(sql, false, view); got != sql {
			t.Fatal("legacy schema received thread columns")
		}
		got := chatThreadLegacyMessageSQL(sql, true, view)
		for _, fragment := range []string{
			"m.thread_root_id IS NULL OR EXISTS",
			"vr.message_id=m.thread_root_id",
			":thread_viewer", "tb.target_user_id=vr.author_id", "FROM_TZ(tm.joined_at,:thread_membership_offset)",
			"vr.group_id=m.group_id",
			"vr.thread_root_id IS NULL",
			"vr.is_deleted=0",
			"vr.message_id=rm.thread_root_id",
			"vr.channel_id=rm.channel_id",
			"cr.thread_root_id=m.message_id",
		} {
			if !strings.Contains(got, fragment) {
				t.Fatalf("missing %q from legacy projection", fragment)
			}
		}
	}
	ordinary := chatThreadLegacyMessageSQL(chatMessageByIDSQL, true, chatThreadViewer{id: 42})
	if strings.Contains(ordinary, ":thread_viewer") || !strings.Contains(ordinary, "AND (m.thread_root_id IS NULL AND NOT EXISTS") ||
		!strings.Contains(ordinary, "AND (rm.thread_root_id IS NULL AND NOT EXISTS") {
		t.Fatal("missing provenance changed ordinary compatibility or reopened thread reads")
	}
	summary := chatThreadLegacyChannelSQL(chatChannelByIDSQL, true, view)
	if !strings.Contains(summary, "vr.message_id=m.thread_root_id") ||
		!strings.Contains(summary, "vr.message_id=ml.thread_root_id") ||
		!strings.Contains(chatDeleteThreadSummarySQL, "tr.message_id=m.thread_root_id") {
		t.Fatal("missing message visibility in summary or recount")
	}
}
