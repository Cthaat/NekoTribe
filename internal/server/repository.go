// repository.go 实现基于 Oracle 数据库的认证会话核心仓储 OracleSessions。
// 覆盖会话活跃探测（Touch）、单会话/其他会话/令牌吊销、刷新轮换（Rotate）以及启动表结构预检（Preflight），
// 并保证每次写操作在独立连接与事务中原子提交。
package server

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// activeSessionAccountSQL 确保仅对启用且状态为 active 的账号执行会话续期或轮换。
const activeSessionAccountSQL = `EXISTS (
SELECT 1 FROM n_users u WHERE u.user_id = n_auth_sessions.user_id
AND u.is_active = 1 AND u.status = 'active')`

// currentAccessSessionSQL 定义当前有效 Access 会话的复合谓词（未吊销、未过期且账号可用）。
const currentAccessSessionSQL = `user_id = :user_id AND session_id = :session_id AND access_jti = :access_jti
AND revoked_at IS NULL AND access_token_expires_at > CURRENT_TIMESTAMP
AND ` + activeSessionAccountSQL

// TouchSQL 更新有效会话的最近访问时间，同时作为鉴权中间件验证会话存活的依据。
const TouchSQL = `UPDATE n_auth_sessions
SET last_accessed_at = CURRENT_TIMESTAMP
WHERE ` + currentAccessSessionSQL

// RevokeSQL 按 user_id 与 session_id 吊销单个尚未撤销的会话。
const RevokeSQL = `UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP
WHERE user_id = :user_id AND session_id = :session_id AND revoked_at IS NULL`

// RevokeOthersSQL 吊销除当前 session_id 之外该用户的全部其他在线会话。
const RevokeOthersSQL = `UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP
WHERE user_id = :user_id AND session_id <> :session_id AND revoked_at IS NULL`

// LogoutRefreshSQL 在登出时按旧 refresh_token 摘要精准吊销对应会话。
const LogoutRefreshSQL = `UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP
WHERE session_id = :session_id AND user_id = :user_id AND revoked_at IS NULL
AND refresh_token_hash = :refresh_token_hash`

// LogoutAccessSQL 在登出时按当前 access_jti 精准吊销对应会话。
const LogoutAccessSQL = `UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP
WHERE session_id = :session_id AND user_id = :user_id AND revoked_at IS NULL
AND access_jti = :access_jti`

// RotateSQL 原子校验旧 refresh_token_hash 并替换为新 JTI、新摘要与转换至数据库本地时区的过期时间。
const RotateSQL = `UPDATE n_auth_sessions
SET access_jti = :access_jti, refresh_token_hash = :refresh_token_hash,
access_token_expires_at = CAST(TO_TIMESTAMP_TZ(:access_token_expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3TZH:TZM') AT LOCAL AS TIMESTAMP),
refresh_token_expires_at = CAST(TO_TIMESTAMP_TZ(:refresh_token_expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3TZH:TZM') AT LOCAL AS TIMESTAMP),
last_refresh_at = CURRENT_TIMESTAMP, last_accessed_at = CURRENT_TIMESTAMP
WHERE session_id = :session_id AND user_id = :user_id AND refresh_token_hash = :old_refresh_token_hash
AND revoked_at IS NULL AND refresh_token_expires_at > CURRENT_TIMESTAMP
AND ` + activeSessionAccountSQL

// PreflightSQL 通过永假条件验证 n_auth_sessions 表及其核心列存在且具备查询权限。
const PreflightSQL = `SELECT user_id, session_id, access_jti, access_token_expires_at, revoked_at, last_accessed_at,
refresh_token_hash, refresh_token_expires_at, last_refresh_at
FROM n_auth_sessions WHERE 1 = 0`

// errSessionStore 为对外脱敏的统一存储不可用错误，避免向调用方泄漏底层 Oracle 报错细节。
var errSessionStore = errors.New("session store unavailable")

// The session table uses TIMESTAMP without a zone. Convert the instant to the
// database session timezone before comparing it to CURRENT_TIMESTAMP.
func oracleTimestampValue(value time.Time) string {
	return value.UTC().Format("2006-01-02T15:04:05.000-07:00")
}

