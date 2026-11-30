package server

import (
	"context"
	"database/sql"
	"strings"
)

type chatThreadContextKey struct{}

type chatThreadViewer struct {
	id  int64
	cfg chatThreadConfig
}

func threadViewer(ctx context.Context, viewer int64) chatThreadViewer {
	cfg, _ := ctx.Value(chatThreadContextKey{}).(chatThreadConfig)
	return chatThreadViewer{id: viewer, cfg: cfg}
}

func (v chatThreadViewer) proven() bool {
	return v.cfg.effectiveJoinVerified && validChatThreadOffset(v.cfg.messageOffset) && validChatThreadOffset(v.cfg.membershipOffset)
}

func (v chatThreadViewer) binds(query string, args ...any) []any {
	if !strings.Contains(query, ":thread_viewer") {
		return args
	}
	return append(args, sql.Named("thread_viewer", v.id), sql.Named("thread_message_offset", v.cfg.messageOffset),
		sql.Named("thread_membership_offset", v.cfg.membershipOffset))
}

func ordinaryChatRow(a string) string {
	return `(` + a + `.thread_root_id IS NULL AND NOT EXISTS (
 SELECT 1 FROM n_chat_messages ch WHERE ch.thread_root_id=` + a + `.message_id
 AND ch.channel_id=` + a + `.channel_id AND ch.group_id=` + a + `.group_id))`
}

func (v chatThreadViewer) eligible(a string) string {
	if !v.proven() {
		return "1=0"
	}
	return `EXISTS (SELECT 1 FROM n_chat_channels tc
 JOIN n_groups tg ON tg.group_id=tc.group_id AND tg.is_active=1 AND tg.is_deleted=0
 JOIN n_group_members tm ON tm.group_id=tc.group_id AND tm.user_id=:thread_viewer
 JOIN n_users tu ON tu.user_id=tm.user_id AND tu.is_active=1 AND tu.status='active'
 WHERE tc.channel_id=` + a + `.channel_id AND tc.group_id=` + a + `.group_id AND tc.is_deleted=0
 AND tm.status IN ('active','muted') AND (tc.is_private=0 OR tm.role IN ('owner','admin','moderator'))
 AND SYS_EXTRACT_UTC(FROM_TZ(` + a + `.created_at,:thread_message_offset)) >= SYS_EXTRACT_UTC(FROM_TZ(tm.joined_at,:thread_membership_offset))
 AND EXISTS (SELECT 1 FROM v_user_profile_public pa WHERE pa.user_id=` + a + `.author_id)
 AND NOT EXISTS (SELECT 1 FROM n_user_blocks tb
 WHERE (tb.user_id=:thread_viewer AND tb.target_user_id=` + a + `.author_id)
 OR (tb.target_user_id=:thread_viewer AND tb.user_id=` + a + `.author_id)))`
}

func (v chatThreadViewer) withRoot(a string) string {
	return v.eligible(a) + ` AND (` + a + `.thread_root_id IS NULL OR EXISTS (
 SELECT 1 FROM n_chat_messages vr WHERE vr.message_id=` + a + `.thread_root_id
 AND vr.channel_id=` + a + `.channel_id AND vr.group_id=` + a + `.group_id AND vr.is_deleted=0
 AND vr.thread_root_id IS NULL AND ` + v.eligible("vr") + `))`
}

func (v chatThreadViewer) guard(a string) string {
	if !v.proven() {
		return " AND " + ordinaryChatRow(a)
	}
	return " AND (" + ordinaryChatRow(a) + " OR (" + v.withRoot(a) + "))"
}

func (v chatThreadViewer) quote(a string) string {
	if !v.proven() {
		return " AND " + ordinaryChatRow(a)
	}
	return " AND (" + v.withRoot(a) + ")"
}
