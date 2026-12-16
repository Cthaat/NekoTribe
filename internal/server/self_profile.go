// self_profile.go 实现当前登录用户个人资料查询接口（GET /api/v2/users/me）。
// 要求通过 Access Token 验签与会话活跃确认后读取自身资料，并按存储策略规范化头像 URL。
package server

import (
	"context"
	"net/http"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// selfProfileStore 抽象按用户 ID 读取自身完整资料的仓储接口。
type selfProfileStore interface {
	SelfProfile(context.Context, int64) (SelfUser, bool, error)
}

// getSelfProfile 处理获取当前登录用户个人资料的 HTTP 请求。
// 强制禁止缓存，完成令牌校验与会话 Touch 后读取用户资料并规范化头像链接。
func getSelfProfile(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) {
	// 个人资料包含邮箱/手机号等敏感信息，禁止任何中间代理或浏览器缓存。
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
	// 通过 Touch 验证会话尚未被吊销且账号处于活跃状态。
	if count, err := repository.Touch(r.Context(), claims); err != nil || count != 1 {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	store, ok := repository.(selfProfileStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	profile, found, err := store.SelfProfile(r.Context(), claims.UserID)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 404, 40401, "用户不存在", nil)
		return
	}
	// 按当前配置的存储 URL 策略补全或重写头像访问路径。
	profile.AvatarURL, err = normalizeAvatarURL(config.Storage, profile.AvatarURL)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	respond(w, 200, 200, "success", profile)
}
