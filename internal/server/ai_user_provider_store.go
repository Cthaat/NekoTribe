// ai_user_provider_store.go 负责用户个人 AI 服务商配置的 Oracle 数据库持久化实现，
// 包含特性 schema 校验、读取期字段防御校验以及基于用户行锁的事务化保存与删除。
// 关键不变量：所有写入通过 editUserProvider 在单连接事务中锁定归属用户行，确保修订号递增与密文替换串行原子执行。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// userProviderReader 抽象个人 AI 服务商的只读接口，供写作助手等业务模块按需查询。
type userProviderReader interface {
	readUserProvider(context.Context, int64) (*userProviderRecord, error)
}

// userProviderStore 扩展只读接口，提供个人 AI 服务商配置的保存与删除能力。
type userProviderStore interface {
	userProviderReader
	saveUserProvider(context.Context, int64, userProviderSettings, userProviderInput) (userProviderRecord, error)
	deleteUserProvider(context.Context, int64) error
}

// verifyUserProviderSchema 对照嵌入的 schema 目录校验当前数据库是否具备 ai-user-provider 表结构。
func verifyUserProviderSchema(ctx context.Context, conn *sql.Conn) error {
	var catalog schemaCatalog
	if json.Unmarshal(contracts.AIUserProviderSchemaCatalog, &catalog) != nil || validateFeatureSchema(ctx, conn, catalog, "ai-user-provider") != nil {
		return errUserProviderUnavailable
	}
	return nil
}

// readUserProviderRow 按用户 ID 查询个人服务商记录，并对库内存储的枚举、模型名、修订号与开关标志做完整性校验。
func readUserProviderRow(ctx context.Context, db publicProfileQueryer, user int64) (*userProviderRecord, error) {
	var record userProviderRecord
	var enabled int64
	err := db.QueryRowContext(ctx, userProviderContract.SQL["read"], sql.Named("user_id", user)).Scan(&record.Preset, &record.BaseURL,
		&record.Model, &record.SecretBox, &enabled, &record.Revision)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil || (record.Preset != "default" && record.Preset != "provided") || record.BaseURL == "" ||
		!validUserProviderModel(record.Model) || record.Revision < 1 || record.Revision > maxUserProviderRevision ||
		(enabled != 0 && enabled != 1) {
		return nil, errUserProviderUnavailable
	}
	record.Enabled = enabled == 1
	return &record, nil
}

// readUserProvider 在独立连接上验证 schema 后读取用户的个人 AI 服务商记录。
func (s OracleSessions) readUserProvider(ctx context.Context, user int64) (record *userProviderRecord, err error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, errUserProviderUnavailable
	}
	defer func() {
		if conn.Close() != nil {
			record, err = nil, errUserProviderUnavailable
		}
	}()
	if err := verifyUserProviderSchema(ctx, conn); err != nil {
		return nil, err
	}
	return readUserProviderRow(ctx, conn, user)
}

// saveUserProvider 保存或更新指定用户的个人 AI 服务商配置。
func (s OracleSessions) saveUserProvider(ctx context.Context, user int64, settings userProviderSettings, input userProviderInput) (userProviderRecord, error) {
	return s.saveUserProviderOperation(ctx, user, settings, input, verifyUserProviderSchema)
}

// saveUserProviderOperation 在可注入 schema 校验器的用户行锁事务中读取旧记录、加密生成新修订并落库。
func (s OracleSessions) saveUserProviderOperation(ctx context.Context, user int64, settings userProviderSettings, input userProviderInput, verify func(context.Context, *sql.Conn) error) (userProviderRecord, error) {
	var result userProviderRecord
	err := s.editUserProvider(ctx, user, verify, func(tx *sql.Tx) error {
		previous, err := readUserProviderRow(ctx, tx, user)
		if err != nil {
			return err
		}
		record, err := settings.update(user, input, previous)
		if err != nil {
			return err
		}
		enabled := 0
		if record.Enabled {
			enabled = 1
		}
		count, err := postTxExecute(ctx, tx, userProviderContract.SQL["save"], sql.Named("user_id", user), sql.Named("preset_id", record.Preset),
			sql.Named("base_url", record.BaseURL), sql.Named("model_name", record.Model), sql.Named("secret_box", record.SecretBox),
			sql.Named("enabled", enabled), sql.Named("revision", record.Revision))
		if err != nil || count != 1 {
			return errUserProviderUnavailable
		}
		result = record
		return nil
	})
	if err != nil {
		return userProviderRecord{}, err
	}
	return result, nil
}

// deleteUserProvider 在用户行锁事务内幂等删除该用户的个人 AI 服务商记录（允许影响 0 或 1 行）。
func (s OracleSessions) deleteUserProvider(ctx context.Context, user int64) error {
	return s.editUserProvider(ctx, user, verifyUserProviderSchema, func(tx *sql.Tx) error {
		count, err := postTxExecute(ctx, tx, userProviderContract.SQL["delete"], sql.Named("user_id", user))
		if err != nil || count < 0 || count > 1 {
			return errUserProviderUnavailable
		}
		return nil
	})
}

// editUserProvider 在同一数据库连接内串联 schema 校验、事务开启、锁定活跃归属用户行、回调写入与事务提交。
// Credentials are bound and updated using a single connection and an active-owner row lock.
func (s OracleSessions) editUserProvider(ctx context.Context, user int64, verify func(context.Context, *sql.Conn) error, edit func(*sql.Tx) error) (err error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return errUserProviderUnavailable
	}
	defer func() {
		if conn.Close() != nil {
			err = errUserProviderUnavailable
		}
	}()
	if err := verify(ctx, conn); err != nil {
		return err
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return errUserProviderUnavailable
	}
	defer tx.Rollback()
	// 锁定归属用户主行以验证用户仍处于有效状态，并串行化并发的配置保存与删除请求。
	var owner int64
	if err := tx.QueryRowContext(ctx, userProviderContract.SQL["lock_user"], sql.Named("user_id", user)).Scan(&owner); err != nil || owner != user {
		return errUserProviderUnavailable
	}
	if err := edit(tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return errUserProviderUnavailable
	}
	return nil
}
