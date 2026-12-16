// 本文件提供帖子编辑历史的后台过期清扫任务（90 天留存期）以及合规审批后的帖子正文与历史彻底擦除功能。
// 清扫任务按每批 256 行分批删除以避免长事务锁表；擦除流程支持 CLI 与事务内两种调用形态。
package server

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"time"
)

// purgePostRevisionsSQL 按归档时间升序分批清理最多 256 条超出 90 天留存期的修订记录，
// 外层再次校验过期条件以防止并发窗口中误删边界行。
const purgePostRevisionsSQL = `DELETE FROM n_post_revisions
WHERE ROWID IN (
 SELECT rid FROM (
  SELECT ROWID AS rid FROM n_post_revisions WHERE archived_at<=` + revisionUTC + "-" + revisionExpired + `
  ORDER BY archived_at,post_id,revision_no
 ) WHERE ROWNUM<=256
) AND archived_at<=` + revisionUTC + "-" + revisionExpired

// RunPostRevisionSweep 在启用编辑历史特性时每分钟调度一次过期修订清扫，单轮超时限制为 20 秒。
func (s OracleSessions) RunPostRevisionSweep(ctx context.Context, cfg RefreshConfig) {
	if !cfg.postRevisions.enabled {
		return
	}
	// 将修订配置与书签目录注入后台上下文，供 readyPostRevisions 进行 Schema 校验。
	ctx = context.WithValue(ctx, postRevisionsContext{}, cfg.postRevisions)
	if cfg.bookmarkCatalog != nil {
		ctx = context.WithValue(ctx, bookmarkCatalogContext{}, cfg.bookmarkCatalog)
	}
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			batch, cancel := context.WithTimeout(ctx, 20*time.Second)
			err := s.purgePostRevisions(batch, cfg.postRevisions)
			cancel()
			if err != nil && !errors.Is(err, errPostRevisionsUnavailable) && ctx.Err() == nil {
				log.Print("post revisions sweep incomplete")
			}
		}
	}
}

// purgePostRevisions 在独立事务中先校验修订表 Schema 就绪，再执行单批过期修订删除。
func (s OracleSessions) purgePostRevisions(ctx context.Context, cfg postRevisionsConfig) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return errSessionStore
	}
	defer tx.Rollback()
	if err := readyPostRevisions(ctx, tx, cfg); err != nil {
		return err
	}
	if _, err := postTxExecute(ctx, tx, purgePostRevisionsSQL); err != nil {
		return err
	}
	if tx.Commit() != nil {
		return errSessionStore
	}
	return nil
}

// RunApprovedPostErasure is the local entry for an already-approved operator
// request. It uses the existing authorized Oracle environment.
// RunApprovedPostErasure 解析运维命令 `--erase-approved-post ID`，建立 Oracle 连接并在事务中完成内容擦除。
func RunApprovedPostErasure(ctx context.Context, args []string, lookup func(string) (string, bool)) (int64, error) {
	if len(args) != 2 || args[0] != "--erase-approved-post" {
		return 0, errors.New("usage: nekotribe-go post-revisions --erase-approved-post ID")
	}
	id, ok := bookmarkID(args[1])
	if !ok {
		return 0, errors.New("invalid post ID")
	}
	cfg, err := LoadConfig(lookup)
	if err != nil {
		return 0, err
	}
	db, err := OpenOracle(cfg)
	if err != nil {
		return 0, errSessionStore
	}
	defer CloseOracle(db)
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, errSessionStore
	}
	defer tx.Rollback()
	if err := EraseApprovedPostBody(ctx, tx, cfg.Refresh, id); err != nil {
		return 0, err
	}
	if tx.Commit() != nil {
		return 0, errSessionStore
	}
	return id, nil
}

// EraseApprovedPostBody is for an already-authorized management transaction.
// Its caller owns authorization and the commit. The post lock serializes it
// with ordinary edits, and the revision counter survives the erasure.
// EraseApprovedPostBody 在调用方事务中对目标普通帖加行锁后依次清除长文附件、置空正文并删除全部历史修订；
// 故意保留 post_revision_seq 计数器递增轨迹，确保擦除后如再产生版本不会复用历史修订号。
func EraseApprovedPostBody(ctx context.Context, tx *sql.Tx, config RefreshConfig, id int64) error {
	// 管理擦除流程强制按启用态校验修订表契约，即使在线读接口关闭也不漏删历史记录。
	cfg := config.postRevisions
	cfg.enabled = true
	ctx = context.WithValue(ctx, postRevisionsContext{}, cfg)
	if config.bookmarkCatalog != nil {
		ctx = context.WithValue(ctx, bookmarkCatalogContext{}, config.bookmarkCatalog)
	}
	var found int64
	post := sql.Named("post_id", id)
	// 先通过 FOR UPDATE 锁住帖子主行，与并发普通编辑严格串行化。
	err := tx.QueryRowContext(ctx, `SELECT post_id FROM n_posts WHERE post_id=:post_id AND post_type='post' FOR UPDATE`, post).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return errPostReferenceUnavailable
	}
	if err != nil {
		return errSessionStore
	}
	if err := readyPostRevisions(ctx, tx, cfg); err != nil {
		return err
	}
	hasMarkdown, err := postRevisionMarkdownTable(ctx, tx)
	if err != nil {
		return err
	}
	if hasMarkdown {
		removed, err := postTxExecute(ctx, tx, postMarkdown.SQL["remove"], post)
		if err != nil || removed < 0 || removed > 1 {
			return errPostRevisionsUnavailable
		}
	}
	if err := writeOneChatRow(ctx, tx, `UPDATE n_posts SET content=NULL,updated_at=CURRENT_TIMESTAMP WHERE post_id=:post_id`, post); err != nil {
		return err
	}
	_, err = postTxExecute(ctx, tx, `DELETE FROM n_post_revisions WHERE post_id=:post_id`, post)
	return err
}
