// github_oauth.go 负责 GitHub OAuth 登录与账号绑定的策略加载、回调安全校验、PKCE 流程构造及上游身份交换。
// 核心流程：启动期校验 OAuth 凭据与回调 URI 并构造受限 HTTP 客户端 -> 生成随机 PKCE 流程密钥与授权链接 -> 以授权码换取 Token 并拉取验证后的 GitHub 身份。
// 关键不变量：非 localhost 回调必须使用 HTTPS 且路径精确匹配 githubCallbackPath；上游客户端禁止自动重定向并限制响应体大小与总超时。
package server

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// GitHub OAuth 业务用途标识、路由路径及统一过期错误提示。
const (
	githubLoginPurpose = "login"
	githubLinkPurpose  = "link"
	githubCallbackPath = "/api/v2/auth/oauth/github/callback"
	githubLinkPath     = "/api/v2/users/me/oauth/github"
	githubLoginFlows   = "/api/v2/auth/oauth/github/login/flows"
	githubLinkFlows    = githubLinkPath + "/flows"
	githubOAuthStale   = "GitHub 授权无效或已过期"
)

// githubOAuthPolicy 定义来自契约文件的流程有效期、随机数长度、上游超时/响应上限、端点 URL 与 SQL 映射。
type githubOAuthPolicy struct {
	TTLSeconds, NonceBytes, ProviderTimeoutMs, ProviderBodyMaxBytes int
	Endpoints                                                       struct{ Authorize, Exchange, Profile string }
	SQL                                                             map[string]string
}

// githubOAuth 在包初始化阶段解析并校验 GitHub OAuth 契约，要求 32 字节随机数及完整上游端点。
var githubOAuth = func() githubOAuthPolicy {
	var policy githubOAuthPolicy
	if json.Unmarshal(contracts.GitHubOAuth, &policy) != nil || policy.NonceBytes != 32 ||
		policy.TTLSeconds <= 0 || policy.ProviderTimeoutMs <= 0 || policy.ProviderBodyMaxBytes <= 0 ||
		policy.Endpoints.Authorize == "" || policy.Endpoints.Exchange == "" || policy.Endpoints.Profile == "" {
		panic("invalid GitHub OAuth contract")
	}
	return policy
}()

