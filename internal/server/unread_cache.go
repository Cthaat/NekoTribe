package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"strings"
	"sync"
	"time"
)

// Only isolated deployments with the explicit cache switch use these proofs.
// An entry belongs to one handler (and Oracle data domain), user and policy.
type unreadProofSource interface {
	unreadSummaryReader
	unreadStartSCN(context.Context) (int64, string, error)
	unreadStillCurrent(context.Context, int64, unreadSummary) (bool, error)
}

type unreadCacheEntry struct {
	viewer int64
	policy [sha256.Size]byte
	scn    int64
	sample unreadSummary
}

type unreadCacheSlot struct {
	sync.Mutex
	generation uint64
	entry      unreadCacheEntry
}

type unreadSampleCache struct {
	source    unreadProofSource
	available func(context.Context) bool
	slots     [256]unreadCacheSlot
}

func newUnreadSampleCache(repository SessionRepository, admission admissionStore) *unreadSampleCache {
	source, ok := repository.(unreadProofSource)
	limiter, redisOK := admission.(*RedisOTPSendLimiter)
	if !ok || !redisOK || limiter == nil || limiter.client == nil {
		return nil
	}
	return &unreadSampleCache{source: source, available: func(ctx context.Context) bool {
		check, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
		defer cancel()
		return limiter.client.Ping(check).Err() == nil
	}}
}

func (c *unreadSampleCache) valid(ctx context.Context, scn int64, sample unreadSummary) bool {
	check, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	valid, err := c.source.unreadStillCurrent(check, scn, sample)
	return err == nil && valid
}

func (c *unreadSampleCache) readUnreadSummary(ctx context.Context, viewer int64, accounts string) (unreadSummary, error) {
	if !c.available(ctx) {
		return c.source.readUnreadSummary(ctx, viewer, accounts)
	}
	key := sha256.Sum256([]byte(accounts))
	slot := &c.slots[uint64(viewer)%uint64(len(c.slots))]
	slot.Lock()
	old := slot.entry
	slot.Unlock()
	if old.scn > 0 && old.viewer == viewer && old.policy == key && c.valid(ctx, old.scn, old.sample) {
		return old.sample, nil
	}
	slot.Lock()
	slot.generation++
	ticket := slot.generation
	slot.entry = unreadCacheEntry{}
	slot.Unlock()

	// Acquire a lower bound before sampling. A commit between these statements
	// can only cause an unnecessary miss. A failed proof never authorizes reuse.
	check, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	scn, domain, scnErr := c.source.unreadStartSCN(check)
	cancel()
	sample, err := c.source.readUnreadSummary(ctx, viewer, accounts)
	if err != nil || scnErr != nil || scn <= 0 || domain == "" || !sample.domain.Valid || sample.domain.String != domain || !c.valid(ctx, scn, sample) {
		return sample, err
	}
	slot.Lock()
	if ticket == slot.generation {
		slot.entry = unreadCacheEntry{viewer: viewer, policy: key, scn: scn, sample: sample}
	}
	slot.Unlock()
	return sample, nil
}

func (s OracleSessions) unreadStartSCN(ctx context.Context) (int64, string, error) {
	var scn int64
	var domain sql.NullString
	err := s.DB.QueryRowContext(ctx, "SELECT DBMS_FLASHBACK.GET_SYSTEM_CHANGE_NUMBER, "+unreadDataDomain+" FROM dual").Scan(&scn, &domain)
	return scn, domain.String, err
}

// Includes the base tables of v_group_invite_details and v_user_profile_public.
// A committed insert/update/delete anywhere in the set conservatively invalidates
// the entry. A writer on another backend need not publish a frame or cache key.
var unreadProofSQL = func() string {
	tables := []string{
		"n_users", "n_user_stats", "n_user_settings", "n_notifications",
		"n_direct_conversations", "n_direct_messages", "n_direct_conversation_reads",
		"n_groups", "n_group_members", "n_chat_channels", "n_chat_messages",
		"n_chat_channel_reads", "n_group_invites", "n_moderation_cases",
	}
	branches := make([]string, 0, len(tables))
	for _, table := range tables {
		branches = append(branches, "SELECT 1 FROM "+table+
			" VERSIONS BETWEEN SCN :start_scn AND MAXVALUE"+
			" WHERE (VERSIONS_STARTSCN > :start_scn OR VERSIONS_ENDSCN > :start_scn) AND ROWNUM=1")
	}
	// Row versions do not cover a changed view definition or its SELECT grants.
	// Recheck the two view-derived counts and their earliest expiry as the viewer.
	return unreadViewerSQL + ", " + unreadInvitationsSQL + `,
	bounds AS (SELECT TO_TIMESTAMP(:sampled,'YYYY-MM-DD"T"HH24:MI:SS.FF9"Z"') AS origin,
	 TO_TIMESTAMP(:expiry,'YYYY-MM-DD"T"HH24:MI:SS.FF9') AS expiry FROM dual)
	SELECT CASE WHEN v.data_domain=:domain AND SYS_EXTRACT_UTC(v.sampled)>=b.origin
	 AND SYS_EXTRACT_UTC(v.sampled)<b.origin+INTERVAL '5' SECOND
	 AND (b.expiry IS NULL OR CAST(v.sampled AS TIMESTAMP(9))<=b.expiry)
	 AND (inv.next_expiry=b.expiry OR (inv.next_expiry IS NULL AND b.expiry IS NULL))
	 AND inv.pending=:pending AND ` + unreadDirectCountSQL + `=:dm
	 AND NOT EXISTS (SELECT 1 FROM (` + strings.Join(branches, " UNION ALL ") + `))
	 THEN 1 ELSE 0 END FROM viewer v CROSS JOIN bounds b CROSS JOIN invitations inv`
}()

func (s OracleSessions) unreadStillCurrent(ctx context.Context, scn int64, sample unreadSummary) (bool, error) {
	var valid int
	err := s.DB.QueryRowContext(ctx, unreadProofSQL, sql.Named("start_scn", scn),
		sql.Named("viewer", sample.viewer), sql.Named("domain", sample.domain),
		sql.Named("pending", sample.Invitations), sql.Named("dm", sample.Direct),
		sql.Named("sampled", sample.sampledUTC), sql.Named("expiry", sample.nextExpiry)).Scan(&valid)
	return valid == 1, err
}
