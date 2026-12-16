// 本文件实现 Passkey 的 Oracle 数据持久化层（oraclePasskeys）与通用认证事务包装（authTransaction）。
// 核心职责：校验 passkey-auth 功能表结构完整性、原子存取并一次性消费挑战状态、在行级锁事务内完成凭证登记与登录验签、
// 自动解封已过期封禁账号，以及在删除最后一个 Passkey 时校验是否保留密码或 GitHub 登录方式以防账号锁死。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// passkeyChallengeKey 唯一标识一条 Passkey 挑战及其绑定上下文（注册挑战绑定到发起会话）。
type passkeyChallengeKey struct {
	id, purpose string
	owner       auth.Claims
}

// binds 构造挑战存取与消费 SQL 的命名绑定参数；
// 注册挑战将 owner_user_id 与 owner_session_id 钉死在发起者当前会话，登录挑战则保持为 NULL（可发现登录）。
func (key passkeyChallengeKey) binds() []any {
	var owner, session any
	if key.purpose == passkeyRegister {
		owner, session = key.owner.UserID, key.owner.SessionID
	}
	return []any{
		sql.Named("challenge_id", key.id), sql.Named("purpose", key.purpose), sql.Named("issuer", passkeyIssuer),
		sql.Named("owner_user_id", owner), sql.Named("owner_session_id", session),
	}
}

// passkeyState 封装持久化保存的挑战原文与序列化后的 go-webauthn SessionData。
type passkeyState struct{ challenge, data string }

// passkeyPersistence 抽象单次请求内 Passkey 所需的全部数据库读写操作。
type passkeyPersistence interface {
	owner(context.Context, int64) (passkeyOwner, error)
	list(context.Context, int64) ([]passkeyCredentialInfo, error)
	storeChallenge(context.Context, passkeyChallengeKey, passkeyState) error
	consumeChallenge(context.Context, passkeyChallengeKey) (passkeyState, error)
	storeCredential(context.Context, auth.Claims, passkeyCredential) (passkeyCredentialInfo, error)
	useCredential(context.Context, int64, string, func(passkeyCredential) (passkeyUse, error)) (LoginAccount, error)
	remove(context.Context, int64, string) error
}

// passkeyStore 由 SessionRepository 可选实现，用于按需打开已通过 Schema 校验的 Passkey 仓储会话。
type passkeyStore interface {
	openPasskeys(context.Context) (passkeyPersistence, func(), error)
}

// oraclePasskeys 基于单条独占 *sql.Conn 实现 passkeyPersistence。
type oraclePasskeys struct{ conn *sql.Conn }

// openPasskeys 申请独占连接并校验 passkey-auth 功能 Schema 目录；
// 若数据库未完成 Passkey 迁移则立即关闭连接并返回 errPasskeyUnavailable（HTTP 503）。
func (s OracleSessions) openPasskeys(ctx context.Context) (passkeyPersistence, func(), error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, nil, errSessionStore
	}
	closeConn := func() { _ = conn.Close() }
	var catalog schemaCatalog
	if json.Unmarshal(contracts.PasskeyAuthSchemaCatalog, &catalog) != nil ||
		validateFeatureSchema(ctx, conn, catalog, "passkey-auth") != nil {
		closeConn()
		return nil, nil, errPasskeyUnavailable
	}
	return oraclePasskeys{conn}, closeConn, nil
}

// authTxStarter 抽象支持开启事务的连接或连接池，便于复用与单测替换。
type authTxStarter interface {
	BeginTx(context.Context, *sql.TxOptions) (*sql.Tx, error)
}

// authTransaction 泛型事务包装器：执行 work 并在成功时提交；
// 失败时显式回滚，若回滚本身返回非 ErrTxDone 错误则升级为 errSessionStore，确保不隐藏连接异常。
func authTransaction[T any](ctx context.Context, conn authTxStarter, work func(*sql.Tx) (T, error)) (T, error) {
	var zero T
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return zero, errSessionStore
	}
	defer tx.Rollback()
	value, err := work(tx)
	if err != nil {
		if rollbackErr := tx.Rollback(); rollbackErr != nil && !errors.Is(rollbackErr, sql.ErrTxDone) {
			return zero, errSessionStore
		}
		return zero, err
	}
	if err := tx.Commit(); err != nil {
		return zero, errSessionStore
	}
	return value, nil
}

