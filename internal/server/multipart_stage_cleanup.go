// 本文件实现分片上传提交成功后的暂存对象（temp/.../source）清理及后台残留暂存补删对账。
// 上下游交互：removeCompleteStage 在 multipart_complete.go 提交 Oracle 事务后被尽力调用；
// 若因崩溃或网络抖动导致暂存对象残留，则由 multipart_reconcile.go 的 RunMultipartSweep 周期调用 reconcileCompleteStages 补删。
// 关键不变量：必须联表核实会话已 complete、对应资产已 ready 且 storage_key 与权威最终键一致，仅清理暂存键且采用 ETag 条件删除。
package server

import "context"

// A crash or a lost delete response can leave staging behind after a known
// commit. A committed receipt and its matching ready asset prove publication;
// no query here authorizes removing a final object or an in-flight upload.
// reconcileCompleteStages 分批（每次最多 8 条）联表扫描已完成会话与就绪资产，
// 核验存储实例与最终原图路径一致后调用 removeCompleteStage 清理可能遗留的暂存对象。
func (s OracleSessions) reconcileCompleteStages(ctx context.Context, cfg LocalStorageConfig, after *string) {
	const query = `SELECT s.upload_id,s.media_id,s.owner_id,s.access_scope,s.store_id,s.staging_key,a.storage_key
FROM n_media_upload_sessions s JOIN n_media_assets a ON a.media_id=s.media_id AND a.owner_user_id=s.owner_id
WHERE s.state='complete' AND a.status='ready' AND s.store_id=:store
AND s.upload_id>NVL(:after_id,'!') ORDER BY s.upload_id FETCH FIRST 8 ROWS ONLY`
	rows, err := s.DB.QueryContext(ctx, query, cfg.storeID, *after)
	if err != nil {
		return
	}
	type candidate struct {
		uploadSession
		original string
	}
	var jobs []candidate
	for rows.Next() {
		var j candidate
		if rows.Scan(&j.ID, &j.MediaID, &j.Owner, &j.Scope, &j.Store, &j.Stage, &j.original) != nil {
			rows.Close()
			return
		}
		jobs = append(jobs, j)
	}
	err = rows.Err()
	if rows.Close() != nil || err != nil {
		return
	}
	if len(jobs) == 0 {
		// 扫描至游标末尾后重置游标，下轮巡检重新从头检查。
		*after = ""
	}
	for _, j := range jobs {
		if ctx.Err() != nil {
			return
		}
		*after = j.ID
		// 再次校验当前配置实例匹配且资产已指向本会话的最终原图键，防止清理错配记录。
		if j.validStore(cfg) && j.original == j.finalKey() {
			removeCompleteStage(ctx, cfg, j.uploadSession)
		}
	}
}

// removeCompleteStage 对已确认发布的上传会话尽力清理其 S3 暂存对象：
// 先 HEAD 获取当前对象的 ETag（不存在或无 ETag 时直接跳过），再附带 If-Match 条件执行 DELETE，避免误删并发覆写对象。
func removeCompleteStage(ctx context.Context, cfg LocalStorageConfig, u uploadSession) {
	head, err := cfg.s3.objectRequest(ctx, "HEAD", u.Stage, nil, nil, nil, 0, "")
	if err != nil {
		return
	}
	head.Body.Close()
	etag := head.Header.Get("ETag")
	if head.StatusCode != 200 || etag == "" {
		return
	}
	res, err := cfg.s3.objectRequest(ctx, "DELETE", u.Stage, nil, map[string]string{"if-match": etag}, nil, 0, "")
	if err == nil {
		res.Body.Close()
	}
}
