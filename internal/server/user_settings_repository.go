// 本文件实现用户设置在 Oracle 数据库中的读取、幂等初始化与局部更新仓储逻辑。
// 上游由 user_settings_route.go 调用 GetUserSettings / PatchUserSettings；
// 下游依赖 contracts.UserSettingsSchemaCatalog 做运行时表结构校验，并调用 settingsUpdateStatement 构造更新 SQL。
// 核心不变量：每次操作前验证表结构契约，在事务内先锁 n_users 用户行再 MERGE 初始化 n_user_settings，
// 从而串行化同一用户的并发读写并防止出现重复行或脏状态。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// 用户设置仓储层哨兵错误，由路由层映射为 HTTP 503（schema 缺失）或 404（用户/设置行不存在）。
var errSettingsSchema = errors.New("user settings schema unavailable")
var errSettingsUserMissing = errors.New("user settings user missing")
var errSettingsMissing = errors.New("user settings row missing")

// userSettings 表示返回给前端的完整用户安全、隐私、通知与 AI 情感分析设置快照。
type userSettings struct {
	UserID                         int64   `json:"user_id"`
	TwoFactorEnabled               bool    `json:"two_factor_enabled"`
	LoginAlerts                    bool    `json:"login_alerts"`
	ProfileVisibility              string  `json:"profile_visibility"`
	ShowOnlineStatus               bool    `json:"show_online_status"`
	AllowDMFromStrangers           bool    `json:"allow_dm_from_strangers"`
	PushNotificationEnabled        bool    `json:"push_notification_enabled"`
	EmailNotificationEnabled       bool    `json:"email_notification_enabled"`
	AISentimentEnabled             bool    `json:"ai_sentiment_enabled"`
	AISentimentModelID             *string `json:"ai_sentiment_model_id"`
	AISentimentReturnProbabilities bool    `json:"ai_sentiment_return_probabilities"`
	AISentimentIncludeMetadata     bool    `json:"ai_sentiment_include_metadata"`
	AISentimentTopK                int64   `json:"ai_sentiment_top_k"`
	UpdatedAt                      string  `json:"updated_at"`
}

// GetUserSettings 读取指定用户的设置；若设置行尚不存在则在事务内按数据库默认值自动初始化后返回。
func (s OracleSessions) GetUserSettings(ctx context.Context, user int64) (userSettings, error) {
	return s.applyUserSettings(ctx, user, nil, verifyUserSettingsSchema)
}

// PatchUserSettings 在确保设置行存在后应用白名单局部更新，并返回提交后的最新用户设置。
func (s OracleSessions) PatchUserSettings(ctx context.Context, user int64, patch settingsPatch) (userSettings, error) {
	return s.applyUserSettings(ctx, user, &patch, verifyUserSettingsSchema)
}

// verifyUserSettingsSchema 解析嵌入的 schema 契约并在当前连接上校验 user-settings 所需表与列是否就绪。
func verifyUserSettingsSchema(ctx context.Context, conn *sql.Conn) error {
	var catalog schemaCatalog
	if json.Unmarshal(contracts.UserSettingsSchemaCatalog, &catalog) != nil || validateFeatureSchema(ctx, conn, catalog, "user-settings") != nil {
		return errSettingsSchema
	}
	return nil
}

