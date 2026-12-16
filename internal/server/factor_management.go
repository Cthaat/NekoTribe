// factor_management.go 负责双因素认证（2FA/TOTP）的初始化（setup）、确认启用（confirm）与关闭（disable）HTTP 处理。
// 核心流程：鉴权与请求体校验 -> setup/disable 验证当前账号密码 -> 检查 2FA schema 与现有密钥状态 -> 生成密钥/核验 TOTP 或恢复码 -> 委托仓储乐观锁落库。
// 关键不变量：响应头强制 private, no-store 防止密钥和明文恢复码被缓存；FactorMutation 脱敏打印；并发修改冲突返回 409。
package server

import (
	"context"
	"crypto/rand"
	"encoding/base32"
	"fmt"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"golang.org/x/crypto/bcrypt"
	"net/http"
	"net/url"
	"strings"
)

// FactorMutation 封装一次 2FA 状态变更的全部输入，包括动作类型、乐观锁基线密钥、新密文及恢复码信息。
type FactorMutation struct {
	Action           string
	Expected, New    FactorSecret
	RecoveryHashes   []string
	RecoveryID       int64
	UsesRecoveryCode bool
}

// String 与 GoString 对变更载荷整体脱敏，避免调试日志泄露加密密钥参数或恢复码哈希。
func (FactorMutation) String() string   { return "FactorMutation [redacted]" }
func (FactorMutation) GoString() string { return "FactorMutation [redacted]" }

// 2FA 仓储变更结果枚举：成功应用、乐观锁状态已变更、恢复码在并发窗口已被消耗。
const (
	factorApplied = iota
	factorChanged
	factorRecoveryUsed
)

// factorManagementStore 定义 2FA 管理所需的账号凭据、schema 探测、密钥/恢复码读取与原子变更接口。
type factorManagementStore interface {
	AccountCredential(context.Context, int64) (LoginAccount, bool, error)
	CheckTwoFactorSchema(context.Context) error
	SelfProfile(context.Context, int64) (SelfUser, bool, error)
	FindFactorSecret(context.Context, int64) (FactorSecret, bool, error)
	FindRecoveryCodes(context.Context, int64) ([]RecoveryCode, error)
	ApplyFactorMutation(context.Context, int64, FactorMutation) (int, error)
}

var _ factorManagementStore = OracleSessions{}

// randomFactorText 使用加密安全随机数生成指定字节数，并编码为无填充 Base32 文本（供 TOTP 密钥与恢复码使用）。
func randomFactorText(size int) (string, error) {
	b := make([]byte, size)
	if _, e := rand.Read(b); e != nil {
		return "", e
	}
	return base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(b), nil
}

