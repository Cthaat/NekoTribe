// 本文件实现 GitHub OAuth 流程状态机与账号绑定关系的 Oracle 持久化仓储层。
// 在打开仓储前会按契约校验数据库 Schema，所有状态推进、绑定与解绑均在事务与行锁保护下完成。
// 关键不变量：state 与 flow_key 仅持久化哈希值；解绑时强制确保账号仍保留密码或 Passkey 登录途径。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// githubFlowOwner 标识一次 OAuth 流程的业务用途（login/link）及绑定场景下的归属会话声明。
type githubFlowOwner struct {
	purpose string
	claims  auth.Claims
}

// binds 构造 SQL 命名参数：仅绑定流程写入归属用户与会话 ID，登录流程置 NULL。
func (owner githubFlowOwner) binds() []any {
	var id, session any
	if owner.purpose == githubLinkPurpose {
		id, session = owner.claims.UserID, owner.claims.SessionID
	}
	return []any{sql.Named("purpose", owner.purpose), sql.Named("owner_user_id", id), sql.Named("owner_session_id", session)}
}

// githubCallbackClaim 表示回调阶段成功认领后提取的流程 ID 与 PKCE verifier。
type githubCallbackClaim struct{ flowID, verifier string }

// githubOAuthLink 表示用户与 GitHub 身份之间的持久化绑定记录。
type githubOAuthLink struct {
	githubIdentity
	userID   int64
	LinkedAt string `json:"linked_at"`
}

// githubOAuthPersistence 定义 GitHub OAuth 流程生命周期与账号绑定管理的持久化契约。
type githubOAuthPersistence interface {
	begin(context.Context, githubFlowOwner, githubFlowSecrets) error
	claimCallback(context.Context, string) (githubCallbackClaim, error)
	finishCallback(context.Context, string, githubIdentity) error
	complete(context.Context, githubFlowOwner, string, string) (githubIdentity, bool, error)
	linkForUser(context.Context, int64) (*githubOAuthLink, error)
	link(context.Context, auth.Claims, githubIdentity) (*githubOAuthLink, error)
	unlink(context.Context, auth.Claims) error
	loginAccount(context.Context, githubIdentity) (LoginAccount, error)
}

// githubOAuthStore 由主会话仓储实现，用于在每次请求前按需校验 Schema 并打开 OAuth 仓储。
type githubOAuthStore interface {
	openGitHubOAuth(context.Context) (githubOAuthPersistence, error)
}

// oracleGitHubOAuth 封装基于 Oracle 数据库的 GitHub OAuth 持久化实现。
type oracleGitHubOAuth struct{ db *sql.DB }

// openGitHubOAuth 校验 github-oauth 特征表结构是否已就绪，未迁移或结构不符时返回不可用错误。
func (s OracleSessions) openGitHubOAuth(ctx context.Context) (githubOAuthPersistence, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, errGitHubUnavailable
	}
	defer conn.Close()
	var catalog schemaCatalog
	if json.Unmarshal(contracts.GitHubOAuthSchemaCatalog, &catalog) != nil ||
		validateFeatureSchema(ctx, conn, catalog, "github-oauth") != nil {
		return nil, errGitHubUnavailable
	}
	return oracleGitHubOAuth{s.DB}, nil
}

// begin 在同一事务中清理过期流程并写入新流程记录（仅存储 state 与 flow_key 的单向哈希）。
func (s oracleGitHubOAuth) begin(ctx context.Context, owner githubFlowOwner, flow githubFlowSecrets) error {
	_, err := authTransaction(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		var zero struct{}
		if _, err := tx.ExecContext(ctx, githubOAuth.SQL["prune"]); err != nil {
			return zero, errSessionStore
		}
		binds := append(owner.binds(), sql.Named("flow_id", flow.id), sql.Named("state_hash", refreshHash(flow.state)),
			sql.Named("flow_key_hash", refreshHash(flow.key)), sql.Named("pkce_verifier", flow.verifier),
			sql.Named("ttl_seconds", githubOAuth.TTLSeconds))
		return zero, writeOneChatRow(ctx, tx, githubOAuth.SQL["begin"], binds...)
	})
	return err
}

// claimCallback 按 state 哈希加行锁查出待回调流程并将其状态推进为 checking，确保单个回调只被认领一次。
func (s oracleGitHubOAuth) claimCallback(ctx context.Context, state string) (githubCallbackClaim, error) {
	return authTransaction(ctx, s.db, func(tx *sql.Tx) (githubCallbackClaim, error) {
		var claim githubCallbackClaim
		var verifier sql.NullString
		err := tx.QueryRowContext(ctx, githubOAuth.SQL["callbackLock"], sql.Named("state_hash", refreshHash(state))).
			Scan(&claim.flowID, &verifier)
		if errors.Is(err, sql.ErrNoRows) {
			return claim, errGitHubUnverified
		}
		if err != nil || !validGitHubNonce(claim.flowID) {
			return claim, errSessionStore
		}
		claim.verifier = verifier.String
		affected, err := postTxExecute(ctx, tx, githubOAuth.SQL["callbackClaim"], sql.Named("flow_id", claim.flowID))
		if err != nil || affected > 1 {
			return claim, errSessionStore
		}
		if affected != 1 {
			return claim, errGitHubUnverified
		}
		return claim, nil
	})
}