// applyUserSettings 统一承接用户设置的读取与补丁更新事务流程（patch 为 nil 时仅执行初始化与读取）。
// 通过可注入的 verify 回调支持在测试中替换真实 schema 校验。
func (s OracleSessions) applyUserSettings(ctx context.Context, user int64, patch *settingsPatch, verify func(context.Context, *sql.Conn) error) (result userSettings, err error) {
	if user <= 0 {
		return result, errSessionStore
	}
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return result, errSessionStore
	}
	// 归还独占连接若失败，清空结果并覆盖错误，避免调用方消费不可靠响应。
	defer func() {
		if conn.Close() != nil {
			result = userSettings{}
			err = errSessionStore
		}
	}()
	// 先在同一连接上校验表结构契约，迁移未就绪时快速返回 503 语义错误。
	if verify(ctx, conn) != nil {
		return result, errSettingsSchema
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return result, errSessionStore
	}
	committed := false
	// 事务未成功提交时确保显式回滚；若回滚本身遇到非 ErrTxDone 错误则强制覆写为仓储失败。
	defer func() {
		if !committed {
			rollbackErr := tx.Rollback()
			// database/sql ends the Tx even when Commit returns an error.
			if rollbackErr != nil && !errors.Is(rollbackErr, sql.ErrTxDone) {
				result = userSettings{}
				err = errSessionStore
			}
		}
	}()
	// 先锁住 n_users 主表目标用户行：既确认用户存在，又串行化同一用户的并发 MERGE 初始化与 PATCH 更新。
	var lockedUser int64
	err = tx.QueryRowContext(ctx, `SELECT user_id FROM n_users WHERE user_id=:user_id FOR UPDATE`, sql.Named("user_id", user)).Scan(&lockedUser)
	if errors.Is(err, sql.ErrNoRows) {
		return result, errSettingsUserMissing
	}
	if err != nil || lockedUser != user {
		return result, errSessionStore
	}
	// 幂等补齐默认设置行，避免老用户或刚注册用户读取/更新设置时缺失记录。
	const merge = `MERGE INTO n_user_settings s USING (SELECT :user_id AS user_id FROM dual) src ON (s.user_id = src.user_id) WHEN NOT MATCHED THEN INSERT (user_id) VALUES (src.user_id)`
	if _, err = tx.ExecContext(ctx, merge, sql.Named("user_id", user)); err != nil {
		return result, errSessionStore
	}
	// 存在待写入补丁且包含有效字段时，执行白名单 UPDATE。
	if patch != nil {
		if query, args, ok := settingsUpdateStatement(user, *patch); ok {
			if _, err = tx.ExecContext(ctx, query, args...); err != nil {
				return result, errSessionStore
			}
		}
	}
	// 在同一事务内回读完整设置行，保证返回值包含数据库默认值与刚刚刷新的 updated_at。
	const query = `SELECT user_id,two_factor_enabled,login_alerts,profile_visibility,show_online_status,allow_dm_from_strangers,push_notification_enabled,email_notification_enabled,ai_sentiment_enabled,ai_sentiment_model_id,ai_sentiment_return_probabilities,ai_sentiment_include_metadata,ai_sentiment_top_k,updated_at FROM n_user_settings WHERE user_id=:user_id`
	var flags [9]sql.NullFloat64
	var visibility, model sql.NullString
	var top sql.NullFloat64
	var updated sql.NullTime
	err = tx.QueryRowContext(ctx, query, sql.Named("user_id", user)).Scan(&result.UserID, &flags[0], &flags[1], &visibility, &flags[2], &flags[3], &flags[4], &flags[5], &flags[6], &model, &flags[7], &flags[8], &top, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return userSettings{}, errSettingsMissing
	}
	if err != nil || result.UserID != user {
		return userSettings{}, errSessionStore
	}
	// 将 Oracle NUMBER(1) 标志与可空列映射为强类型 Go 字段；ai_sentiment_return_probabilities 缺省为 true，top_k 缺省/越界回退为 3。
	result.TwoFactorEnabled = flags[0].Float64 == 1
	result.LoginAlerts = flags[1].Float64 == 1
	result.ProfileVisibility = visibility.String
	result.ShowOnlineStatus = flags[2].Float64 == 1
	result.AllowDMFromStrangers = flags[3].Float64 == 1
	result.PushNotificationEnabled = flags[4].Float64 == 1
	result.EmailNotificationEnabled = flags[5].Float64 == 1
	result.AISentimentEnabled = flags[6].Float64 == 1
	result.AISentimentModelID = nullableString(model)
	result.AISentimentReturnProbabilities = !flags[7].Valid || flags[7].Float64 == 1
	result.AISentimentIncludeMetadata = flags[8].Float64 == 1
	result.AISentimentTopK = 3
	if top.Valid && top.Float64 >= 1 && top.Float64 <= 10 {
		result.AISentimentTopK = int64(top.Float64)
	}
	if date := profileDate(updated); date != nil {
		result.UpdatedAt = *date
	}
	if tx.Commit() != nil {
		return userSettings{}, errSessionStore
	}
	committed = true
	return result, nil
}
