// self_profile_update.go 实现当前登录用户个人资料的部分更新（PATCH /api/v2/users/me）。
// 通过白名单动态构造 Oracle UPDATE 语句，支持清空可选字段并在更新后回查最新资料返回。
package server

import (
	"context"
	"database/sql"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// profileUpdateKeys 限定允许用户自行修改的资料字段白名单，防止越权修改角色、邮箱或状态列。
var profileUpdateKeys = [...]string{"display_name", "bio", "location", "website", "phone", "birth_date"}

// profileUpdateStore 组合资料查询与部分字段更新能力。
type profileUpdateStore interface {
	selfProfileStore
	UpdateSelfProfile(context.Context, int64, map[string]string) error
}

// UpdateSelfProfile 按白名单顺序动态拼接 SET 子句并更新指定用户的资料列。
// 空字符串统一转换为 SQL NULL，birth_date 按 YYYY-MM-DD 转为 Oracle DATE；无变更字段时直接空操作返回。
func (s OracleSessions) UpdateSelfProfile(ctx context.Context, user int64, fields map[string]string) error {
	clauses := make([]string, 0, len(fields))
	args := []interface{}{sql.Named("user_id", user)}
	// 按固定白名单遍历确保生成的 SQL 列名完全可控且参数顺序稳定。
	for _, key := range profileUpdateKeys {
		value, present := fields[key]
		if !present {
			continue
		}
		if key == "birth_date" {
			clauses = append(clauses, "birth_date = CASE WHEN :birth_date IS NULL THEN NULL ELSE TO_DATE(:birth_date, 'YYYY-MM-DD') END")
		} else {
			clauses = append(clauses, key+" = :"+key)
		}
		args = append(args, sql.Named(key, nullableRegistration(value)))
	}
	if len(clauses) == 0 {
		return nil
	}
	_, err := s.execute(ctx, "UPDATE n_users SET "+strings.Join(clauses, ", ")+" WHERE user_id = :user_id", args...)
	return err
}

// updateSelfProfile 处理更新当前用户个人资料的 HTTP 请求。
// 仅提取白名单内显式传入的字段落库（忽略未知字段），落库后回查并返回规范化后的完整资料。
func updateSelfProfile(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) {
	w.Header().Set("Cache-Control", "private, no-store")
	token := accessToken(r)
	if token == "" {
		respond(w, 401, 40101, "请先登录", nil)
		return
	}
	claims, err := codec.Verify(token, auth.Access)
	if err != nil {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	if count, err := repository.Touch(r.Context(), claims); err != nil || count != 1 {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	store, ok := repository.(profileUpdateStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 仅收集请求体中实际出现过的白名单字段，区分“未传入（保持原值）”与“传空串（清空为 NULL）”。
	fields := make(map[string]string)
	for _, key := range profileUpdateKeys {
		if v, present := body[key]; present {
			fields[key] = registrationString(v)
		}
	}
	if len(fields) > 0 {
		if err = store.UpdateSelfProfile(r.Context(), claims.UserID, fields); err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
	}
	// 更新完成后重新读取最新用户资料并规范化头像 URL 返回给前端同步状态。
	profile, found, err := store.SelfProfile(r.Context(), claims.UserID)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 404, 40401, "用户不存在", nil)
		return
	}
	profile.AvatarURL, err = normalizeAvatarURL(config.Storage, profile.AvatarURL)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	respond(w, 200, 200, "success", profile)
}
