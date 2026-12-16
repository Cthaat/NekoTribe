// 本文件实现媒体删除出站队列（n_media_delete_outbox）的后台定期扫描、租约认领与幂等回放删除。
// 核心流程：RunMediaDeleteSweep 按分钟级间隔触发 sweepMediaDeletes，批量拉取到期任务，
// 通过 claimDelete 递增 lease_epoch 抢占 3 分钟租约，再由 replayDelete 在行锁与 MediaDeleteAdapter.WithClaim 围栏内
// 二次复核引用并调用 removeIntentObject 完成物理删除，最后按结果推进任务状态（done / pending / held）。
package server

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"strings"
	"time"
)

// dueMediaDelete 定义任务具备认领资格的条件：处于 pending 且到达重试时间，或处于 claimed 但租约已超时失效。
const dueMediaDelete = "((state='pending' AND next_attempt_at<=" + dbUTC + ") OR (state='claimed' AND lease_until<=" + dbUTC + "))"

// RunMediaDeleteSweep 启动媒体删除出站队列的后台常驻清理协程；
// 仅在启用 mediaDraft 且当前存储清理绑定有效时运行，每分钟触发一次最长 8 分钟的批次扫盘直至 ctx 取消。
func (s OracleSessions) RunMediaDeleteSweep(ctx context.Context, cfg RefreshConfig) {
	c := cfg.LocalStorage
	kind, store := c.cleanupBinding()
	if !c.mediaDraft || kind == "" {
		return
	}
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			run, stop := context.WithTimeout(ctx, 8*time.Minute)
			s.sweepMediaDeletes(run, cfg, kind, store)
			stop()
		}
	}
}

// deleteJob 保存单条待认领删除出站记录的联合主键。
type deleteJob struct {
	media int64
	role  string
}

// sweepMediaDeletes 执行单轮扫盘：校验出站表 schema 就绪后拉取最多 16 条到期任务并立即释放查询连接，
// 随后为每条任务分配独立的 2 分钟超时上下文依次认领与回放，避免长耗时 I/O 占用扫描连接。
func (s OracleSessions) sweepMediaDeletes(ctx context.Context, cfg RefreshConfig, kind, store string) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return
	}
	if err := checkDeleteOutbox(ctx, conn, cfg.LocalStorage.mediaCatalog); err != nil {
		conn.Close()
		return
	}
	rows, err := conn.QueryContext(ctx, "SELECT media_id,object_role FROM n_media_delete_outbox WHERE store_kind=:kind AND store_id=:store_id AND "+dueMediaDelete+" ORDER BY next_attempt_at,media_id,object_role FETCH FIRST 16 ROWS ONLY", kind, store)
	if err != nil {
		conn.Close()
		return
	}
	var jobs []deleteJob
	for rows.Next() {
		var job deleteJob
		if err := rows.Scan(&job.media, &job.role); err != nil {
			rows.Close()
			conn.Close()
			return
		}
		jobs = append(jobs, job)
	}
	err = rows.Err()
	closeErr := rows.Close()
	conn.Close()
	if err != nil || closeErr != nil {
		return
	}
	for _, job := range jobs {
		if ctx.Err() != nil {
			return
		}
		attempt, cancel := context.WithTimeout(ctx, 2*time.Minute)
		intent, err := s.claimDelete(attempt, job, kind, store)
		if err == nil {
			s.replayDelete(attempt, cfg, intent)
		}
		cancel()
	}
}

// claimDelete 在短事务内原子抢占单个删除任务：将状态置为 claimed、递增 lease_epoch 并授予 3 分钟租约，
// 随后回读完整删除意图（含最新 epoch）并提交，供后续 replayDelete 围栏校验使用。
func (s OracleSessions) claimDelete(ctx context.Context, job deleteJob, kind, store string) (MediaDeleteIntent, error) {
	var intent MediaDeleteIntent
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return intent, err
	}
	defer tx.Rollback()
	const claim = "UPDATE n_media_delete_outbox SET state='claimed',lease_epoch=lease_epoch+1,lease_until=" + dbUTC + "+INTERVAL '3' MINUTE WHERE media_id=:media AND object_role=:role AND store_kind=:kind AND store_id=:store_id AND " + dueMediaDelete
	if err := writeOneChatRow(ctx, tx, claim, job.media, job.role, kind, store); err != nil {
		return intent, err
	}
	const read = "SELECT media_id,owner_id,object_role,store_kind,store_id,object_key,identity_kind,identity_value,lease_epoch FROM n_media_delete_outbox WHERE media_id=:media AND object_role=:role"
	err = tx.QueryRowContext(ctx, read, job.media, job.role).Scan(&intent.MediaID, &intent.OwnerID, &intent.Role, &intent.StoreKind, &intent.StoreID, &intent.Key, &intent.Kind, &intent.Value, &intent.Epoch)
	if err != nil {
		return intent, err
	}
	return intent, tx.Commit()
}

