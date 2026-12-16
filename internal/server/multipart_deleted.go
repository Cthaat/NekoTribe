// 本文件实现已删除 b13 媒体资产的后台物理对象回收（reconcileDeleted）及受保护条件删除（removeRetained）。
// 上下游交互：由 multipart_reconcile.go 的 RunMultipartSweep 周期性调用；
// 通过 n_media_upload_sessions 中保留的 complete 回执定位物理对象，借助 multipart_objects.go 的 matchesObject 校验归属后删除。
// 关键不变量：绝不根据 URL 推断删除目标；仅回收资产记录已删除且超过 1 天保留宽限期的回执，并要求所有物理对象确认删除后才清除会话行。
package server

import (
	"context"
	"net/http"
)

// A retained completion receipt is the ownership record when physical cleanup
// failed after a confirmed delete. Never infer a deletion target from a URL.
// reconcileDeleted 分批扫描满足“已完成 + 超过过期时间 1 天 + 关联 n_media_assets 记录已不存在”的会话回执，
// 逐条加 FOR UPDATE SKIP LOCKED 锁并安全清除对应的原图、公开预览图与暂存对象，全部成功后删除回执行。
func (s OracleSessions) reconcileDeleted(ctx context.Context, c LocalStorageConfig, after *string) {
	const missing = ` AND NOT EXISTS (SELECT 1 FROM n_media_assets a WHERE a.media_id=s.media_id)`
	const due = ` FROM n_media_upload_sessions s WHERE s.state='complete' AND s.expires_at+INTERVAL '1' DAY<=` + dbUTC + missing
	// 按 upload_id 游标每次最多拉取 8 条待回收回执，配合外层超时预算限制单轮清理开销。
	rows, e := s.DB.QueryContext(ctx, "SELECT s.upload_id"+due+" AND s.store_id=:store"+nextUploadPage+"8 ROWS ONLY", c.storeID, *after)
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
		// 本轮已遍历至游标末尾，重置 after 以便下一轮从头扫描。
		*after = ""
	}
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		*after = id
		func() {
			tx, e := s.DB.BeginTx(ctx, nil)
			if e != nil {
				return
			}
			defer tx.Rollback()
			var u uploadSession
			// 再次校验全部回收前提并加 SKIP LOCKED 锁，避免多实例并发清理同一回执互相阻塞。
			e = tx.QueryRowContext(ctx, "SELECT s.upload_id,s.media_id,s.owner_id,s.expected_sha256,s.access_scope,s.store_id,s.staging_key"+due+" AND s.upload_id=:id FOR UPDATE SKIP LOCKED", id).Scan(&u.ID, &u.MediaID, &u.Owner, &u.Digest, &u.Scope, &u.Store, &u.Stage)
			if e != nil || !u.validStore(c) {
				return
			}
			keys := map[string]string{"original": u.finalKey()}
			if u.Scope == "public" {
				keys["thumb"] = "posts/" + u.stem() + "/thumb.jpg"
				keys["medium"] = "posts/" + u.stem() + "/medium.jpg"
			}
			// 任一最终对象未通过归属核验或删除失败则保留回执并回滚，留待下轮重试。
			for role, k := range keys {
				if !removeRetained(ctx, c.s3, u, role, k) {
					return
				}
			}
			// 同步清理可能残留的暂存对象（204/404 均视为已不存在）。
			res, e := c.s3.objectRequest(ctx, "DELETE", u.Stage, nil, nil, nil, 0, "")
			if e != nil {
				return
			}
			res.Body.Close()
			if res.StatusCode != 204 && res.StatusCode != 404 {
				return
			}
			_, e = tx.ExecContext(ctx, "DELETE FROM n_media_upload_sessions WHERE upload_id=:id AND state='complete'", id)
			if e == nil {
				_ = tx.Commit()
			}
		}()
	}
}

// removeRetained 对待删发布对象执行“先 HEAD 验元数据，再 If-Match 条件 DELETE”两步删除：
// 对象已不存在（404）直接返回 true；存在时必须通过 b13 归属元数据与摘要核验且带有效 ETag 才允许删除，防止误删覆盖后的他者对象。
func removeRetained(ctx context.Context, s *s3Storage, u uploadSession, role, key string) bool {
	res, e := s.objectRequest(ctx, "HEAD", key, nil, nil, nil, 0, "")
	if e != nil {
		return false
	}
	res.Body.Close()
	if res.StatusCode == 404 {
		return true
	}
	digest := res.Header.Get("x-amz-meta-b13-object-sha256")
	if res.StatusCode != 200 || !uploadSHA.MatchString(digest) || role == "original" && digest != u.Digest || !matchesObject(res, u, role, digest) {
		return false
	}
	etag := res.Header.Get("ETag")
	if etag == "" {
		return false
	}
	res, e = s.objectRequest(ctx, http.MethodDelete, key, nil, map[string]string{"if-match": etag}, nil, 0, "")
	if e != nil {
		return false
	}
	res.Body.Close()
	return res.StatusCode == 204 || res.StatusCode == 404
}
