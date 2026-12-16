// 本文件实现分片上传后台定时对账主循环（RunMultipartSweep）以及过期/被拒会话的远端暂存回收（expireMultipart/expireOneUpload）。
// 上下游交互：服务启动后以独立后台协程运行 RunMultipartSweep，按隔离超时预算依次调度四个队列：
// expireMultipart（本文件）、reconcileDeleted（multipart_deleted.go）、reconcileCompleteStages（multipart_stage_cleanup.go）与 resumeMultipart（multipart_resume.go）。
// 关键不变量：四个队列各自维护独立游标与超时预算互不阻塞；过期清理只清除暂存对象与未完成分片，绝不触碰最终发布路径。
package server

import (
	"context"

	"net/http"
	"net/url"
	"time"
)

// An init with an uncertain Oracle outcome can leave an unrecorded multipart
// upload. The bucket lifecycle must abort incomplete temp/b13/v1/ uploads.
// Persisted sessions can be expired without stealing an in-flight verification.
// RunMultipartSweep 每分钟巡检一次当前 S3 实例关联的上传会话：
// 先探测数据库分片 schema 就绪，再分别为过期清理（15s）、已删媒体回收（15s）、已完成暂存补删（10s）
// 与超时 verifying 恢复（20m）分配独立超时上下文，防止慢队列拖垮其他对账任务。
func (s OracleSessions) RunMultipartSweep(ctx context.Context, c RefreshConfig) {
	cfg := c.LocalStorage
	if !cfg.mediaDraft || cfg.s3 == nil || !storeIDPattern.MatchString(cfg.storeID) {
		return
	}
	// 四条对账队列各自持有独立的 upload_id 翻页游标，实现增量轮询与单轮末回绕。
	var expired, deleted, verifying, staged string
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			probe, cancel := context.WithTimeout(ctx, 10*time.Second)
			ready := s.CheckMultipartSchema(probe, cfg.mediaCatalog, false) == nil
			cancel()
			if !ready {
				continue
			}
			// A slow provider in one queue must not exhaust another queue's budget.
			sweep, cancel := context.WithTimeout(ctx, 15*time.Second)
			s.expireMultipart(sweep, cfg, &expired)
			cancel()
			sweep, cancel = context.WithTimeout(ctx, 15*time.Second)
			s.reconcileDeleted(sweep, cfg, &deleted)
			cancel()
			sweep, cancel = context.WithTimeout(ctx, 10*time.Second)
			s.reconcileCompleteStages(sweep, cfg, &staged)
			cancel()
			recovery, end := context.WithTimeout(ctx, 20*time.Minute)
			// 恢复大文件前再次确认 schema 就绪，避免前序清理期间降级或切库。
			if s.CheckMultipartSchema(recovery, cfg.mediaCatalog, false) == nil {
				s.resumeMultipart(recovery, c, &verifying)
			}
			end()
		}
	}
}

// UUIDs sort after '!'. Advance past attempted rows even if they must be
// retained, and wrap only at the end of a pass.
// nextUploadPage 为各对账队列共用的游标翻页 SQL 片段：ASCII '!' 小于所有十六进制 UUID，用于首轮从头扫描。
const nextUploadPage = " AND upload_id>NVL(:after_id,'!') ORDER BY upload_id FETCH FIRST "

// expireMultipart 分批（每次最多 24 条）检索已超过 expires_at 的 open 会话及已标记为 expired/rejected 的会话，逐条执行物理与表记录清理。
func (s OracleSessions) expireMultipart(ctx context.Context, cfg LocalStorageConfig, after *string) {
	rows, e := s.DB.QueryContext(ctx, `SELECT upload_id FROM n_media_upload_sessions WHERE store_id=:store AND ((state='open' AND expires_at<=`+dbUTC+`) OR state IN ('expired','rejected'))`+nextUploadPage+"24 ROWS ONLY", cfg.storeID, *after)
	if e != nil {
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) != nil {
			rows.Close()
			return
		}
		ids = append(ids, id)
	}
	e = rows.Err()
	if rows.Close() != nil || e != nil {
		return
	}
	if len(ids) == 0 {
		*after = ""
	}
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		*after = id
		s.expireOneUpload(ctx, cfg, id)
	}
}

// uploadQuery 构造 S3 DELETE 请求的查询参数：multipart=true 时附带 uploadId 以中止分片上传，否则删除已合并的暂存对象。
func uploadQuery(id string, multipart bool) url.Values {
	if multipart {
		return url.Values{"uploadId": {id}}
	}
	return nil
}

// expireOneUpload 在单事务内以 FOR UPDATE SKIP LOCKED 锁定待清理会话，
// 先后中止远端未完成分片上传并删除暂存键对象（均要求 204/404），全部确认无残留后再删除会话行并提交。
func (s OracleSessions) expireOneUpload(ctx context.Context, cfg LocalStorageConfig, id string) {
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return
	}
	defer tx.Rollback()
	var u uploadSession
	e = tx.QueryRowContext(ctx, `SELECT upload_id,owner_id,media_id,store_id,staging_key,provider_upload_id,state FROM n_media_upload_sessions WHERE upload_id=:id AND ((state='open' AND expires_at<=`+dbUTC+`) OR state IN ('rejected','expired')) FOR UPDATE SKIP LOCKED`, id).Scan(&u.ID, &u.Owner, &u.MediaID, &u.Store, &u.Stage, &u.Provider, &u.State)
	if e != nil || !u.validStore(cfg) {
		return
	}
	// Lock excludes any claim on an eligible open row throughout cleanup. No
	// terminal cleanup deletes final keys; ambiguous publication is reconciled by replay.
	// 依次执行两次 DELETE：query=true 中止未合并的 multipart uploadId，query=false 删除可能已合并的 staging 对象。
	for _, query := range []bool{true, false} {
		res, e := cfg.s3.objectRequest(ctx, http.MethodDelete, u.Stage, uploadQuery(u.Provider, query), nil, nil, 0, "")
		if e != nil {
			return
		}
		res.Body.Close()
		if res.StatusCode != 204 && res.StatusCode != 404 {
			return
		}
	}
	_, e = tx.ExecContext(ctx, `DELETE FROM n_media_upload_sessions WHERE upload_id=:id AND state=:state`, id, u.State)
	if e == nil {
		_ = tx.Commit()
	}
}