// readPasskeyOwner 按 user_id 读取账号基础认证信息（含活跃标记、状态与密码哈希），不校验账号是否可用。
func readPasskeyOwner(ctx context.Context, db publicProfileQueryer, id int64) (passkeyOwner, error) {
	var owner passkeyOwner
	var password, display sql.NullString
	var active int
	err := db.QueryRowContext(ctx, passkeyAuth.SQL["owner"], sql.Named("user_id", id)).
		Scan(&owner.UserID, &owner.Username, &display, &password, &active, &owner.Status)
	if errors.Is(err, sql.ErrNoRows) {
		return owner, errPasskeyOwner
	}
	if err != nil || owner.UserID != id {
		return owner, errSessionStore
	}
	owner.PasswordHash, owner.display, owner.Active = password.String, display.String, active == 1
	return owner, nil
}

// owner 读取 Passkey 持有者信息并校验其处于活跃正常状态（Active && status == "active"）。
func (s oraclePasskeys) owner(ctx context.Context, id int64) (passkeyOwner, error) {
	user, err := readPasskeyOwner(ctx, s.conn, id)
	if err == nil && (!user.Active || user.Status != "active") {
		err = errPasskeyOwner
	}
	return user, err
}

// readPasskeyList 查询指定用户已登记的全部 Passkey 摘要列表，并格式化创建与最近使用时间。
func readPasskeyList(ctx context.Context, db schemaQueryer, owner int64) ([]passkeyCredentialInfo, error) {
	rows, err := db.QueryContext(ctx, passkeyAuth.SQL["credentialList"], sql.Named("user_id", owner))
	if err != nil {
		return nil, errSessionStore
	}
	defer rows.Close()
	items := []passkeyCredentialInfo{}
	for rows.Next() {
		var item passkeyCredentialInfo
		var created, used sql.NullTime
		if err := rows.Scan(&item.ID, &item.Label, &created, &used); err != nil || !created.Valid {
			return nil, errSessionStore
		}
		item.Created, item.LastUsed = *profileDate(created), profileDate(used)
		items = append(items, item)
	}
	if rows.Err() != nil || rows.Close() != nil {
		return nil, errSessionStore
	}
	return items, nil
}

// list 返回指定用户的 Passkey 列表。
func (s oraclePasskeys) list(ctx context.Context, owner int64) ([]passkeyCredentialInfo, error) {
	return readPasskeyList(ctx, s.conn, owner)
}

// storeChallenge 在同一事务内先清理过期挑战行，再插入新挑战及 TTL，控制挑战表体积并保证写入原子性。
func (s oraclePasskeys) storeChallenge(ctx context.Context, key passkeyChallengeKey, state passkeyState) error {
	_, err := authTransaction(ctx, s.conn, func(tx *sql.Tx) (struct{}, error) {
		var zero struct{}
		if _, err := tx.ExecContext(ctx, passkeyAuth.SQL["challengePrune"]); err != nil {
			return zero, errSessionStore
		}
		binds := append(key.binds(), sql.Named("challenge", state.challenge), sql.Named("engine_state", state.data),
			sql.Named("ttl_seconds", passkeyAuth.TTLSeconds))
		return zero, writeOneChatRow(ctx, tx, passkeyAuth.SQL["challengeInsert"], binds...)
	})
	return err
}

// consumeChallenge 通过行锁读取匹配未过期挑战并立即删除，保证同一 challenge_id 在并发请求下至多被消费一次。
func (s oraclePasskeys) consumeChallenge(ctx context.Context, key passkeyChallengeKey) (passkeyState, error) {
	return authTransaction(ctx, s.conn, func(tx *sql.Tx) (passkeyState, error) {
		var state passkeyState
		var engine sql.NullString
		err := tx.QueryRowContext(ctx, passkeyAuth.SQL["challengeLock"], key.binds()...).Scan(&state.challenge, &engine)
		if errors.Is(err, sql.ErrNoRows) {
			return state, errPasskeyProof
		}
		if err != nil {
			return state, errSessionStore
		}
		state.data = engine.String
		err = writeOneChatRow(ctx, tx, passkeyAuth.SQL["challengeDelete"], sql.Named("challenge_id", key.id))
		return state, err
	})
}