// manageFactor 统一处理 2FA 的 setup、confirm 与 disable 三种管理动作，并执行密码、TOTP/恢复码与乐观锁校验。
func manageFactor(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, action string) {
	// 禁止浏览器或代理缓存包含明文 TOTP 密钥或一次性恢复码的响应。
	w.Header().Set("Cache-Control", "private, no-store")
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	store, ok := repository.(factorManagementStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	fail := func() { respond(w, 500, 50001, "服务器内部错误", nil) }
	// setup 与 disable 属于高危凭据变更，必须先验证当前账户状态活跃且登录密码正确；confirm 紧随 setup 后仅验 TOTP。
	if action != "confirm" {
		password := loginString(body["password"])
		if password == "" {
			respond(w, 400, 40001, "password 不能为空", nil)
			return
		}
		account, found, e := store.AccountCredential(r.Context(), user)
		if e != nil {
			fail()
			return
		}
		if !found {
			respond(w, 404, 40401, "用户不存在", nil)
			return
		}
		if !account.Active || account.Status != "active" {
			respond(w, 403, 40301, "账号不可用", nil)
			return
		}
		if !matchesLoginPassword(account.PasswordHash, password) {
			respond(w, 401, 40101, "密码错误", nil)
			return
		}
	}
	code := normalizeFactorCode(loginString(body["code"]))
	if action == "disable" && loginString(body["code"]) == "" {
		respond(w, 400, 40001, "code 不能为空", nil)
		return
	}
	// 先探测 2FA 数据库表结构是否就绪，未就绪时返回 503 降级提示。
	if store.CheckTwoFactorSchema(r.Context()) != nil {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	// 读取当前密钥记录作为仓储层乐观锁校验的 Expected 快照。
	secret, found, e := store.FindFactorSecret(r.Context(), user)
	if e != nil {
		fail()
		return
	}
	mutation := FactorMutation{Action: action, Expected: secret}
	var data interface{}
	if action == "setup" {
		// 已启用 2FA 时必须先显式关闭，禁止直接覆盖现有密钥。
		if found && secret.Enabled {
			respond(w, 422, 42201, "双因素认证已启用，请先关闭后再重新设置", nil)
			return
		}
		profile, found, e := store.SelfProfile(r.Context(), user)
		if e != nil {
			fail()
			return
		}
		if !found {
			respond(w, 404, 40401, "用户不存在", nil)
			return
		}
		// 生成 160 位随机 TOTP 密钥并以 AES-GCM 加密保存，同时构造标准 otpauth URI 供验证器扫码。
		value, e := randomFactorText(20)
		if e != nil {
			fail()
			return
		}
		encrypted, iv, tag, e := codec.SealTwoFactorSecret(value)
		if e != nil {
			fail()
			return
		}
		mutation.New = FactorSecret{Encrypted: encrypted, IV: iv, Tag: tag}
		account := profile.Email
		if account == "" {
			account = profile.Username
		}
		label := strings.ReplaceAll(url.QueryEscape("NekoTribe:"+account), "+", "%20")
		data = map[string]interface{}{"secret": value, "otpauth_url": "otpauth://totp/" + label + "?secret=" + value + "&issuer=NekoTribe&algorithm=SHA1&digits=6&period=30"}
	} else {
		// confirm 与 disable 均依赖已有密钥记录；disable 还要求当前处于已启用状态，confirm 要求尚未启用。
		if !found || (action == "disable" && !secret.Enabled) {
			message := "请先生成双因素认证密钥"
			if action == "disable" {
				message = "双因素认证尚未启用"
			}
			respond(w, 422, 42201, message, nil)
			return
		}
		if action == "confirm" && secret.Enabled {
			respond(w, 422, 42201, "双因素认证已启用，请先关闭后再重新设置", nil)
			return
		}
		// 解密数据库中的 TOTP 密钥并按服务端时钟窗口校验一次性动态码。
		plain, e := codec.OpenTwoFactorSecret(secret.Encrypted, secret.IV, secret.Tag)
		if e != nil {
			fail()
			return
		}
		matched, e := verifyTOTP(plain, code, config.clock())
		if e != nil {
			respond(w, 400, 40001, "双因素密钥格式错误", nil)
			return
		}
		// 关闭 2FA 时若 TOTP 未通过且输入并非 6 位纯数字，回退匹配未使用的恢复码并记录待核销 ID。
		if action == "disable" && !matched && !isSixDigits(code) {
			codes, e := store.FindRecoveryCodes(r.Context(), user)
			if e != nil {
				fail()
				return
			}
			for _, candidate := range codes {
				if matchesLoginPassword(candidate.Hash, code) {
					mutation.RecoveryID = candidate.ID
					mutation.UsesRecoveryCode = true
					matched = true
					break
				}
			}
		}
		if !matched {
			respond(w, 401, 40101, "双因素验证码错误", nil)
			return
		}
		if action == "confirm" {
			// 确认启用时一次性生成 10 组 XXXXX-XXXXX-XXXXX 明文恢复码返给用户，数据库中仅存 bcrypt 哈希。
			codes := make([]string, 10)
			for i := range codes {
				raw, e := randomFactorText(10)
				if e != nil {
					fail()
					return
				}
				codes[i] = fmt.Sprintf("%s-%s-%s", raw[:5], raw[5:10], raw[10:15])
				hash, e := bcrypt.GenerateFromPassword([]byte(normalizeFactorCode(codes[i])), 10)
				if e != nil {
					fail()
					return
				}
				mutation.RecoveryHashes = append(mutation.RecoveryHashes, string(hash))
			}
			data = map[string]interface{}{"enabled": true, "recovery_codes": codes}
		} else {
			data = map[string]interface{}{"enabled": false}
		}
	}
	// 提交原子事务，并将并发状态冲突与恢复码已被并发核销分别映射为 409 与 401。
	outcome, e := store.ApplyFactorMutation(r.Context(), user, mutation)
	if e != nil {
		fail()
		return
	}
	if outcome == factorChanged {
		respond(w, 409, 40901, "双因素设置已变更，请重试", nil)
		return
	}
	if outcome == factorRecoveryUsed {
		respond(w, 401, 40101, "双因素验证码错误", nil)
		return
	}
	if outcome != factorApplied {
		fail()
		return
	}
	respond(w, 200, 200, "success", data)
}
