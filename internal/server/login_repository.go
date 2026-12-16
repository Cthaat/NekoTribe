// login_repository.go 实现登录认证链路的 Oracle 数据库仓储，涵盖账号查询（含到期封禁恢复）、2FA 开关检查、带行锁凭证校验的会话写入及用户自画像读取。
// 核心流程：写会话前经 withLoginCredential 对 n_users 加行级排他锁并复核账号活跃且密码哈希未变，再于同一事务内完成可信设备续期、2FA 凭证核销、历史读取与会话插入。
// 关键不变量：所有依赖主密码已校验的写操作均受 FOR UPDATE 锁与密码哈希快照保护，防止登录并发期间改密或封号留下孤儿会话。
package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

// 登录链路核心 SQL 模板：依次覆盖账号查询、2FA 状态检查、会话写入、最后登录时间更新、账号行锁及当前有效密码哈希复核。
const loginLookupSQL = `SELECT user_id, username, password_hash, status, is_active FROM n_users WHERE email = :account OR username = :account FETCH FIRST 1 ROWS ONLY`
const twoFactorStatusSQL = `SELECT NVL(us.two_factor_enabled, 0), tf.enabled_at FROM n_users u LEFT JOIN n_user_settings us ON us.user_id = u.user_id LEFT JOIN n_user_two_factor_secrets tf ON tf.user_id = u.user_id WHERE u.user_id = :user_id`
const insertLoginSessionSQL = `INSERT INTO n_auth_sessions (session_id,user_id,access_jti,refresh_token_hash,device_info,device_fingerprint,ip_address,user_agent,access_token_expires_at,refresh_token_expires_at)
VALUES (:session_id,:user_id,:access_jti,:refresh_token_hash,:device_info,:device_fingerprint,:ip_address,:user_agent,
  CAST(TO_TIMESTAMP_TZ(:access_token_expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3TZH:TZM') AT LOCAL AS TIMESTAMP),
  CAST(TO_TIMESTAMP_TZ(:refresh_token_expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3TZH:TZM') AT LOCAL AS TIMESTAMP))`
const updateLastLoginSQL = `UPDATE n_users SET last_login_at = CURRENT_TIMESTAMP WHERE user_id = :user_id`
const lockLoginUserSQL = `SELECT user_id FROM n_users WHERE user_id = :user_id FOR UPDATE`
const currentLoginHashSQL = `SELECT password_hash FROM n_users WHERE user_id = :user_id AND is_active = 1 AND status = 'active'`

// 登录事务写路径哨兵错误：分别表示并发期间密码/账号状态已变更，以及可信设备记录已过期或被撤销。
var errLoginCredentialsChanged = errors.New("login credentials changed")
var errTrustedDeviceUnavailable = errors.New("trusted device unavailable")

// claimTrustedDeviceSQL 原子校验并刷新未过期且未撤销的可信设备使用记录，用于免 2FA 登录路径。
const claimTrustedDeviceSQL = `UPDATE n_user_two_factor_trusted_devices
SET last_used_at=CURRENT_TIMESTAMP,device_info=:device_info,ip_address=:ip_address,user_agent=:user_agent
WHERE user_id=:user_id AND device_fingerprint=:device_fingerprint
AND expires_at>CURRENT_TIMESTAMP AND revoked_at IS NULL`

// withLoginCredential 开启独立连接与事务，对目标用户行加 FOR UPDATE 锁并二次校验账号活跃且密码哈希未变后再执行写回调。
func (s OracleSessions) withLoginCredential(ctx context.Context, userID int64, verifiedHash string, write func(*sql.Tx) error) (err error) {
	if verifiedHash == "" {
		return errLoginCredentialsChanged
	}
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return errSessionStore
	}
	// 连接归还/关闭失败同样覆盖返回错误，避免吞掉底层会话异常。
	defer func() {
		if conn.Close() != nil {
			err = errSessionStore
		}
	}()
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return errSessionStore
	}
	defer tx.Rollback()
	bindUser := sql.Named("user_id", userID)
	// 先锁定用户主行，阻塞并发改密、封禁或同账号会话写入，确保后续读历史与插会话具备线性一致性。
	var locked int64
	if err := tx.QueryRowContext(ctx, lockLoginUserSQL, bindUser).Scan(&locked); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return errLoginCredentialsChanged
		}
		return errSessionStore
	}
	// 复核当前账号仍处于激活状态且密码哈希与初检快照一致，不一致则中止签发。
	var current sql.NullString
	err = tx.QueryRowContext(ctx, currentLoginHashSQL, bindUser).Scan(&current)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (!current.Valid || current.String != verifiedHash)) {
		return errLoginCredentialsChanged
	}
	if err != nil {
		return errSessionStore
	}
	if err = write(tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return errSessionStore
	}
	return nil
}