// lockActiveAuthOwner 在事务内锁定活跃用户行并返回其密码哈希，用于串行化凭证注册与删除时的安全校验。
func lockActiveAuthOwner(ctx context.Context, tx *sql.Tx, id int64) (string, error) {
	var hash sql.NullString
	var found int64
	err := tx.QueryRowContext(ctx, passkeyAuth.SQL["lockOwner"], sql.Named("user_id", id)).Scan(&found, &hash)
	if errors.Is(err, sql.ErrNoRows) {
		return "", errPasskeyOwner
	}
	if err != nil || id != found {
		return "", errSessionStore
	}
	return hash.String, nil
}

// lockPasskeyCredential 在事务内按 credential_id 读取并锁定单条 Passkey 凭证记录。
func lockPasskeyCredential(ctx context.Context, tx *sql.Tx, id string) (passkeyCredential, error) {
	var c passkeyCredential
	var created, used sql.NullTime
	var eligible, back int64
	err := tx.QueryRowContext(ctx, passkeyAuth.SQL["credentialRead"], sql.Named("credential_id", id)).
		Scan(&c.ID, &c.owner, &c.x, &c.y, &c.count, &eligible, &back, &c.Label, &created, &used)
	if errors.Is(err, sql.ErrNoRows) {
		return c, errPasskeyProof
	}
	if err != nil || c.ID != id || !created.Valid {
		return c, errSessionStore
	}
	c.eligible, c.back = eligible == 1, back == 1
	c.Created, c.LastUsed = *profileDate(created), profileDate(used)
	return c, nil
}

// passkeyFlag 将布尔标志转换为 Oracle 数值型 1/0。
func passkeyFlag(value bool) int {
	if value {
		return 1
	}
	return 0
}

// storeCredential 在事务内落库新注册的 Passkey 凭证：
// 先锁活跃用户并二次 Touch 校验当前会话未被并发吊销，再插入凭证（ORA-00001 唯一键冲突映射为 409），最后回读数据库生成的时间戳。
func (s oraclePasskeys) storeCredential(ctx context.Context, claims auth.Claims, c passkeyCredential) (passkeyCredentialInfo, error) {
	return authTransaction(ctx, s.conn, func(tx *sql.Tx) (passkeyCredentialInfo, error) {
		var zero passkeyCredentialInfo
		if _, err := lockActiveAuthOwner(ctx, tx, claims.UserID); err != nil {
			return zero, err
		}
		user := sql.Named("user_id", claims.UserID)
		// 事务内再次核验会话未失效且待写入凭证归属当前用户，防止会话登出与注册并发竞态。
		touched, err := postTxExecute(ctx, tx, TouchSQL, user, sql.Named("session_id", claims.SessionID), sql.Named("access_jti", claims.JTI))
		if err != nil || touched > 1 {
			return zero, errSessionStore
		}
		if touched == 0 || c.owner != claims.UserID {
			return zero, errPasskeyProof
		}
		result, err := tx.ExecContext(ctx, passkeyAuth.SQL["credentialInsert"], sql.Named("credential_id", c.ID), user,
			sql.Named("public_x", c.x), sql.Named("public_y", c.y), sql.Named("sign_count", int64(c.count)),
			sql.Named("backup_eligible", passkeyFlag(c.eligible)), sql.Named("backed_up", passkeyFlag(c.back)), sql.Named("label", c.Label))
		if oracleErrorCode(err, "ORA-00001") {
			return zero, errPasskeyConflict
		}
		if err != nil {
			return zero, errSessionStore
		}
		if affected, err := result.RowsAffected(); err != nil || affected != 1 {
			return zero, errSessionStore
		}
		stored, err := lockPasskeyCredential(ctx, tx, c.ID)
		if err != nil {
			return zero, errSessionStore
		}
		return stored.passkeyCredentialInfo, nil
	})
}

