// 本文件实现超时 verifying 分片上传会话的后台接管与恢复发布逻辑（resumeMultipart）。
// 上下游交互：由 multipart_reconcile.go 的 RunMultipartSweep 按独立 20 分钟预算周期调度；
// 通过 UploadActorAllowed 核验属主活跃态、multipart_claim.go 的 claimByFingerprint(resumeOnly=true) 接管租约，
// 再复用 multipart_complete.go 的 finishClaim（不传显式 parts，由 assemble 从 S3 清点反建校验）完成转正提交。
// 关键不变量：仅恢复在过期前已被受理并持有持久化指纹的 verifying 会话；单轮最多处理 2 条以控制大文件并发与内存占用。
package server

import "context"

// Only a verifying claim already admitted before expiry is eligible. Carry
// its recorded receipt forward; the sweeper never issues another signed URL.
// resumeMultipart 扫描租约已过期（lease_until <= dbUTC）的 verifying 会话并逐条尝试接管完成；
// 跳过已停用/封禁属主或已被其他实例抢先接管的任务，避免单条阻塞整体恢复队列。
func (s OracleSessions) resumeMultipart(ctx context.Context, c RefreshConfig, after *string) {
	cfg := c.LocalStorage
	// 每次仅取 2 条待恢复任务，避免多条大体积媒体同时落盘校验导致内存/磁盘抖动。
	rows, e := s.DB.QueryContext(ctx, `SELECT upload_id,owner_id,receipt_sha256 FROM n_media_upload_sessions WHERE state='verifying' AND lease_until<=`+dbUTC+" AND store_id=:store"+nextUploadPage+"2 ROWS ONLY", cfg.storeID, *after)
	if e != nil {
		return
	}
	type candidate struct {
		id, fp string
		owner  int64
	}
	var jobs []candidate
	for rows.Next() {
		var j candidate
		if rows.Scan(&j.id, &j.owner, &j.fp) != nil {
			rows.Close()
			return
		}
		jobs = append(jobs, j)
	}
	e = rows.Err()
	if rows.Close() != nil || e != nil {
		return
	}
	if len(jobs) == 0 {
		*after = ""
	}
	// 注入 mediaDraftContext 使下游 finishClaim 内的 readyUpload 与 HTTP 请求路径保持一致的预览列读取能力。
	ctx = context.WithValue(ctx, mediaDraftContext{}, cfg)
	for _, j := range jobs {
		if ctx.Err() != nil {
			return
		}
		*after = j.id
		// 若属主在上传中途被封禁或停用，停止替其恢复发布。
		if allowed, e := s.UploadActorAllowed(ctx, j.owner); e != nil || !allowed {
			continue
		}
		// resumeOnly=true 仅接管持久指纹完全匹配的超时 verifying 会话并授予新租约纪元。
		u, e := s.claimByFingerprint(ctx, j.id, j.owner, j.fp, 0, cfg, true)
		if e != nil {
			continue
		}
		// 传入 nil parts：若尚未合并，assemble 会按远端 S3 分片清点反算指纹与 u.Fingerprint 比对后再合并。
		_, _ = finishClaim(ctx, s, c, u, nil)
	}
}