// executeLoginWrite 在账号凭证锁保护的事务中执行要求精确影响 1 行的写语句。
func (s OracleSessions) executeLoginWrite(ctx context.Context, userID int64, verifiedHash, statement string, binds ...any) error {
	return s.withLoginCredential(ctx, userID, verifiedHash, func(tx *sql.Tx) error {
		return execLoginWrite(ctx, tx, statement, binds...)
	})
}

// execLoginWrite 在已有事务内执行写 SQL，并强制校验 RowsAffected == 1。
func execLoginWrite(ctx context.Context, tx *sql.Tx, statement string, binds ...any) error {
	written, err := tx.ExecContext(ctx, statement, binds...)
	if err != nil {
		return errSessionStore
	}
	if count, err := written.RowsAffected(); err != nil || count != 1 {
		return errSessionStore
	}
	return nil
}

// selfProfileSQL 从自画像视图查询用户完整资料，并附带最近未撤销会话访问时间与自关系函数返回值。
const selfProfileSQL = `SELECT user_id,email,username,avatar_url,display_name,bio,location,website,phone,TO_CHAR(birth_date,'YYYY-MM-DD'),email_verified_at,is_verified,is_active,status,followers_count,following_count,posts_count,likes_count,(SELECT MAX(s.last_accessed_at) FROM n_auth_sessions s WHERE s.user_id=u.user_id AND s.revoked_at IS NULL),created_at,updated_at,fn_get_user_relationship(:viewer_id,u.user_id) FROM v_user_profile_self u WHERE u.user_id=:user_id`

// LookupLogin 按邮箱或用户名查询账号；若命中的账号处于已停用封禁状态，自动尝试恢复已到期的临时封禁并重新读取最新状态。
func (s OracleSessions) LookupLogin(ctx context.Context, account string) (LoginAccount, bool, error) {
	result, found, err := s.readLoginAccount(ctx, account)
	if err != nil || !found || result.Status != "suspended" || result.Active {
		return result, found, err
	}
	if err := s.restoreExpiredBan(ctx, result.UserID); err != nil {
		return LoginAccount{}, false, err
	}
	return s.readLoginAccount(ctx, account)
}

