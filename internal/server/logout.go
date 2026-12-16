// logout.go 负责当前会话登出（logoutCurrent）与 Access Token 提取，支持凭 Refresh Token 或 Access Token 精准撤销单条会话。
// 核心流程：优先提取并验签 Refresh Token，缺失时回退读取 Cookie/Bearer Access Token；验签成功则调用仓储撤销对应会话，最终统一清理认证 Cookie。
// 关键不变量：凭据缺失或已失效时仍保持登出幂等（清理 Cookie 返回 200）；仅撤销当前凭据所属会话，不影响该用户的其他登录设备。
package server

import (
	"context"
	"net/http"
	"net/url"
	"regexp"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// LogoutRepository revokes only the session identified by a current credential.
// LogoutRepository 定义精确撤销当前登录会话的仓储接口，支持按 Refresh Token 哈希或 Access Token Claims 撤销。
type LogoutRepository interface {
	RevokeRefresh(context.Context, auth.Claims, string) (int64, error)
	RevokeAccess(context.Context, auth.Claims) (int64, error)
}

// strictBearer 严格匹配单段 Bearer 令牌格式（不区分大小写且拒绝尾随空格或多余参数）。
var strictBearer = regexp.MustCompile(`(?i)^Bearer\s+(\S+)$`)

// logoutAccessToken 提取登出请求中的 Access Token：优先读取 access_token Cookie（容错反转义），不存在时回退解析 Authorization Bearer 头。
func logoutAccessToken(r *http.Request) string {
	if cookie, err := r.Cookie("access_token"); err == nil && cookie.Value != "" {
		value, err := url.PathUnescape(cookie.Value)
		if err == nil {
			return value
		}
		return cookie.Value
	}
	if match := strictBearer.FindStringSubmatch(r.Header.Get("Authorization")); len(match) == 2 {
		return match[1]
	}
	return ""
}

// logoutCurrent 执行当前会话登出：校验当前凭据并在有效时撤销对应服务端会话，最后无条件失效客户端双 Token Cookie。
func logoutCurrent(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) {
	// 优先使用 Refresh Token（采用轮换校验放宽规则以兼容待刷新态），未携带时回退验证 Access Token。
	refresh := refreshToken(r)
	var claims auth.Claims
	var err error
	if refresh != "" {
		claims, err = codec.VerifyRefreshForRotation(refresh)
	} else {
		claims, err = codec.Verify(logoutAccessToken(r), auth.Access)
	}
	// 仅在凭据验签通过时执行数据库会话撤销；无凭据或已过期/篡改的凭据直接走清理 Cookie 幂等成功路径。
	if err == nil {
		store, ok := repository.(LogoutRepository)
		if !ok {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
		if refresh != "" {
			_, err = store.RevokeRefresh(r.Context(), claims, refreshHash(refresh))
		} else {
			_, err = store.RevokeAccess(r.Context(), claims)
		}
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
	}
	// 无论服务端是否需要撤销，均下发 MaxAge=-1 清除客户端残留的认证 Cookie。
	for _, name := range []string{"access_token", "refresh_token"} {
		http.SetCookie(w, &http.Cookie{Name: name, Value: "", Path: "/", MaxAge: -1})
	}
	respond(w, 200, 200, "logout success", nil)
}
