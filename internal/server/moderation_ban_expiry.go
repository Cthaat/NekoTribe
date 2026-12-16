// 本文件实现限时封禁到期自动恢复机制，涵盖单用户按需即时解封与后台周期性批量扫盘解封两条路径。
// 上下游交互：加载 contracts.ModerationBanExpiryContract 契约 SQL 与扫描周期；
// restoreExpiredBan 供在线鉴权/资料请求即时收敛过期封禁，RunBanExpiry 作为常驻后台任务兜底清理。
// 关键不变量：恢复用户状态与标记封禁记录过期必须在同一行锁事务中成对生效；后台扫盘使用 SKIP LOCKED 避免与在线事务互相阻塞。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// banExpiryPolicy 映射封禁到期恢复契约，包含查询/加锁/恢复/过期 SQL 及后台轮询间隔（秒）。
type banExpiryPolicy struct {
	SQL             map[string]string
	IntervalSeconds int
}

// banExpiry 在启动阶段反序列化封禁过期契约，契约缺失或损坏时立即 panic。
var banExpiry = func() banExpiryPolicy {
	var contract banExpiryPolicy
	if err := json.Unmarshal(contracts.ModerationBanExpiryContract, &contract); err != nil {
		panic("invalid moderation ban-expiry contract")
	}
	return contract
}()

var banExpirySQL = banExpiry.SQL

// restoreExpiredBan 对单个用户执行阻塞行锁检查与到期解封，供在线请求路径按需即时恢复使用。
func (s OracleSessions) restoreExpiredBan(ctx context.Context, user int64) error {
	return s.restoreBan(ctx, user, banExpirySQL["lock"])
}

// restoreBan 在事务内执行指定加锁语句（普通 FOR UPDATE 或带 SKIP LOCKED），
// 若锁到待处理用户则调用 restoreExpiredBanLocked 原子恢复；未锁到记录（sql.ErrNoRows）视为无需处理并安静返回。
func (s OracleSessions) restoreBan(ctx context.Context, user int64, lock string) error {
	_, err := statementTransaction(ctx, s.DB, func(tx *sql.Tx) (struct{}, error) {
		var done struct{}
		key := sql.Named("user_id", user)
		var locked int64
		err := tx.QueryRowContext(ctx, lock, key).Scan(&locked)
		if errors.Is(err, sql.ErrNoRows) {
			return done, nil
		}
		if err != nil {
			return done, errSessionStore
		}
		return done, restoreExpiredBanLocked(ctx, tx, key)
	})
	return err
}

// restoreExpiredBanLocked 在已持用户行锁的事务中执行状态恢复与封禁记录过期标记：
// 一旦用户状态被恢复（restored > 0），必须同步将至少一条对应封禁记录置为过期，否则返回错误触发事务回滚。
func restoreExpiredBanLocked(ctx context.Context, tx *sql.Tx, user sql.NamedArg) error {
	restored, err := postTxExecute(ctx, tx, banExpirySQL["restore"], user)
	if err != nil || restored == 0 {
		return err
	}
	expired, err := postTxExecute(ctx, tx, banExpirySQL["expire"], user)
	if err != nil || expired < 1 {
		return errSessionStore
	}
	return nil
}

// RunBanExpiry reconciles a bounded batch on each tick. Contended rows are retried on later ticks.
// RunBanExpiry 启动后台封禁到期清理循环，按契约间隔触发最长 25 秒的批次恢复直至 ctx 取消。
func (s OracleSessions) RunBanExpiry(ctx context.Context) {
	ticker := time.NewTicker(time.Duration(banExpiry.IntervalSeconds) * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			batch, cancel := context.WithTimeout(ctx, 25*time.Second)
			err := s.sweepExpiredBans(batch)
			cancel()
			if err != nil && ctx.Err() == nil {
				log.Print("moderation ban expiry sweep incomplete")
			}
		}
	}
}

// sweepExpiredBans 拉取一批到期候选用户并逐个以 SKIP LOCKED 尝试解封：
// 跳过正被在线请求锁定的行留待下轮重试，单个用户处理失败不中断本批其余用户恢复。
func (s OracleSessions) sweepExpiredBans(ctx context.Context) error {
	users, err := s.banExpiryCandidates(ctx)
	if err != nil {
		return err
	}
	var failed error
	for _, user := range users {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// 附加 SKIP LOCKED 防止后台扫盘与在线登录/审核事务产生行锁等待。
		if err := s.restoreBan(ctx, user, banExpirySQL["lock"]+" SKIP LOCKED"); err != nil {
			failed = err
		}
	}
	return failed
}

// banExpiryCandidates 查询当前批次达到解封时间上限的候选用户 ID 列表。
func (s OracleSessions) banExpiryCandidates(ctx context.Context) ([]int64, error) {
	rows, err := s.DB.QueryContext(ctx, banExpirySQL["candidates"])
	if err != nil {
		return nil, errSessionStore
	}
	defer rows.Close()
	var users []int64
	for rows.Next() {
		var user int64
		if err := rows.Scan(&user); err != nil {
			return nil, errSessionStore
		}
		users = append(users, user)
	}
	return users, rows.Err()
}