// finishCallback 写入回调阶段的最终验证结果（身份非空记 verified，否则记 failed），要求恰好影响 1 行。
func (s oracleGitHubOAuth) finishCallback(ctx context.Context, flowID string, id githubIdentity) error {
	status := "failed"
	var githubID, login any
	if id.ID != "" {
		status, githubID, login = "verified", id.ID, id.Login
	}
	_, err := authTransaction(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		var zero struct{}
		affected, err := postTxExecute(ctx, tx, githubOAuth.SQL["callbackFinish"], sql.Named("flow_id", flowID),
			sql.Named("status", status), sql.Named("github_user_id", githubID), sql.Named("github_login", login))
		if err != nil || affected > 1 {
			return zero, errSessionStore
		}
		if affected != 1 {
			return zero, errGitHubUnverified
		}
		return zero, nil
	})
	return err
}

// complete 校验归属关系与 flow_key 哈希并锁定流程：
// 回调仍在等待或校验中时直接返回 pending=true 且不消费记录；否则一次性消费该流程并仅在 verified 时返回身份。
func (s oracleGitHubOAuth) complete(ctx context.Context, owner githubFlowOwner, flowID, key string) (githubIdentity, bool, error) {
	var id githubIdentity
	var status string
	_, err := authTransaction(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		var zero struct{}
		var nullableID, login sql.NullString
		binds := append(owner.binds(), sql.Named("flow_id", flowID), sql.Named("flow_key_hash", refreshHash(key)))
		err := tx.QueryRowContext(ctx, githubOAuth.SQL["completeLock"], binds...).Scan(&status, &nullableID, &login)
		if errors.Is(err, sql.ErrNoRows) {
			return zero, errGitHubUnverified
		}
		if err != nil {
			return zero, errSessionStore
		}
		// 回调尚未落盘时保留流程记录，等待客户端后续轮询。
		if status == "pending" || status == "checking" {
			return zero, nil
		}
		// 无论 verified 还是 failed 均立刻消费流程，避免凭据被重复提交。
		id = githubIdentity{nullableID.String, login.String}
		affected, err := postTxExecute(ctx, tx, githubOAuth.SQL["completeConsume"], sql.Named("flow_id", flowID))
		if err != nil || affected > 1 {
			return zero, errSessionStore
		}
		if affected != 1 {
			return zero, errGitHubUnverified
		}
		return zero, nil
	})
	if err != nil {
		return githubIdentity{}, false, err
	}
	if status == "pending" || status == "checking" {
		return githubIdentity{}, true, nil
	}
	if status != "verified" || !validGitHubIdentity(id) {
		return githubIdentity{}, false, errGitHubUnverified
	}
	return id, false, nil
}

// readGitHubLink 执行单条绑定查询并校验时间与 GitHub 身份字段；missingTableOK 为真时容忍表未创建（ORA-00942）。
func readGitHubLink(ctx context.Context, db publicProfileQueryer, statement string, param sql.NamedArg, missingTableOK bool) (*githubOAuthLink, error) {
	var link githubOAuthLink
	var linked sql.NullTime
	err := db.QueryRowContext(ctx, statement, param).Scan(&link.userID, &link.ID, &link.Login, &linked)
	if errors.Is(err, sql.ErrNoRows) || missingTableOK && oracleErrorCode(err, "ORA-00942") {
		return nil, nil
	}
	if err != nil || !linked.Valid || !validGitHubIdentity(link.githubIdentity) {
		return nil, errSessionStore
	}
	link.LinkedAt = *profileDate(linked)
	return &link, nil
}

// readGitHubLinkForUser 按站内用户 ID 查询当前 GitHub 绑定记录。
func readGitHubLinkForUser(ctx context.Context, db publicProfileQueryer, userID int64, missingTableOK bool) (*githubOAuthLink, error) {
	return readGitHubLink(ctx, db, githubOAuth.SQL["linkForUser"], sql.Named("user_id", userID), missingTableOK)
}

// linkForUser 对外提供当前用户的 GitHub 绑定查询（要求表必须存在）。
func (s oracleGitHubOAuth) linkForUser(ctx context.Context, userID int64) (*githubOAuthLink, error) {
	return readGitHubLinkForUser(ctx, s.db, userID, false)
}

