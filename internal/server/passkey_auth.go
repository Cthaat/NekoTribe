// 本文件实现 WebAuthn / Passkey 的策略加载、引擎初始化、编解码辅助及密码学校验逻辑。
// 核心职责：从跨端契约 contracts.PasskeyAuth 载入参数与 SQL，严格限定 ES256（COSE 算法 -7 / P-256）与必选 UV，
// 供 passkey_http.go 与 passkey_repository.go 调用以完成 Passkey 注册证明校验与无密码登录断言校验。
package server

import (
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math/big"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/protocol/webauthncbor"
	"github.com/go-webauthn/webauthn/protocol/webauthncose"
	"github.com/go-webauthn/webauthn/webauthn"
)

// passkeyPolicy 映射跨端共享的 Passkey 契约配置（超时、长度限制、算法、密码哈希正则与 SQL 语句表）。
type passkeyPolicy struct {
	TTLSeconds           int               `json:"ttlSeconds"`
	TimeoutMS            int               `json:"timeoutMs"`
	MaxPayloadBytes      int               `json:"maxPayloadBytes"`
	MaxLabelChars        int               `json:"maxLabelChars"`
	Algorithm            int64             `json:"algorithm"`
	ChallengeIDBytes     int               `json:"challengeIdBytes"`
	MaxCredentialIDBytes int               `json:"maxCredentialIdBytes"`
	UserHandleBytes      int               `json:"userHandleBytes"`
	PasswordHashPattern  string            `json:"passwordHashPattern"`
	SQL                  map[string]string `json:"sql"`
}

// passkeyAuth 在包初始化阶段解析并校验契约不变量（ES256=-7、32 字节 challenge_id、16 字节 userHandle），
// 若契约损坏则快速 panic，避免以不安全配置启动。
var passkeyAuth = func() passkeyPolicy {
	var p passkeyPolicy
	if json.Unmarshal(contracts.PasskeyAuth, &p) != nil || p.TTLSeconds < 1 || p.TimeoutMS < 1 ||
		p.MaxPayloadBytes < 1 || p.MaxLabelChars < 1 || p.Algorithm != -7 ||
		p.ChallengeIDBytes != 32 || p.MaxCredentialIDBytes < 1 || p.UserHandleBytes != 16 || p.PasswordHashPattern == "" {
		panic("invalid passkey contract")
	}
	return p
}()

// Passkey 领域哨兵错误（供 HTTP 层映射为明确状态码）以及密码哈希/域名标签校验正则。
var (
	errPasskeyUnavailable = errors.New("passkey unavailable")
	errPasskeyInvalid     = errors.New("passkey request invalid")
	errPasskeyProof       = errors.New("passkey proof or challenge invalid")
	errPasskeyOwner       = errors.New("passkey account unavailable")
	errPasskeyMissing     = errors.New("passkey not found")
	errPasskeyConflict    = errors.New("passkey credential already registered")
	errPasskeyLast        = errors.New("must retain a login method")
	passkeyPasswordHash   = regexp.MustCompile(passkeyAuth.PasswordHashPattern)
	passkeyDomainLabel    = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
)

// Passkey 挑战用途、签发方标识与统一验证失败文案。
const (
	passkeyRegister = "register"
	passkeyLogin    = "login"
	passkeyIssuer   = "go"
	passkeyStale    = "Passkey 验证失败，请重试"
)

// passkeyEngine 封装已校验配置的 go-webauthn 实例。
type passkeyEngine struct{ web *webauthn.WebAuthn }

// configuredPasskeys 校验 RPID 与允许的 Origins 列表并构建 WebAuthn 引擎；
// 任一配置项不合法时返回 nil，使上层自动将 Passkey 功能降级为 503 不可用。
func configuredPasskeys(rpID, origins string) *passkeyEngine {
	rpID = strings.ToLower(strings.TrimSpace(rpID))
	if protocol.ValidateRPID(rpID) != nil {
		return nil
	}
	// 逐段校验 DNS 域名标签合法性，拒绝通配符、空段或非法字符。
	for _, label := range strings.Split(rpID, ".") {
		if !passkeyDomainLabel.MatchString(label) {
			return nil
		}
	}
	var list []string
	for _, value := range strings.Split(origins, ",") {
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		origin, ok := configuredPasskeyOrigin(value)
		if !ok {
			return nil
		}
		if !slices.Contains(list, origin) {
			list = append(list, origin)
		}
	}
	timeout := time.Duration(passkeyAuth.TimeoutMS) * time.Millisecond
	engine, err := webauthn.New(&webauthn.Config{
		RPID: rpID, RPDisplayName: "NekoTribe", RPOrigins: list,
		AttestationPreference:  protocol.PreferNoAttestation,
		AuthenticatorSelection: protocol.AuthenticatorSelection{UserVerification: protocol.VerificationRequired},
		Timeouts: webauthn.TimeoutsConfig{
			Login: webauthn.TimeoutConfig{Timeout: timeout}, Registration: webauthn.TimeoutConfig{Timeout: timeout},
		},
	})
	if err != nil {
		return nil
	}
	return &passkeyEngine{web: engine}
}

