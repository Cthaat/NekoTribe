// 本文件实现定时发布帖子草稿的后台周期清扫器。
// 每次按契约周期拉取有界数量的到期草稿，逐条在独立事务中加锁发布，
// 利用 Oracle 保存点将确定性业务失败落库为 failed 状态，临时性故障则回滚待后续重试。
package server

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"time"
)

// Oracle 保存点语句：在单条到期草稿发布失败时撤销已产生的帖子写入，同时保留事务以记录失败原因。
const (
	postDraftSavepoint = "SAVEPOINT post_draft_publish"
	postDraftRollback  = "ROLLBACK TO SAVEPOINT post_draft_publish"
)

// RunPostDraftSweep processes a bounded batch of due drafts on each tick.
// RunPostDraftSweep 按契约配置的间隔循环调度到期草稿清扫，每轮限时 25 秒，直至上下文取消。
func (s OracleSessions) RunPostDraftSweep(ctx context.Context, config RefreshConfig) {
	ticker := time.NewTicker(time.Duration(postDrafts.SweepInterval) * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			batch, cancel := context.WithTimeout(ctx, 25*time.Second)
			err := s.sweepPostDrafts(batch, config)
			cancel()
			// Schema 未部署或进程正在关闭时静默忽略，避免刷屏告警。
			if err != nil && !errors.Is(err, errPostDraftUnavailable) && ctx.Err() == nil {
				log.Print("post draft sweep incomplete")
			}
		}
	}
}

// sweepPostDrafts 注入未读数发布器后执行单批草稿发布，并在批量事务全部落盘后逐条派发新帖通知。
func (s OracleSessions) sweepPostDrafts(ctx context.Context, config RefreshConfig) error {
	ctx = withUnreadPublisher(ctx, config)
	results, err := s.publishPostDraftBatch(ctx, config.Storage)
	for _, published := range results {
		s.notifyDraftPublication(ctx, config, published)
	}
	return err
}

// publishPostDraftBatch 在单个数据库连接上先检索到期候选 ID，再逐条独立提交事务。
// 单条草稿出错不会阻塞同批次其他草稿处理，仅记录最后一次错误供上层感知批次未完全成功。
func (s OracleSessions) publishPostDraftBatch(ctx context.Context, storage StorageURLPolicy) ([]postDraftResult, error) {
	conn, err := s.postDraftConnection(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	ids, err := postDraftCandidates(ctx, conn)
	if err != nil {
		return nil, err
	}
	var results []postDraftResult
	var failed error
	for _, id := range ids {
		if ctx.Err() != nil {
			return results, ctx.Err()
		}
		result, err := postDraftTx(ctx, conn, func(tx *sql.Tx) (postDraftResult, error) {
			return publishDuePostDraft(ctx, tx, id, storage)
		})
		if err != nil {
			failed = err
		} else if result.newPostID != 0 {
			results = append(results, result)
		}
	}
	return results, failed
}

// postDraftCandidates 查询当前已到期的草稿 ID 列表，并在应用层按 SweepBatch 上限与合法 ID 范围截断。
func postDraftCandidates(ctx context.Context, conn *sql.Conn) ([]int64, error) {
	rows, err := conn.QueryContext(ctx, postDrafts.SQL["candidates"])
	if err != nil {
		return nil, errSessionStore
	}
	defer rows.Close()
	ids := make([]int64, 0, postDrafts.SweepBatch)
	for len(ids) < postDrafts.SweepBatch && rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil || id < 1 || id > maxSocketID {
			return nil, errSessionStore
		}
		ids = append(ids, id)
	}
	if rows.Err() != nil || rows.Close() != nil {
		return nil, errSessionStore
	}
	return ids, nil
}

// publishDuePostDraft 尝试锁定并发布单条到期草稿：
// 若已被并发发布/取消则跳过；遇到 400/403/404/422 确定性业务错误时回滚至保存点并将草稿标为 failed，
// 其余 5xx/存储异常直接透传，由外层回滚事务留待下轮清扫重试。
func publishDuePostDraft(ctx context.Context, tx *sql.Tx, id int64, storage StorageURLPolicy) (postDraftResult, error) {
	draft, err := scanPostDraft(tx.QueryRowContext(ctx, postDrafts.SQL["lock_due"], sql.Named("draft_id", id)))
	if errors.Is(err, errPostDraftMissing) {
		// 已被其他实例处理、手动发布或取消定时，视为正常跳过。
		return postDraftResult{}, nil
	}
	if err != nil {
		return postDraftResult{}, err
	}
	// 建立保存点，确保 publishPostDraft 部分写表后出错可安全回退到发布前状态。
	if _, err := tx.ExecContext(ctx, postDraftSavepoint); err != nil {
		return postDraftResult{}, errSessionStore
	}
	result, err := publishPostDraft(ctx, tx, draft, storage)
	if err == nil {
		return result, nil
	}
	// 按 HTTP 失败码区分永久性业务失败与临时性系统故障。
	var reason string
	switch postDraftFailure(err).status {
	case 400:
		reason = "content_unavailable"
	case 403, 404, 422:
		reason = "permission_denied"
	default:
		return postDraftResult{}, err
	}
	if _, err := tx.ExecContext(ctx, postDraftRollback); err != nil {
		return postDraftResult{}, errSessionStore
	}
	err = writeOneChatRow(ctx, tx, postDrafts.SQL["failed"], sql.Named("draft_id", id), sql.Named("owner_id", draft.owner),
		sql.Named("reason", reason))
	return postDraftResult{}, err
}