// OracleSessions 封装 *sql.DB，作为服务端各业务仓储方法的统一接收者。
type OracleSessions struct{ DB *sql.DB }

// Touch 校验当前 Access 会话有效并刷新其 last_accessed_at。
func (s OracleSessions) Touch(ctx context.Context, c auth.Claims) (int64, error) {
	return s.execute(ctx, TouchSQL, sql.Named("user_id", c.UserID), sql.Named("session_id", c.SessionID), sql.Named("access_jti", c.JTI))
}

// Revoke 吊销指定用户的单个会话。
func (s OracleSessions) Revoke(ctx context.Context, u int64, id string) (int64, error) {
	return s.execute(ctx, RevokeSQL, sql.Named("user_id", u), sql.Named("session_id", id))
}

// RevokeOthers 吊销指定用户除当前会话外的所有其他活跃会话。
func (s OracleSessions) RevokeOthers(ctx context.Context, u int64, id string) (int64, error) {
	return s.execute(ctx, RevokeOthersSQL, sql.Named("user_id", u), sql.Named("session_id", id))
}

// RevokeRefresh 通过刷新令牌哈希精确吊销对应会话。
func (s OracleSessions) RevokeRefresh(ctx context.Context, c auth.Claims, hash string) (int64, error) {
	return s.execute(ctx, LogoutRefreshSQL, sql.Named("session_id", c.SessionID), sql.Named("user_id", c.UserID), sql.Named("refresh_token_hash", hash))
}

// RevokeAccess 通过当前访问令牌的 JTI 精确吊销对应会话。
func (s OracleSessions) RevokeAccess(ctx context.Context, c auth.Claims) (int64, error) {
	return s.execute(ctx, LogoutAccessSQL, sql.Named("session_id", c.SessionID), sql.Named("user_id", c.UserID), sql.Named("access_jti", c.JTI))
}

// Rotate 使用旧刷新令牌摘要作为乐观锁条件，原子更新新令牌对摘要、JTI 与过期时间。
func (s OracleSessions) Rotate(ctx context.Context, rotation Rotation) (int64, error) {
	return s.execute(ctx, RotateSQL, sql.Named("access_jti", rotation.AccessJTI),
		sql.Named("refresh_token_hash", rotation.NewHash), sql.Named("access_token_expires_at", oracleTimestampValue(rotation.AccessExpiresAt)),
		sql.Named("refresh_token_expires_at", oracleTimestampValue(rotation.RefreshExpiresAt)), sql.Named("session_id", rotation.SessionID),
		sql.Named("user_id", rotation.UserID), sql.Named("old_refresh_token_hash", rotation.OldHash))
}

// Each operation commits independently. A successful touch never commits a later
// revoke, and a failed commit/connection release never authorizes a handler.
func (s OracleSessions) execute(ctx context.Context, query string, args ...interface{}) (count int64, err error) {
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return 0, errSessionStore
	}
	// 若连接归还失败，强制清零 count 并上报错误，防止调用方误判会话操作成功。
	defer func() {
		if e := conn.Close(); e != nil {
			count = 0
			err = errSessionStore
		}
	}()
	tx, e := conn.BeginTx(ctx, nil)
	if e != nil {
		return 0, errSessionStore
	}
	defer tx.Rollback()
	result, e := tx.ExecContext(ctx, query, args...)
	if e != nil {
		return 0, errSessionStore
	}
	count, e = result.RowsAffected()
	if e != nil {
		return 0, errSessionStore
	}
	if e = tx.Commit(); e != nil {
		return 0, errSessionStore
	}
	return count, nil
}
// Preflight 在服务启动或健康检查阶段探测 Oracle 连接可用性及 n_auth_sessions 表结构完整性。
func (s OracleSessions) Preflight(ctx context.Context) (err error) {
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return errSessionStore
	}
	defer func() {
		if e := conn.Close(); e != nil {
			err = errSessionStore
		}
	}()
	rows, e := conn.QueryContext(ctx, PreflightSQL)
	if e != nil {
		return errSessionStore
	}
	if e = rows.Close(); e != nil {
		return errSessionStore
	}
	return nil
}
