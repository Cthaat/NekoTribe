package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type unreadStamp struct {
	scn           int64
	domain, views string
}

type unreadProofResult int

const (
	unreadChanged    unreadProofResult = -1
	unreadUnverified unreadProofResult = 0
	unreadCurrent    unreadProofResult = 1
)

var unreadStages struct {
	cold, hit, commitInvalidated atomic.Uint64
}

// UnreadSummaryStages reports process-local decisions for enabled caches.
// Only a confirmed row-version change counts as commit_invalidated.
func UnreadSummaryStages() map[string]uint64 {
	return map[string]uint64{
		"cold":               unreadStages.cold.Load(),
		"hit":                unreadStages.hit.Load(),
		"commit_invalidated": unreadStages.commitInvalidated.Load(),
	}
}

// Only isolated deployments with the explicit cache switch use these proofs.
// An entry belongs to one handler (and Oracle data domain), user and policy.
type unreadProofSource interface {
	unreadSummaryReader
	unreadStartSCN(context.Context) (unreadStamp, error)
	unreadStillCurrent(context.Context, unreadStamp, unreadSummary) (unreadProofResult, error)
}

type unreadCacheEntry struct {
	viewer int64
	policy [sha256.Size]byte
	stamp  unreadStamp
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

func (c *unreadSampleCache) proof(ctx context.Context, stamp unreadStamp, sample unreadSummary) unreadProofResult {
	check, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	result, err := c.source.unreadStillCurrent(check, stamp, sample)
	if err != nil {
		return unreadUnverified
	}
	return result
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
	result := unreadUnverified
	if old.stamp.scn > 0 && old.viewer == viewer && old.policy == key {
		result = c.proof(ctx, old.stamp, old.sample)
	}
	switch result {
	case unreadCurrent:
		unreadStages.hit.Add(1)
		return old.sample, nil
	case unreadChanged:
		unreadStages.commitInvalidated.Add(1)
	default:
		unreadStages.cold.Add(1)
	}
	slot.Lock()
	slot.generation++
	ticket := slot.generation
	slot.entry = unreadCacheEntry{}
	slot.Unlock()

	// Acquire a lower bound before sampling. A commit between these statements
	// can only cause an unnecessary miss. A failed proof never authorizes reuse.
	check, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	stamp, scnErr := c.source.unreadStartSCN(check)
	cancel()
	sample, err := c.source.readUnreadSummary(ctx, viewer, accounts)
	if err != nil || scnErr != nil || stamp.scn <= 0 || stamp.domain == "" || stamp.views == "" ||
		!sample.domain.Valid || sample.domain.String != stamp.domain || c.proof(ctx, stamp, sample) != unreadCurrent {
		return sample, err
	}
	slot.Lock()
	if ticket == slot.generation {
		slot.entry = unreadCacheEntry{viewer: viewer, policy: key, stamp: stamp, sample: sample}
	}
	slot.Unlock()
	return sample, nil
}

func (s OracleSessions) unreadStartSCN(ctx context.Context) (unreadStamp, error) {
	var stamp unreadStamp
	err := s.DB.QueryRowContext(ctx, unreadStampSQL).Scan(&stamp.scn, &stamp.domain, &stamp.views)
	return stamp, err
}

// Includes the base tables of v_group_invite_details and v_user_profile_public.
// A committed insert/update/delete anywhere in the set conservatively invalidates
// the entry. A writer on another backend need not publish a frame or cache key.
var unreadStampSQL, unreadProofSQL = func() (string, string) {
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
	// Fingerprint complete, locally owned view definitions only. Parse both
	// views under the current grants without scanning their rows. VPD can
	// change visibility independently of the tracked commits, so bypass it.
	objects := strings.ToUpper(strings.Join(tables, "','"))
	views := `SELECT RAWTOHEX(STANDARD_HASH(p.text_vc,'SHA256')) ||
	 RAWTOHEX(STANDARD_HASH(i.text_vc,'SHA256')) AS fingerprint
	 FROM all_views p JOIN all_views i ON i.owner=p.owner
	 WHERE p.owner=SYS_CONTEXT('USERENV','CURRENT_SCHEMA')
	 AND p.view_name='V_USER_PROFILE_PUBLIC' AND i.view_name='V_GROUP_INVITE_DETAILS'
	 AND p.text_length=LENGTHB(p.text_vc) AND i.text_length=LENGTHB(i.text_vc)
	 AND NOT EXISTS (SELECT 1 FROM all_policies WHERE object_owner=p.owner AND enable='YES' AND sel='YES'
	  AND object_name IN ('` + objects + `','V_USER_PROFILE_PUBLIC','V_GROUP_INVITE_DETAILS'))
	 AND NOT EXISTS (SELECT user_id FROM v_user_profile_public WHERE 1=0)
	 AND NOT EXISTS (SELECT invite_id FROM v_group_invite_details WHERE 1=0)`
	stamp := "SELECT DBMS_FLASHBACK.GET_SYSTEM_CHANGE_NUMBER, " + unreadDataDomain + ", fingerprint FROM (" + views + ")"
	proof := unreadViewerSQL + ", definitions AS (" + views + `),
	bounds AS (SELECT TO_TIMESTAMP(:sampled,'YYYY-MM-DD"T"HH24:MI:SS.FF9"Z"') AS origin,
	 TO_TIMESTAMP(:expiry,'YYYY-MM-DD"T"HH24:MI:SS.FF9') AS expiry FROM dual)
	SELECT CASE WHEN v.data_domain=:domain AND SYS_EXTRACT_UTC(v.sampled)>=b.origin
	 AND SYS_EXTRACT_UTC(v.sampled)<b.origin+INTERVAL '5' SECOND
	 AND (b.expiry IS NULL OR CAST(v.sampled AS TIMESTAMP(9))<=b.expiry)
	 AND d.fingerprint=:fingerprint
	 THEN CASE WHEN EXISTS (SELECT 1 FROM (` + strings.Join(branches, " UNION ALL ") + `))
	  THEN -1 ELSE 1 END
	 ELSE 0 END FROM viewer v CROSS JOIN bounds b CROSS JOIN definitions d`
	return stamp, proof
}()

func (s OracleSessions) unreadStillCurrent(ctx context.Context, stamp unreadStamp, sample unreadSummary) (unreadProofResult, error) {
	var valid unreadProofResult
	err := s.DB.QueryRowContext(ctx, unreadProofSQL, sql.Named("start_scn", stamp.scn),
		sql.Named("viewer", sample.viewer), sql.Named("domain", sample.domain),
		sql.Named("fingerprint", stamp.views),
		sql.Named("sampled", sample.sampledUTC), sql.Named("expiry", sample.nextExpiry)).Scan(&valid)
	return valid, err
}
