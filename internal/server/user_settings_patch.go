// 本文件负责解析与校验用户设置 PATCH 请求体，并按服务端字段白名单构造参数化 Oracle UPDATE 语句。
// 上游由 user_settings_route.go 的 patchUserSettings 调用 parseSettingsPatch；
// 下游由 user_settings_repository.go 的 applyUserSettings 调用 settingsUpdateStatement 执行更新。
// 核心不变量：仅白名单列可写入数据库，禁止通过通用设置接口直接修改 two_factor_enabled，
// 且修改 show_online_status 会置位 PublishPresence 触发在线状态广播。
package server

import (
	"database/sql"
	"errors"
	"math"
	"strings"
	"unicode/utf16"
)

// settingsWritableFields 定义允许通过设置补丁更新的 n_user_settings 列白名单及 SQL 拼接时的确定顺序。
var settingsWritableFields = [...]string{
	"login_alerts", "show_online_status", "allow_dm_from_strangers",
	"push_notification_enabled", "email_notification_enabled", "ai_sentiment_enabled",
	"ai_sentiment_return_probabilities", "ai_sentiment_include_metadata",
	"profile_visibility", "ai_sentiment_model_id", "ai_sentiment_top_k",
}

// settingsBooleanFields 定义需要转换为 Oracle 0/1 数值标志的布尔设置列集合。
var settingsBooleanFields = [...]string{
	"login_alerts", "show_online_status", "allow_dm_from_strangers",
	"push_notification_enabled", "email_notification_enabled", "ai_sentiment_enabled",
	"ai_sentiment_return_probabilities", "ai_sentiment_include_metadata",
}

// settingsPatch contains only server-owned, allowlisted column names.
// PublishPresence 表示本次更新包含 show_online_status，提交后需广播最新在线状态。
type settingsPatch struct {
	Fields          map[string]interface{}
	PublishPresence bool
}

// parseSettingsPatch 校验客户端提交的设置局部更新字典，并将其规范化为数据库可写补丁。
// 忽略白名单外的未知键，但显式拒绝敏感字段 two_factor_enabled 及不合规取值。
func parseSettingsPatch(body map[string]interface{}) (settingsPatch, error) {
	result := settingsPatch{Fields: make(map[string]interface{})}
	// 双因素开关必须走专用验证与绑定流程，防止仅凭普通 PATCH 绕过安全校验。
	if _, exists := body["two_factor_enabled"]; exists {
		return result, errors.New("请通过双因素认证设置流程修改 two_factor_enabled")
	}
	// 逐个解析布尔开关并统一归一化为 0/1；若变更在线状态可见性则标记需发布在线状态事件。
	for _, key := range settingsBooleanFields {
		if value, exists := body[key]; exists {
			number := 0
			if readFlag(value) {
				number = 1
			}
			result.Fields[key] = number
			if key == "show_online_status" {
				result.PublishPresence = true
			}
		}
	}
	// 校验个人资料可见性枚举，仅接受 public 或 private。
	if value, exists := body["profile_visibility"]; exists {
		visibility := registrationString(value)
		if visibility != "public" && visibility != "private" {
			return result, errors.New("profile_visibility 参数错误")
		}
		result.Fields["profile_visibility"] = visibility
	}
	// 校验 AI 情感分析模型 ID：按 JS 空白规则裁剪，以 UTF-16 码元计长不超过 128，空串映射为 SQL NULL 以恢复默认模型。
	if value, exists := body["ai_sentiment_model_id"]; exists {
		model := strings.TrimFunc(registrationString(value), jsTrimSpace)
		if len(utf16.Encode([]rune(model))) > 128 {
			return result, errors.New("ai_sentiment_model_id 长度不能超过 128")
		}
		if model == "" {
			result.Fields["ai_sentiment_model_id"] = nil
		} else {
			result.Fields["ai_sentiment_model_id"] = model
		}
	}
	// 校验 AI 情感分析返回候选数 top_k：空串视为 0 触发越界报错，非数字值回退默认值 3，截断小数后限制在 [1, 10]。
	if value, exists := body["ai_sentiment_top_k"]; exists {
		number, ok := postNullableNumber(value)
		if s, isString := value.(string); isString && s == "" {
			number, ok = 0, true
		}
		if !ok {
			number = 3
		}
		number = math.Trunc(number)
		if number < 1 || number > 10 {
			return result, errors.New("ai_sentiment_top_k 必须在 1 到 10 之间")
		}
		result.Fields["ai_sentiment_top_k"] = int(number)
	}
	return result, nil
}

// settingsUpdateStatement 基于服务端白名单构造参数化 UPDATE 语句与绑定参数。
// 若补丁中没有任何可写字段则返回 false，由仓储层跳过 UPDATE 仅执行查询返回。
func settingsUpdateStatement(user int64, patch settingsPatch) (string, []interface{}, bool) {
	clauses := make([]string, 0, len(settingsWritableFields))
	args := []interface{}{sql.Named("user_id", user)}
	// 按固定白名单顺序遍历，既杜绝列名注入也保证生成 SQL 文本稳定可复用执行计划。
	for _, field := range settingsWritableFields {
		if value, present := patch.Fields[field]; present {
			clauses = append(clauses, field+" = :"+field)
			args = append(args, sql.Named(field, value))
		}
	}
	if len(clauses) == 0 {
		return "", nil, false
	}
	return "UPDATE n_user_settings SET " + strings.Join(clauses, ", ") + ", updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id", args, true
}
