// 本文件实现分片上传校验期间的 Oracle 租约续期（renewUpload）及后台心跳保活协程（maintainUpload）。
// 上下游交互：由 multipart_complete.go 的 finishClaim 在执行 S3 合并、下载校验与转正期间调用；
// 当租约续期失败时立即取消派生上下文 work，迫使正在进行的 S3/本地处理尽快中止。
// 关键不变量：续期受 lease_epoch、verifying 状态、回执指纹及未过期租约共同围栏保护；stop 保证幂等且等待心跳协程完全退出。
package server

import (
	"context"
	"time"
)

// renewUpload 在持有匹配 lease_epoch 且当前租约尚未过期的条件下，将 verifying 会话的 lease_until 续期 300 秒。
// 若影响行数不为 1（租约已超时被他人接管或状态已变更），返回 claimError(409)。
func (s OracleSessions) renewUpload(ctx context.Context, u uploadSession) error {
	res, e := s.DB.ExecContext(ctx, `UPDATE n_media_upload_sessions SET lease_until=`+dbUTC+`+NUMTODSINTERVAL(300,'SECOND') WHERE upload_id=:id AND owner_id=:owner AND state='verifying' AND receipt_sha256=:fp AND lease_epoch=:epoch AND lease_until>`+dbUTC, u.ID, u.Owner, u.Fingerprint, u.Epoch)
	if e != nil {
		return e
	}
	n, e := res.RowsAffected()
	if e != nil {
		return e
	}
	if n != 1 {
		return claimError(409)
	}
	return nil
}

// Bound each renewal and stop provider work on loss of the epoch. Publication
// still performs a separate fenced Oracle transaction after the last renewal.
// maintainUpload 启动每分钟一次的后台续期协程并返回可取消的工作上下文 work 及幂等的停止函数 stop：
// 单次续期限制在 10 秒内，一旦失租立即以失败原因 cancel(work)；调用 stop 会等待协程退出并返回失租原因（若无则为 nil）。
func maintainUpload(ctx context.Context, s multipartCompleteStore, u uploadSession) (context.Context, func() error) {
	work, cancel := context.WithCancelCause(ctx)
	done := make(chan struct{})
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		timer := time.NewTicker(time.Minute)
		defer timer.Stop()
		for {
			select {
			case <-done:
				return
			case <-work.Done():
				return
			case <-timer.C:
				// 单次数据库续期严格限时 10 秒，避免慢查询阻塞心跳或超过 300 秒租约窗口。
				check, stop := context.WithTimeout(work, 10*time.Second)
				e := s.renewUpload(check, u)
				stop()
				if e != nil {
					cancel(e)
					return
				}
			}
		}
	}()
	stop := func() error {
		// 利用 select 防重复关闭 done，确保 defer stop() 与显式 stop() 可安全多次调用。
		select {
		case <-done:
		default:
			close(done)
		}
		<-stopped
		// 在主动 cancel 之前读取 work 的取消原因，以准确区分“中途失租/上游取消”与“正常收尾停止”。
		e := context.Cause(work)
		cancel(context.Canceled)
		return e
	}
	return work, stop
}