// configuredPasskeyOrigin 校验单个允许来源是否符合规范化格式：
// 支持 Android APK 签名哈希前缀（严格 32 字节 Base64URL）或无路径/无查询/无默认端口的 https（及 http://localhost）来源。
func configuredPasskeyOrigin(value string) (string, bool) {
	if hash, ok := strings.CutPrefix(value, "android:apk-key-hash:"); ok {
		_, valid := passkeyDecode(hash, 32, 32)
		return value, valid
	}
	u, err := url.Parse(value)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Opaque != "" || u.RawQuery != "" || u.ForceQuery ||
		u.Path != "" || strings.Contains(value, "#") || strings.HasSuffix(u.Host, ":") {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	// 仅允许 https 协议，本地开发额外放行 http://localhost。
	if u.Scheme != "https" && (u.Scheme != "http" || host != "localhost") {
		return "", false
	}
	if strings.ContainsAny(host, "*% \\^") {
		return "", false
	}
	port := u.Port()
	if port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != port {
			return "", false
		}
	}
	u.Host = strings.ToLower(u.Host)
	// 剥离标准默认端口并要求原字符串与规范化结果逐字符一致，杜绝非规范写法。
	if u.Scheme == "https" && port == "443" || u.Scheme == "http" && port == "80" {
		u.Host = strings.TrimSuffix(u.Host, ":"+port)
	}
	origin := u.String()
	return origin, origin == value
}

// passkeyEncode 使用无填充 URL-safe Base64（RFC 4648）编码二进制字段。
func passkeyEncode(value []byte) string { return base64.RawURLEncoding.EncodeToString(value) }

