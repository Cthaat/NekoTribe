package server

import (
	"testing"
	"time"
)

func TestCommunityAlertPolicy(t *testing.T) {
	p := defaultNotificationPrefsGo(9)
	now := time.Date(2026, 7, 1, 12, 30, 0, 0, time.UTC)
	for kind, channel := range map[string]*bool{
		"mention": &p.Mentions, "like": &p.Likes, "comment": &p.Replies, "reply": &p.Replies,
		"follow": &p.Follows, "direct_message": &p.DirectMessages, "group_post": &p.GroupEvents,
		"group_invite": &p.GroupEvents, "group_comment": &p.GroupEvents,
	} {
		if !isCommunityAlert(kind) || !allowsCommunityAlert(kind, p, now) {
			t.Fatal(kind)
		}
		*channel = false
		if allowsCommunityAlert(kind, p, now) {
			t.Fatal(kind)
		}
		*channel = true
	}
	p.PushEnabled = false
	if isCommunityAlert("login_alert") || allowsCommunityAlert("retweet", p, now) {
		t.Fatal("wrong scope")
	}
	p.PushEnabled, p.QuietHoursEnabled = true, true
	p.Timezone, p.QuietStart, p.QuietEnd = "America/New_York", "08:00", "09:00"
	if allowsCommunityAlert("like", p, now) || !allowsCommunityAlert("like", p, now.AddDate(0, -6, 0)) ||
		allowsCommunityAlert("like", p, now.Add(-30*time.Minute)) || !allowsCommunityAlert("like", p, now.Add(30*time.Minute)) {
		t.Fatal("local DST window must include start and exclude end")
	}
	p.Timezone = "Local"
	if allowsCommunityAlert("like", p, now) {
		t.Fatal("invalid time zone bypassed mute")
	}
}