// readLoginAccount 执行单次账号查询并将数据库整型 is_active 映射为布尔标志。
func (s OracleSessions) readLoginAccount(ctx context.Context, account string) (LoginAccount, bool, error) {
	var result LoginAccount
	var active int64
	err := s.DB.QueryRowContext(ctx, loginLookupSQL, sql.Named("account", account)).Scan(&result.UserID, &result.Username, &result.PasswordHash, &result.Status, &active)
	if errors.Is(err, sql.ErrNoRows) {
		return LoginAccount{}, false, nil
	}
	if err != nil {
		return LoginAccount{}, false, errSessionStore
	}
	result.Active = active == 1
	return result, true, nil
}
// TwoFactorEnabled 判断用户是否同时开启了 2FA 开关且存在有效的密钥启用时间。
func (s OracleSessions) TwoFactorEnabled(ctx context.Context, user int64) (bool, error) {
	var enabled int64
	var at sql.NullTime
	err := s.DB.QueryRowContext(ctx, twoFactorStatusSQL, sql.Named("user_id", user)).Scan(&enabled, &at)
	if errors.Is(err, sql.ErrNoRows) {
		return false, errSessionStore
	}
	if err != nil {
		return false, errSessionStore
	}
	return enabled != 0 && at.Valid, nil
}
// InsertLoginSession 在账号凭证锁保护的单一事务中完成可信设备认领、2FA 凭证消费、历史设备读取与会话入库。
func (s OracleSessions) InsertLoginSession(ctx context.Context, v LoginSession) (loginHistory, error) {
	var history loginHistory
	err := s.withLoginCredential(ctx, v.UserID, v.verifiedPasswordHash, func(tx *sql.Tx) error {
		// 免 2FA 可信设备路径：原子校验可信设备未过期/未撤销并刷新使用元数据，命中 0 行时回退 2FA。
		if v.trustedDeviceKey != "" {
			result, err := tx.ExecContext(ctx, claimTrustedDeviceSQL, sql.Named("user_id", v.UserID),
				sql.Named("device_fingerprint", v.trustedDeviceKey), sql.Named("device_info", truncateDevice(v.DeviceInfo)),
				sql.Named("ip_address", v.IPAddress), sql.Named("user_agent", v.UserAgent))
			if err != nil {
				return errSessionStore
			}
			count, err := result.RowsAffected()
			if err != nil || count > 1 {
				return errSessionStore
			}
			if count == 0 {
				return errTrustedDeviceUnavailable
			}
		}
		// 若本次登录经过 2FA 验证，则在同一事务内消费/写入因子完成记录（如恢复码、可信设备登记）。
		if v.factorCompletion != nil {
			if err := writeFactorCompletion(ctx, tx, v.UserID, *v.factorCompletion); err != nil {
				return err
			}
		}
		// 必须在 INSERT 新会话之前读取历史设备指纹和上次 IP，否则会把本次会话误计入历史。
		var err error
		history, err = readLoginHistory(ctx, tx, v)
		if err != nil {
			return err
		}
		return execLoginWrite(ctx, tx, insertLoginSessionSQL, sql.Named("session_id", v.SessionID), sql.Named("user_id", v.UserID), sql.Named("access_jti", v.AccessJTI), sql.Named("refresh_token_hash", v.RefreshHash), sql.Named("device_info", v.DeviceInfo), sql.Named("device_fingerprint", v.DeviceFingerprint), sql.Named("ip_address", v.IPAddress), sql.Named("user_agent", v.UserAgent), sql.Named("access_token_expires_at", oracleTimestampValue(v.AccessExpiresAt)), sql.Named("refresh_token_expires_at", oracleTimestampValue(v.RefreshExpiresAt)))
	})
	if err != nil {
		return loginHistory{}, err
	}
	return history, nil
}
// UpdateLastLogin 将指定用户的最后登录时间更新为数据库当前时间戳，并确认影响 1 行。
func (s OracleSessions) UpdateLastLogin(ctx context.Context, user int64) error {
	n, err := s.execute(ctx, updateLastLoginSQL, sql.Named("user_id", user))
	if err != nil || n != 1 {
		return errSessionStore
	}
	return nil
}
// SelfProfile 查询指定用户的登录自画像，兜底归一化默认头像、格式化 UTC 时间并装配自身关系字段。
func (s OracleSessions) SelfProfile(ctx context.Context, user int64) (SelfUser, bool, error) {
	var v SelfUser
	var email, avatar, display, bio, location, website, phone, birth, status, relation sql.NullString
	var verifiedAt, lastSeen, created, updated sql.NullTime
	var verified, active, followers, following, posts, likes sql.NullInt64
	err := s.DB.QueryRowContext(ctx, selfProfileSQL, sql.Named("viewer_id", user), sql.Named("user_id", user)).Scan(&v.UserID, &email, &v.Username, &avatar, &display, &bio, &location, &website, &phone, &birth, &verifiedAt, &verified, &active, &status, &followers, &following, &posts, &likes, &lastSeen, &created, &updated, &relation)
	if errors.Is(err, sql.ErrNoRows) {
		return SelfUser{}, false, nil
	}
	if err != nil {
		return SelfUser{}, false, errSessionStore
	}
	v.Email = email.String
	// 将旧版或空白默认头像路径统一归一化为 /storage/default-avatar.png，供后续存储策略二次重写。
	v.AvatarURL = strings.TrimSpace(avatar.String)
	if v.AvatarURL == "" || v.AvatarURL == "/default-avatar.png" || v.AvatarURL == "default-avatar.png" {
		v.AvatarURL = "/storage/default-avatar.png"
	}
	v.DisplayName = display.String
	v.Bio = bio.String
	v.Location = location.String
	v.Website = website.String
	v.Phone = phone.String
	v.Status = status.String
	if birth.Valid && birth.String != "" {
		v.BirthDate = &birth.String
	}
	v.EmailVerifiedAt = profileDate(verifiedAt)
	v.LastSeenAt = profileDate(lastSeen)
	v.IsVerified = verified.Int64
	v.IsActive = active.Int64
	v.FollowersCount = followers.Int64
	v.FollowingCount = following.Int64
	v.PostsCount = posts.Int64
	v.LikesCount = likes.Int64
	v.OnlineStatus = "online"
	if created.Valid {
		v.CreatedAt = created.Time.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	if updated.Valid {
		v.UpdatedAt = updated.Time.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	rel := relation.String
	if rel == "" {
		rel = "none"
	}
	v.Relationship = SelfRelationship{IsSelf: rel == "self", IsFollowing: rel == "following" || rel == "mutual_follow", IsBlocked: rel == "blocked_by", IsBlocking: rel == "blocking", Relation: rel}
	return v, true, nil
}
// profileDate 将数据库可空时间值格式化为毫秒精度 UTC ISO-8601 字符串指针，空值返回 nil。
func profileDate(value sql.NullTime) *string {
	if !value.Valid {
		return nil
	}
	text := value.Time.UTC().Format("2006-01-02T15:04:05.000Z")
	return &text
}