// replayDelete 在事务行锁与存储适配器租约围栏保护下执行单条删除意图，并最终确认出站状态迁移。
func (s OracleSessions) replayDelete(ctx context.Context, cfg RefreshConfig, intent MediaDeleteIntent) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return
	}
	defer tx.Rollback()
	// live 谓词将本次回放严格绑定到当前 lease_epoch 与未过期租约，防止超时重入或跨代次误更新。
	const live = "media_id=:media AND object_role=:role AND lease_epoch=:epoch AND state='claimed' AND lease_until>" + dbUTC
	args := []any{sql.Named("media", intent.MediaID), sql.Named("role", intent.Role), sql.Named("epoch", intent.Epoch)}
	var one int
	if tx.QueryRowContext(ctx, "SELECT 1 FROM n_media_delete_outbox WHERE "+live+" FOR UPDATE", args...).Scan(&one) != nil {
		return
	}
	// 默认保守流转为 held（挂起待人工核查），仅在明确确认完成或瞬时失败时分别推进为 done 或 pending。
	state := "held"
	c := cfg.LocalStorage
	kind, store := c.cleanupBinding()
	if kind == intent.StoreKind && store == intent.StoreID && validDeleteIntent(intent) && c.DeleteAdapter != nil {
		var observed MediaDeleteDecision
		// act 在适配器完成命名空间互斥与写者围栏后执行：先二次校验全库无引用且租约仍有效，再删除底层对象。
		act := func(volume *os.Root) (MediaDeleteDecision, error) {
			ok, err := deleteUnreferenced(ctx, tx, intent)
			if err != nil {
				return DeleteTransient, err
			}
			if !ok {
				return DeleteShared, nil
			}
			if err := tx.QueryRowContext(ctx, "SELECT 1 FROM n_media_delete_outbox WHERE "+live, args...).Scan(&one); err != nil {
				return DeleteTransient, err
			}
			observed, err = removeIntentObject(ctx, c, volume, intent)
			return observed, err
		}
		decision, err := c.DeleteAdapter.WithClaim(ctx, tx, intent, act)
		// 只有适配器确认返回且与回调实际观测结果一致为 DeleteRemoved/DeleteAbsent 时，才允许标记为 done。
		switch {
		case decision == DeleteTransient:
			state = "pending"
		case err == nil && observed == decision && (decision == DeleteRemoved || decision == DeleteAbsent):
			state = "done"
		}
	}
	// 更新出站记录状态并释放租约；若退回 pending，则延后 30 秒进入下一轮重试。
	const ack = "UPDATE n_media_delete_outbox SET state=:next_state,lease_until=NULL,next_attempt_at=" + dbUTC + "+INTERVAL '30' SECOND WHERE " + live
	if writeOneChatRow(ctx, tx, ack, append([]any{sql.Named("next_state", state)}, args...)...) == nil {
		_ = tx.Commit()
	}
}

// validDeleteIntent 在回放物理删除前做防御性校验，验证对象键规范化、非保留键、合法正数 ID/代次、
// 身份证明格式，以及角色（original/thumb/medium）与允许的目录前缀是否一致。
func validDeleteIntent(i MediaDeleteIntent) bool {
	key, err := normalizeLocalFileKey(i.Key)
	if err != nil || key != i.Key || reservedMediaKey(key) || i.Epoch <= 0 || i.OwnerID <= 0 || i.MediaID <= 0 || !validCleanupIdentity(i.StoreKind, i.MediaDeleteIdentity) {
		return false
	}
	switch i.Role {
	case "original":
		return strings.HasPrefix(key, "posts/") || strings.HasPrefix(key, "avatars/") || isPrivateStorageKey(key)
	case "thumb", "medium":
		return strings.HasPrefix(key, "posts/") || strings.HasPrefix(key, "avatars/")
	}
	return false
}

// deleteUnreferenced 在回放前二次确认媒体与存储键均已脱离所有数据库引用（ignore=0 不跳过任何现存资产行，
// 且额外检查私信直连附件关联 directAssetLinked）。
func deleteUnreferenced(ctx context.Context, tx *sql.Tx, i MediaDeleteIntent) (bool, error) {
	if err := checkDeleteObjectReferences(ctx, tx, i.MediaID, i.Key, 0); err != nil {
		if errors.Is(err, errMediaInUse) {
			return false, nil
		}
		return false, err
	}
	linked, err := directAssetLinked(ctx, tx, sql.Named("media_id", i.MediaID))
	return !linked, err
}
