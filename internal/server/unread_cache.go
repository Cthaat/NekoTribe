// 本文件为未读汇总查询提供带 Oracle SCN 闪回一致性证明的进程内缓存。
// 核心流程：仅当仓储支持 SCN 证明且外部 Redis 限流器可用时启用；命中前通过 Oracle 行版本区间与视图复核验证样本未过期，未命中时先获取起始 SCN 再采样并按 generation 票据写回槽位。
// 关键不变量：任何跨实例写入或证明失败都保守回源，绝不向客户端返回未经证实的陈旧计数。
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
// unreadProofSource 定义支持 Oracle SCN 一致性证明的未读汇总数据源接口，
// 在基础读取之外补充采样前起始 SCN 获取与缓存样本现行性校验能力。
type unreadProofSource interface {
	unreadSummaryReader
	unreadStartSCN(context.Context) (int64, string, error)
	unreadStillCurrent(context.Context, int64, unreadSummary) (bool, error)
}

// unreadCacheEntry 保存单次已验证的未读汇总快照及其归属的查看者、策略哈希与起始 SCN。
type unreadCacheEntry struct {
	viewer int64
	policy [sha256.Size]byte
	scn    int64
	sample unreadSummary
}

// unreadCacheSlot 为哈希分片后的单个缓存槽位，通过互斥锁与单调递增的 generation 票据防止并发回填覆盖更新后的失效状态。
type unreadCacheSlot struct {
	sync.Mutex
	generation uint64
	entry      unreadCacheEntry
}

// unreadSampleCache 维护固定 256 个分片槽位的未读汇总缓存，并通过 available 探针决定是否启用缓存路径。
type unreadSampleCache struct {
	source    unreadProofSource
	available func(context.Context) bool
	slots     [256]unreadCacheSlot
}

// newUnreadSampleCache 在仓储实现 SCN 证明且存在有效 Redis 限流器客户端时构造未读缓存；
// 任一前置条件不满足时返回 nil，使上层自动回退为直连数据库查询。
func newUnreadSampleCache(repository SessionRepository, admission admissionStore) *unreadSampleCache {
	source, ok := repository.(unreadProofSource)
	limiter, redisOK := admission.(*RedisOTPSendLimiter)
	if !ok || !redisOK || limiter == nil || limiter.client == nil {
		return nil
	}
	// 以 100ms 超时的 Redis Ping 作为缓存开关探针，基础设施异常时迅速旁路缓存。
	return &unreadSampleCache{source: source, available: func(ctx context.Context) bool {
		check, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
		defer cancel()
		return limiter.client.Ping(check).Err() == nil
	}}
}

// valid 在 250ms 超时窗口内向数据源核验指定 SCN 下的样本是否仍然有效，校验出错一律按失效处理。
func (c *unreadSampleCache) valid(ctx context.Context, scn int64, sample unreadSummary) bool {
	check, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	valid, err := c.source.unreadStillCurrent(check, scn, sample)
	return err == nil && valid
}

// readUnreadSummary 优先返回通过 SCN 一致性证明的缓存样本；
// 若探针不可用、槽位未命中或证明失败，则先记录下界 SCN 再查询数据库，并在二次校验及票据匹配后写入槽位。
func (c *unreadSampleCache) readUnreadSummary(ctx context.Context, viewer int64, accounts string) (unreadSummary, error) {
	if !c.available(ctx) {
		return c.source.readUnreadSummary(ctx, viewer, accounts)
	}
	// 将动态管理员策略串哈希化，确保权限清单变更后不会复用旧策略对应的缓存条目。
	key := sha256.Sum256([]byte(accounts))
	slot := &c.slots[uint64(viewer)%uint64(len(c.slots))]
	slot.Lock()
	old := slot.entry
	slot.Unlock()
	if old.scn > 0 && old.viewer == viewer && old.policy == key && c.valid(ctx, old.scn, old.sample) {
		return old.sample, nil
	}
	// 失效或未命中时递增 generation 并清空槽位，拿到本次采样的乐观并发票据 ticket。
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
	// 任一环节失败、数据域漂移或提交后二次证明不通过时直接返回采样结果，不写入缓存。
	if err != nil || scnErr != nil || scn <= 0 || domain == "" || !sample.domain.Valid || sample.domain.String != domain || !c.valid(ctx, scn, sample) {
		return sample, err
	}
	// 仅在期间无其他请求推进 generation 时回填缓存，避免慢查询覆盖新写入或新失效状态。
	slot.Lock()
	if ticket == slot.generation {
		slot.entry = unreadCacheEntry{viewer: viewer, policy: key, scn: scn, sample: sample}
	}
	slot.Unlock()
	return sample, nil
}

// unreadStartSCN 查询 Oracle 当前系统变更号（SCN）与数据域指纹，作为后续闪回行版本检测的下界。
func (s OracleSessions) unreadStartSCN(ctx context.Context) (int64, string, error) {
	var scn int64
	var domain sql.NullString
	err := s.DB.QueryRowContext(ctx, "SELECT DBMS_FLASHBACK.GET_SYSTEM_CHANGE_NUMBER, "+unreadDataDomain+" FROM dual").Scan(&scn, &domain)
	return scn, domain.String, err
}

// Includes the base tables of v_group_invite_details and v_user_profile_public.
// A committed insert/update/delete anywhere in the set conservatively invalidates
// the entry. A writer on another backend need not publish a frame or cache key.
// unreadProofSQL 在初始化时拼接全部 14 张相关基表的闪回版本检查及视图计数复核语句，
// 用于证明自 start_scn 以来未发生影响未读汇总的数据变更，且缓存仍处于 5 秒窗口与邀请过期边界内。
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

// unreadStillCurrent 执行 unreadProofSQL 校验指定 SCN 与缓存样本在当前数据库快照下是否依然有效。
func (s OracleSessions) unreadStillCurrent(ctx context.Context, scn int64, sample unreadSummary) (bool, error) {
	var valid int
	err := s.DB.QueryRowContext(ctx, unreadProofSQL, sql.Named("start_scn", scn),
		sql.Named("viewer", sample.viewer), sql.Named("domain", sample.domain),
		sql.Named("pending", sample.Invitations), sql.Named("dm", sample.Direct),
		sql.Named("sampled", sample.sampledUTC), sql.Named("expiry", sample.nextExpiry)).Scan(&valid)
	return valid == 1, err
}