// link 在事务内为当前活跃账号创建 GitHub 绑定：
// 先锁用户行并校验会话仍有效；若已绑定同一 GitHub 账号则幂等返回，绑定不同账号或触发唯一键冲突时返回冲突错误。
func (s oracleGitHubOAuth) link(ctx context.Context, claims auth.Claims, id githubIdentity) (*githubOAuthLink, error) {
	return authTransaction(ctx, s.db, func(tx *sql.Tx) (*githubOAuthLink, error) {
		if _, err := lockActiveAuthOwner(ctx, tx, claims.UserID); err != nil {
			return nil, err
		}
		if err := ensureGitHubSession(ctx, tx, claims); err != nil {
			return nil, err
		}
		existing, err := readGitHubLinkForUser(ctx, tx, claims.UserID, false)
		if err != nil {
			return nil, err
		}
		if existing != nil {
			if existing.ID != id.ID {
				return nil, errGitHubConflict
			}
			return existing, nil
		}
		result, err := tx.ExecContext(ctx, githubOAuth.SQL["linkCreate"], sql.Named("user_id", claims.UserID),
			sql.Named("github_user_id", id.ID), sql.Named("github_login", id.Login))
		// 捕获唯一约束冲突（如该 GitHub 账号已绑定至其他用户），转为业务冲突错误。
		if oracleErrorCode(err, "ORA-00001") {
			return nil, errGitHubConflict
		}
		if err != nil {
			return nil, errSessionStore
		}
		if count, err := result.RowsAffected(); err != nil || count != 1 {
			return nil, errSessionStore
		}
		link, err := readGitHubLinkForUser(ctx, tx, claims.UserID, false)
		if err != nil || link == nil || link.ID != id.ID {
			return nil, errSessionStore
		}
		return link, nil
	})
}

// ensureGitHubSession 在写事务内通过 TouchSQL 复核发起操作的会话未过期且未撤销。
func ensureGitHubSession(ctx context.Context, tx *sql.Tx, claims auth.Claims) error {
	affected, err := postTxExecute(ctx, tx, TouchSQL, sql.Named("user_id", claims.UserID),
		sql.Named("session_id", claims.SessionID), sql.Named("access_jti", claims.JTI))
	if err != nil || affected > 1 {
		return errSessionStore
	}
	if affected != 1 {
		return errGitHubUnverified
	}
	return nil
}

// unlink 解除当前用户的 GitHub 绑定；若账号无本地密码哈希且无可用 Passkey，则拒绝解绑以防账号锁死。
func (s oracleGitHubOAuth) unlink(ctx context.Context, claims auth.Claims) error {
	_, err := authTransaction(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		var zero struct{}
		hash, err := lockActiveAuthOwner(ctx, tx, claims.UserID)
		if err != nil {
			return zero, err
		}
		if err := ensureGitHubSession(ctx, tx, claims); err != nil {
			return zero, err
		}
		link, err := readGitHubLinkForUser(ctx, tx, claims.UserID, false)
		if err != nil {
			return zero, err
		}
		if link == nil {
			return zero, errGitHubMissing
		}
		user := sql.Named("user_id", claims.UserID)
		// 账号没有可用本地密码时，必须至少保留一把 Passkey 才能允许移除 GitHub 登录方式。
		if !passkeyPasswordHash.MatchString(hash) {
			var count int64
			err := tx.QueryRowContext(ctx, githubOAuth.SQL["passkeyCount"], user).Scan(&count)
			// 若环境尚未创建 Passkey 表（ORA-00942），视为 0 把 Passkey，继续走防锁死拦截。
			if err != nil && !oracleErrorCode(err, "ORA-00942") {
				return zero, errSessionStore
			}
			if count < 1 {
				return zero, errPasskeyLast
			}
		}
		return zero, writeOneChatRow(ctx, tx, githubOAuth.SQL["linkRemove"], user)
	})
	return err
}

// loginAccount 根据已验证的 GitHub 身份定位并锁定对应的活跃用户，二次复核绑定未在并发中被改绑后返回登录账号。
func (s oracleGitHubOAuth) loginAccount(ctx context.Context, identity githubIdentity) (LoginAccount, error) {
	return authTransaction(ctx, s.db, func(tx *sql.Tx) (LoginAccount, error) {
		var zero LoginAccount
		stmt, id := githubOAuth.SQL["linkForGitHub"], sql.Named("github_user_id", identity.ID)
		link, err := readGitHubLink(ctx, tx, stmt, id, false)
		if err != nil {
			return zero, err
		}
		if link == nil {
			return zero, errGitHubUnverified
		}
		user := sql.Named("user_id", link.userID)
		var locked int64
		err = tx.QueryRowContext(ctx, lockLoginUserSQL, user).Scan(&locked)
		if errors.Is(err, sql.ErrNoRows) {
			return zero, errPasskeyOwner
		}
		if err != nil || locked != link.userID {
			return zero, errSessionStore
		}
		// 锁定目标用户行后再重读绑定关系，防止并发解绑或换绑导致的 TOCTOU 登录越权。
		current, err := readGitHubLink(ctx, tx, stmt, id, false)
		if err != nil {
			return zero, err
		}
		if current == nil || current.userID != locked {
			return zero, errGitHubUnverified
		}
		return readVerifiedAuthAccount(ctx, tx, locked)
	})
}
