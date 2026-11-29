package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"time"
)

const unreadHint = "unread_summary_invalidated"

func validUnreadHint(kind string, body []byte) bool {
	if kind != unreadHint {
		return false
	}
	data := strictSocketSignalData(body, "type", "data", "timestamp")
	var id string
	return len(data) == 1 && json.Unmarshal(data["server_id"], &id) == nil && id != ""
}

type unreadPublisher interface {
	publishUnread(context.Context, ...int64) error
}

func (h *LocalPresenceEvents) publishUnread(ctx context.Context, users ...int64) error {
	return h.publishUserRealtime(ctx, unreadHint, map[string]any{"server_id": h.serverID}, users...)
}

type unreadPublisherKey struct{}
type unreadChanges struct {
	publisher unreadPublisher
	policy    func() (string, error)
}

func withUnreadPublisher(ctx context.Context, config RefreshConfig) context.Context {
	p, ok := config.DirectEvents.(unreadPublisher)
	if !config.unreadSummary || !ok {
		return ctx
	}
	return context.WithValue(ctx, unreadPublisherKey{}, unreadChanges{p, config.unreadPolicy})
}

// Call only after the transaction that changed the counters has committed.
// A disconnected writer must not cancel delivery to the owner's other devices.
func unreadCommitted(ctx context.Context, users ...int64) {
	hooks, ok := ctx.Value(unreadPublisherKey{}).(unreadChanges)
	if !ok || len(users) == 0 {
		return
	}
	delivery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	if err := hooks.publisher.publishUnread(delivery, users...); err != nil {
		log.Print("unread summary hint unavailable")
	}
}

const unreadChannelRecipients = `SELECT gm.user_id FROM n_chat_channels c
 JOIN n_groups g ON g.group_id=c.group_id AND g.is_active=1 AND g.is_deleted=0
 JOIN n_group_members gm ON gm.group_id=g.group_id AND gm.status IN ('active','muted')
 WHERE c.channel_id=:channel_id AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))`

const unreadGroupMembers = `SELECT user_id FROM n_group_members WHERE group_id=:group_id AND status IN ('active','muted')`
const unreadDissolvedGroup = unreadGroupMembers + ` UNION SELECT invitee_id FROM n_group_invites
 WHERE group_id=:group_id AND invitee_id IS NOT NULL AND status='pending'
 AND (expires_at IS NULL OR expires_at>=CAST(SYSTIMESTAMP AS TIMESTAMP(9))) AND (max_uses IS NULL OR NVL(used_count,0)<max_uses)`
const unreadModerators = `SELECT DISTINCT u.user_id FROM n_users u
 JOIN JSON_TABLE(:admins,'$[*]' COLUMNS(account VARCHAR2(4000) PATH '$')) a
 ON (LOWER(u.username)=a.account OR LOWER(u.email)=a.account) WHERE u.is_active=1 AND u.status='active'`

func (s OracleSessions) unreadChannelChanged(ctx context.Context, channel int64) {
	s.unreadAudience(ctx, unreadChannelRecipients, sql.Named("channel_id", channel))
}

// These queries choose server-side recipients, including members who are not
// subscribed to a room. Keep both the recipient buffer and delivery time bounded.
func (s OracleSessions) unreadAudience(ctx context.Context, query string, bind sql.NamedArg) {
	hooks, ok := ctx.Value(unreadPublisherKey{}).(unreadChanges)
	if !ok {
		return
	}
	delivery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	rows, err := s.DB.QueryContext(delivery, query, bind)
	if err != nil {
		log.Print("unread summary recipients unavailable")
		return
	}
	defer rows.Close()
	users := make([]int64, 0, 64)
	for rows.Next() {
		var id int64
		if rows.Scan(&id) != nil {
			log.Print("unread summary recipient unavailable")
			return
		}
		users = append(users, id)
		if len(users) == cap(users) {
			if hooks.publisher.publishUnread(delivery, users...) != nil {
				log.Print("unread summary hint unavailable")
				return
			}
			users = users[:0]
		}
	}
	if rows.Err() != nil {
		log.Print("unread summary recipients incomplete")
	}
	if len(users) > 0 && hooks.publisher.publishUnread(delivery, users...) != nil {
		log.Print("unread summary hint unavailable")
	}
}

func (s OracleSessions) unreadModerationCommitted(ctx context.Context) {
	hooks, ok := ctx.Value(unreadPublisherKey{}).(unreadChanges)
	if !ok {
		return
	}
	if hooks.policy == nil {
		return
	}
	accounts, err := hooks.policy()
	if err != nil {
		return
	}
	admins, err := unreadAdminJSON(accounts)
	if err == nil {
		s.unreadAudience(ctx, unreadModerators, sql.Named("admins", admins))
	}
}