// useCredential 在事务内以固定加锁顺序（先用户行、再凭证行，避免死锁）验证并消费一次 Passkey 登录断言：
// 核对归属后执行回调 verify 验证签名与 SignCount，检查账号状态（含过期封禁自动恢复），并原子更新最新计数器与备份标志。
func (s oraclePasskeys) useCredential(ctx context.Context, owner int64, id string, verify func(passkeyCredential) (passkeyUse, error)) (LoginAccount, error) {
	return authTransaction(ctx, s.conn, func(tx *sql.Tx) (LoginAccount, error) {
		user := sql.Named("user_id", owner)
		var locked int64
		err := tx.QueryRowContext(ctx, lockLoginUserSQL, user).Scan(&locked)
		if errors.Is(err, sql.ErrNoRows) {
			return LoginAccount{}, errPasskeyProof
		}
		if err != nil || locked != owner {
			return LoginAccount{}, errSessionStore
		}
		credential, err := lockPasskeyCredential(ctx, tx, id)
		if err != nil {
			return LoginAccount{}, err
		}
		if credential.owner != owner {
			return LoginAccount{}, errPasskeyProof
		}
		used, err := verify(credential)
		if err != nil {
			return LoginAccount{}, err
		}
		account, err := readVerifiedAuthAccount(ctx, tx, owner)
		if err != nil {
			return LoginAccount{}, err
		}
		err = writeOneChatRow(ctx, tx, passkeyAuth.SQL["credentialUse"], user, sql.Named("credential_id", id),
			sql.Named("sign_count", int64(used.count)), sql.Named("backed_up", passkeyFlag(used.back)))
		return account, err
	})
}

// readVerifiedAuthAccount 读取已完成认证的用户状态；若账号处于 suspended 且封禁已到期则自动恢复后再二次核验。
func readVerifiedAuthAccount(ctx context.Context, tx *sql.Tx, owner int64) (LoginAccount, error) {
	account, err := readPasskeyOwner(ctx, tx, owner)
	if err != nil {
		return LoginAccount{}, err
	}
	// 对暂时封禁的账号尝试按过期封禁策略解封，然后重新读取最新状态。
	if !account.Active && account.Status == "suspended" {
		if err := restoreExpiredBanLocked(ctx, tx, sql.Named("user_id", owner)); err != nil {
			return LoginAccount{}, err
		}
		account, err = readPasskeyOwner(ctx, tx, owner)
		if err != nil {
			return LoginAccount{}, err
		}
	}
	if !account.Active || account.Status != "active" {
		return LoginAccount{}, errPasskeyOwner
	}
	return account.LoginAccount, nil
}

// remove 在事务内删除指定用户的 Passkey 凭证：
// 加锁校验凭证归属后，若待删除凭证是用户最后一把 Passkey，则必须存在可用密码或 GitHub 绑定，否则拒绝删除（409）。
func (s oraclePasskeys) remove(ctx context.Context, owner int64, id string) error {
	_, err := authTransaction(ctx, s.conn, func(tx *sql.Tx) (struct{}, error) {
		var zero struct{}
		hash, err := lockActiveAuthOwner(ctx, tx, owner)
		if err != nil {
			return zero, err
		}
		items, err := readPasskeyList(ctx, tx, owner)
		if err != nil {
			return zero, err
		}
		if !slices.ContainsFunc(items, func(item passkeyCredentialInfo) bool { return item.ID == id }) {
			return zero, errPasskeyMissing
		}
		// 仅剩最后一把 Passkey 且未设置合法密码哈希时，检查是否绑定了 GitHub 作为兜底登录手段。
		if len(items) == 1 && !passkeyPasswordHash.MatchString(hash) {
			link, err := readGitHubLinkForUser(ctx, tx, owner, true)
			if err != nil {
				return zero, err
			}
			if link == nil {
				return zero, errPasskeyLast
			}
		}
		err = writeOneChatRow(ctx, tx, passkeyAuth.SQL["credentialDelete"], sql.Named("credential_id", id), sql.Named("user_id", owner))
		return zero, err
	})
	return err
}