// passkeyDecode 严格解码无填充 Base64URL 并校验字节长度区间与回编一致性，拒绝非规范填充或变体编码。
func passkeyDecode(encoded string, minBytes, maxBytes int) ([]byte, bool) {
	if len(encoded) > base64.RawURLEncoding.EncodedLen(maxBytes) {
		return nil, false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	return raw, err == nil && len(raw) >= minBytes && len(raw) <= maxBytes && passkeyEncode(raw) == encoded
}

// passkeyUserHandle 将 64 位用户 ID 编码为 16 字节大端 WebAuthn userHandle（高 8 字节恒为 0）。
func passkeyUserHandle(user int64) []byte {
	handle := make([]byte, passkeyAuth.UserHandleBytes)
	binary.BigEndian.PutUint64(handle[8:], uint64(user))
	return handle
}

// passkeyHandleUser 反向解析 16 字节 userHandle，校验高 8 字节清零且用户 ID 落在 JS 安全整数正值范围内。
func passkeyHandleUser(handle []byte) (int64, bool) {
	if len(handle) != passkeyAuth.UserHandleBytes || binary.BigEndian.Uint64(handle[:8]) != 0 {
		return 0, false
	}
	user := binary.BigEndian.Uint64(handle[8:])
	return int64(user), user > 0 && user <= uint64(maxSocketID)
}

// newPasskeyID 生成 32 字节密码学随机挑战标识并编码为 Base64URL 字符串。
func newPasskeyID() (string, error) {
	raw := make([]byte, passkeyAuth.ChallengeIDBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", errSessionStore
	}
	return passkeyEncode(raw), nil
}

// passkeyOwner 将系统账号模型适配为 go-webauthn 的 webauthn.User 接口。
type passkeyOwner struct {
	LoginAccount
	display string
	keys    []webauthn.Credential
}

func (u passkeyOwner) WebAuthnID() []byte                         { return passkeyUserHandle(u.UserID) }
func (u passkeyOwner) WebAuthnName() string                       { return u.Username }
func (u passkeyOwner) WebAuthnCredentials() []webauthn.Credential { return u.keys }
func (u passkeyOwner) WebAuthnDisplayName() string {
	if u.display == "" {
		return u.Username
	}
	return u.display
}

// passkeyCredentialInfo 对外展示的 Passkey 凭证摘要（凭证列表与注册成功响应共用）。
type passkeyCredentialInfo struct {
	ID       string  `json:"credential_id"`
	Label    string  `json:"label"`
	Created  string  `json:"created_at"`
	LastUsed *string `json:"last_used_at"`
}

// passkeyCredential 包含持久化存储的完整凭证信息：P-256 公钥坐标（x, y）、签名计数器与备份标志。
type passkeyCredential struct {
	passkeyCredentialInfo
	owner          int64
	x, y           string
	count          uint32
	eligible, back bool
}

// passkeyUse 记录一次登录断言校验通过后需写回数据库的最新签名计数与备份状态。
type passkeyUse struct {
	count uint32
	back  bool
}

// parsePasskeyLabel 解析并校验客户端传入的凭证备注名：缺省或空白回退为 "Passkey"，禁止 NUL 字符与超长文本。
func parsePasskeyLabel(raw json.RawMessage) (string, error) {
	if raw == nil {
		return "Passkey", nil
	}
	var text *string
	if json.Unmarshal(raw, &text) != nil || text == nil {
		return "", errPasskeyInvalid
	}
	label := strings.TrimFunc(*text, jsTrimSpace)
	if utf8.RuneCountInString(label) > passkeyAuth.MaxLabelChars || strings.ContainsRune(label, 0) {
		return "", errPasskeyInvalid
	}
	if label == "" {
		return "Passkey", nil
	}
	return label, nil
}

// passkeyP256 验证一对 32 字节大端坐标 (x, y) 是否确实位于 NIST P-256 椭圆曲线上。
func passkeyP256(x, y []byte) bool {
	return len(x) == 32 && len(y) == 32 &&
		elliptic.P256().IsOnCurve(new(big.Int).SetBytes(x), new(big.Int).SetBytes(y))
}

// passkeyCoordinates 从已验证凭证的 COSE 公钥字节中提取并校验 ES256 / P-256 坐标，返回 Base64URL 编码的 (x, y)。
func passkeyCoordinates(credential *webauthn.Credential) (string, string, bool) {
	key, err := webauthncose.ParsePublicKey(credential.PublicKey)
	point, ok := key.(webauthncose.EC2PublicKeyData)
	// Curve == 1 对应 COSE P-256 曲线，同时校验算法号为契约限定的 ES256 (-7) 且点在曲线上。
	if err != nil || !ok || point.Algorithm != passkeyAuth.Algorithm || point.Curve != 1 || !passkeyP256(point.XCoord, point.YCoord) {
		return "", "", false
	}
	return passkeyEncode(point.XCoord), passkeyEncode(point.YCoord), true
}

// libraryCredential 将数据库存储的坐标与标志位重建为 go-webauthn 可用于验签的 Credential 对象；
// 强制检查坐标有效性与 WebAuthn 不变量（已备份状态 backed_up 必须满足 backup_eligible）。
func (c passkeyCredential) libraryCredential() (webauthn.Credential, error) {
	id, idOK := passkeyDecode(c.ID, 1, passkeyAuth.MaxCredentialIDBytes)
	x, xOK := passkeyDecode(c.x, 32, 32)
	y, yOK := passkeyDecode(c.y, 32, 32)
	if !idOK || !xOK || !yOK || !passkeyP256(x, y) || c.back && !c.eligible {
		return webauthn.Credential{}, errPasskeyProof
	}
	// KeyType 2 (EC2)、Curve 1 (P-256) 与 Algorithm -7 (ES256) 按 COSE 结构重新编码为 CBOR。
	key, err := webauthncbor.Marshal(webauthncose.EC2PublicKeyData{
		PublicKeyData: webauthncose.PublicKeyData{KeyType: 2, Algorithm: passkeyAuth.Algorithm},
		Curve:         1, XCoord: x, YCoord: y,
	})
	if err != nil {
		return webauthn.Credential{}, errSessionStore
	}
	flags := protocol.FlagUserPresent | protocol.FlagUserVerified
	if c.eligible {
		flags |= protocol.FlagBackupEligible
	}
	if c.back {
		flags |= protocol.FlagBackupState
	}
	return webauthn.Credential{ID: id, PublicKey: key,
		Flags: webauthn.NewCredentialFlags(flags), Authenticator: webauthn.Authenticator{SignCount: c.count}}, nil
}

// decodeState 反序列化已消费的挑战会话状态，核对 challenge、RPID、必选 UV 及非条件中介模式，防止跨引擎/跨站点重放。
func (e *passkeyEngine) decodeState(challenge, raw string) (webauthn.SessionData, error) {
	var session webauthn.SessionData
	if json.Unmarshal([]byte(raw), &session) != nil || session.Challenge != challenge || challenge == "" ||
		session.RelyingPartyID != e.web.Config.RPID || session.UserVerification != protocol.VerificationRequired ||
		session.Mediation == protocol.MediationConditional {
		return webauthn.SessionData{}, errPasskeyProof
	}
	return session, nil
}

// register 校验客户端提交的 Passkey 注册证明（Attestation）：
// 核对 Origin 白名单、规范化 credential ID、发现型凭证扩展（credProps.rk 不得显式为 false），
// 调用 go-webauthn 完成验签后提取 P-256 公钥坐标构造待落库凭证。
func (e *passkeyEngine) register(owner int64, session webauthn.SessionData, raw []byte, label string) (passkeyCredential, error) {
	parsed, err := protocol.ParseCredentialCreationResponseBytes(raw)
	if err != nil || !slices.Contains(e.web.Config.RPOrigins, parsed.Response.CollectedClientData.Origin) ||
		parsed.ID != passkeyEncode(parsed.RawID) || len(parsed.RawID) < 1 || len(parsed.RawID) > passkeyAuth.MaxCredentialIDBytes {
		return passkeyCredential{}, errPasskeyProof
	}
	// 若认证器回报了 credProps.rk 且明确为 false，说明非可发现型常驻密钥，拒绝注册。
	if props := parsed.ClientExtensionResults.CredProps; props != nil && props.RK != nil && !*props.RK {
		return passkeyCredential{}, errPasskeyProof
	}
	verified, err := e.web.CreateCredential(passkeyOwner{LoginAccount: LoginAccount{UserID: owner}}, session, parsed)
	if err != nil {
		return passkeyCredential{}, errPasskeyProof
	}
	x, y, ok := passkeyCoordinates(verified)
	if !ok {
		return passkeyCredential{}, errPasskeyProof
	}
	return passkeyCredential{passkeyCredentialInfo: passkeyCredentialInfo{ID: passkeyEncode(verified.ID), Label: label},
		owner: owner, x: x, y: y, count: verified.Authenticator.SignCount, eligible: verified.Flags.BackupEligible, back: verified.Flags.BackupState}, nil
}

// assert 解析无密码登录断言（Assertion）并提取 (ownerUserID, credentialID, verifyFn)：
// verifyFn 延迟到数据库锁住用户行与凭证行后的事务内部执行，确保签章验证、克隆告警检查与单调递增 SignCount 校验具备原子性。
func (e *passkeyEngine) assert(session webauthn.SessionData, raw []byte) (int64, string, func(passkeyCredential) (passkeyUse, error), error) {
	parsed, err := protocol.ParseCredentialRequestResponseBytes(raw)
	if err != nil || !slices.Contains(e.web.Config.RPOrigins, parsed.Response.CollectedClientData.Origin) ||
		parsed.ID != passkeyEncode(parsed.RawID) || len(parsed.RawID) < 1 || len(parsed.RawID) > passkeyAuth.MaxCredentialIDBytes {
		return 0, "", nil, errPasskeyProof
	}
	// 额外校验报文中的 userHandle 为规范化 Base64URL，避免同一二进制句柄的多种编码形式绕过校验。
	var wire struct {
		Response struct {
			UserHandle string `json:"userHandle"`
		} `json:"response"`
	}
	if json.Unmarshal(raw, &wire) != nil || wire.Response.UserHandle != passkeyEncode(parsed.Response.UserHandle) {
		return 0, "", nil, errPasskeyProof
	}
	owner, ok := passkeyHandleUser(parsed.Response.UserHandle)
	if !ok {
		return 0, "", nil, errPasskeyProof
	}
	verify := func(stored passkeyCredential) (passkeyUse, error) {
		credential, err := stored.libraryCredential()
		if err != nil {
			return passkeyUse{}, err
		}
		_, verified, err := e.web.ValidatePasskeyLogin(func(rawID, userHandle []byte) (webauthn.User, error) {
			if stored.owner != owner || !slices.Equal(rawID, credential.ID) || !slices.Equal(userHandle, passkeyUserHandle(stored.owner)) {
				return nil, errPasskeyProof
			}
			return passkeyOwner{LoginAccount: LoginAccount{UserID: stored.owner}, keys: []webauthn.Credential{credential}}, nil
		}, session, parsed)
		count := parsed.Response.AuthenticatorData.Counter
		// 仅允许新旧计数器均为 0（不支持计数器的同步型 Passkey），否则新计数器必须严格大于已存储值以防重放/克隆。
		if err != nil || verified.Authenticator.CloneWarning || (stored.count != 0 || count != 0) && count <= stored.count {
			return passkeyUse{}, errPasskeyProof
		}
		return passkeyUse{count: count, back: verified.Flags.BackupState}, nil
	}
	return owner, parsed.ID, verify, nil
}