// GitHub OAuth 业务错误与授权码、访问令牌的严格字符集正则约束。
var (
	errGitHubInvalid     = errors.New("invalid GitHub OAuth request")
	errGitHubUnverified  = errors.New("GitHub OAuth flow unverified")
	errGitHubUnavailable = errors.New("GitHub OAuth unavailable")
	errGitHubMissing     = errors.New("GitHub link missing")
	errGitHubConflict    = errors.New("GitHub link conflict")
	githubCodePattern    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,512}$`)
	githubTokenPattern   = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
)

// githubOAuthProvider 封装 GitHub OAuth 客户端凭据、经校验的回调地址及禁重定向 HTTP 客户端。
type githubOAuthProvider struct {
	clientID, clientSecret, redirect string
	client                           *http.Client
}

// configuredGitHubOAuth 校验 OAuth 凭据与回调 URI 安全边界，合法时返回可用的提供方实例，否则返回 nil 表示未启用。
func configuredGitHubOAuth(clientID, secret, redirect string) *githubOAuthProvider {
	clientID, secret, redirect = strings.TrimSpace(clientID), strings.TrimSpace(secret), strings.TrimSpace(redirect)
	target, err := url.Parse(redirect)
	// 严格限定回调 URL：无用户信息/查询串/片段、精确匹配固定回调路径，且除本机 localhost 调试外必须 HTTPS。
	if clientID == "" || secret == "" || err != nil || target.Hostname() == "" || target.User != nil ||
		target.EscapedPath() != githubCallbackPath || target.RawQuery != "" || target.ForceQuery ||
		strings.Contains(redirect, "#") || strings.HasSuffix(target.Host, ":") ||
		(target.Scheme != "https" && !(target.Scheme == "http" && strings.EqualFold(target.Hostname(), "localhost"))) {
		return nil
	}
	if port := target.Port(); port != "" {
		value, err := strconv.Atoi(port)
		if err != nil || value < 1 || value > 65535 {
			return nil
		}
	}
	timeout := time.Duration(githubOAuth.ProviderTimeoutMs) * time.Millisecond
	// 上游 HTTP 客户端禁用自动跳转（CheckRedirect 返回 ErrUseLastResponse），并限制响应头与拨号/请求超时。
	return &githubOAuthProvider{clientID: clientID, clientSecret: secret, redirect: redirect, client: &http.Client{
		Transport: &http.Transport{
			DialContext:            (&net.Dialer{Timeout: timeout}).DialContext,
			ForceAttemptHTTP2:      true,
			IdleConnTimeout:        30 * time.Second,
			MaxResponseHeaderBytes: 32 << 10,
		},
		Timeout:       timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

// githubFlowStart 表示发起 GitHub OAuth 流程后返回给前端的令牌对与授权跳转 URL。
type githubFlowStart struct {
	ID               string `json:"flow_id"`
	Key              string `json:"flow_key"`
	AuthorizationURL string `json:"authorization_url"`
	ExpiresIn        int    `json:"expires_in"`
}

// githubFlowSecrets 保存单次 OAuth 流程的服务端随机凭据（流程 ID/密钥、CSRF state 与 PKCE verifier）。
type githubFlowSecrets struct {
	id, key, state, verifier string
}

// newGitHubFlowSecrets 为单次 OAuth 流程生成四组独立的 32 字节 Base64URL 随机串。
func newGitHubFlowSecrets() (githubFlowSecrets, error) {
	var flow githubFlowSecrets
	for _, value := range []*string{&flow.id, &flow.key, &flow.state, &flow.verifier} {
		b := make([]byte, githubOAuth.NonceBytes)
		if _, err := rand.Read(b); err != nil {
			return githubFlowSecrets{}, errSessionStore
		}
		*value = base64.RawURLEncoding.EncodeToString(b)
	}
	return flow, nil
}

// validGitHubNonce 校验外部传入的随机令牌是否严格为约定字节数的规范 RawURL Base64 编码。
func validGitHubNonce(value string) bool {
	if len(value) != base64.RawURLEncoding.EncodedLen(githubOAuth.NonceBytes) {
		return false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(value)
	return err == nil && len(raw) == githubOAuth.NonceBytes
}

// authorization 根据流程凭据计算 PKCE S256 挑战值，拼装最小权限（空 scope、禁自动注册）的 GitHub 授权 URL。
func (p *githubOAuthProvider) authorization(flow githubFlowSecrets) githubFlowStart {
	challenge := sha256.Sum256([]byte(flow.verifier))
	params := url.Values{
		"client_id": {p.clientID}, "redirect_uri": {p.redirect}, "state": {flow.state},
		"scope": {""}, "code_challenge": {base64.RawURLEncoding.EncodeToString(challenge[:])},
		"code_challenge_method": {"S256"}, "allow_signup": {"false"},
	}
	return githubFlowStart{flow.id, flow.key, githubOAuth.Endpoints.Authorize + "?" + params.Encode(), githubOAuth.TTLSeconds}
}

// githubIdentity 表示从 GitHub 上游验证并提取的稳定用户标识（数字 ID 与登录名）。
type githubIdentity struct {
	ID    string `json:"github_user_id"`
	Login string `json:"github_login"`
}

// validGitHubIdentity 校验 GitHub 用户 ID 为规范正整数（不超过 JS 安全整数上限）且登录名安全无控制字符。
func validGitHubIdentity(id githubIdentity) bool {
	n, err := strconv.ParseInt(id.ID, 10, 64)
	return err == nil && n > 0 && n <= 9007199254740991 && strconv.FormatInt(n, 10) == id.ID &&
		id.Login != "" && strings.TrimSpace(id.Login) == id.Login && utf8.RuneCountInString(id.Login) <= 80 &&
		strings.IndexFunc(id.Login, unicode.IsControl) < 0
}

// identity 使用授权码与 PKCE verifier 依次完成 GitHub 令牌交换与用户资料查询，返回经校验的身份信息。
func (p *githubOAuthProvider) identity(ctx context.Context, code, verifier string) (githubIdentity, error) {
	var zero githubIdentity
	// 两步上游调用共享同一超时预算，防止慢响应拖垮登录回调。
	ctx, cancel := context.WithTimeout(ctx, time.Duration(githubOAuth.ProviderTimeoutMs)*time.Millisecond)
	defer cancel()
	// 1) 向 GitHub 交换短期 access_token，并校验响应无 error 且令牌符合白名单字符集与长度限制。
	params := url.Values{
		"client_id": {p.clientID}, "client_secret": {p.clientSecret}, "redirect_uri": {p.redirect},
		"code": {code}, "code_verifier": {verifier},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, githubOAuth.Endpoints.Exchange, strings.NewReader(params.Encode()))
	if err != nil {
		return zero, errGitHubUnverified
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "NekoTribe OAuth")
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var token struct {
		AccessToken string `json:"access_token"`
		Error       string `json:"error"`
	}
	if !p.readJSON(req, &token) || token.Error != "" || len(token.AccessToken) > 2048 ||
		!githubTokenPattern.MatchString(token.AccessToken) {
		return zero, errGitHubUnverified
	}

	// 2) 携带刚换取的 Bearer Token 读取 GitHub 用户资料并验证数字 ID 与登录名合法性。
	req, err = http.NewRequestWithContext(ctx, http.MethodGet, githubOAuth.Endpoints.Profile, nil)
	if err != nil {
		return zero, errGitHubUnverified
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "NekoTribe OAuth")
	req.Header.Set("Authorization", "Bearer "+token.AccessToken)
	var profile struct {
		ID    int64  `json:"id"`
		Login string `json:"login"`
	}
	if !p.readJSON(req, &profile) {
		return zero, errGitHubUnverified
	}
	id := githubIdentity{strconv.FormatInt(profile.ID, 10), strings.TrimSpace(profile.Login)}
	if !validGitHubIdentity(id) {
		return zero, errGitHubUnverified
	}
	return id, nil
}

// readJSON 执行上游请求，仅接受 HTTP 200 且字节数不超过契约上限的合法 JSON 响应体。
func (p *githubOAuthProvider) readJSON(req *http.Request, target any) bool {
	resp, err := p.client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	limit := int64(githubOAuth.ProviderBodyMaxBytes)
	if resp.StatusCode != http.StatusOK || resp.ContentLength > limit {
		return false
	}
	// 多读取 1 字节配合长度比较，即使上游采用 chunked 传输省略 Content-Length 也能严格截断超限响应。
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	return err == nil && int64(len(body)) <= limit && json.Unmarshal(body, target) == nil
}
