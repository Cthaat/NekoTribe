// 本文件实现分片上传初始化接口（POST /api/v2/media/uploads/init）、核心会话结构 uploadSession，
// 以及被分片上传各子模块共享的参数解析、身份核验、路径派生与错误状态映射工具。
// 上下游交互：S3 模式下调用 multipart_provider.go 创建远端分片上传并签发分片预签名 PUT URL，
// 本地存储模式下直接下发直传路径回退方案；会话元数据写入 Oracle 的 n_media_upload_sessions 表。
// 关键不变量：会话过期时间不超过临时凭证截止时间；仅当数据库事务明确回滚时才主动 abort 远端 S3 上传，防止误杀提交结果不明的会话。
package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// 分片上传字段格式约束正则：UUIDv4 上传 ID、规范 MIME、64 位小写 SHA-256 十六进制摘要及存储实例 ID。
var uploadUUID = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
var uploadMIME = regexp.MustCompile("^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$")
var uploadSHA = regexp.MustCompile("^[0-9a-f]{64}$")
var storeIDPattern = regexp.MustCompile("^[a-z0-9][a-z0-9._-]{0,63}$")

// claimError 将分片上传状态机中的预期 HTTP 状态码（400/404/409/503）编码为 error 沿调用栈向上透传。
type claimError int

func (e claimError) Error() string { return "multipart claim unavailable" }

// claimStatus 提取错误中封装的 claimError 状态码；非 claimError 统一降级为 503（存储暂不可用）。
func claimStatus(err error) int {
	var e claimError
	if errors.As(err, &e) {
		return int(e)
	}
	return 503
}

// uploadSession 映射 n_media_upload_sessions 中的单条分片上传会话及其租约/指纹状态。
type uploadSession struct {
	ID, Name, MIME, Digest, Scope, Alt, Description string
	Store, Stage, Provider, State, Fingerprint      string
	Owner, Size, MediaID, Epoch                     int64
	Expires                                         time.Time
}

// stem 生成该上传会话在对象存储中的规范相对主干路径 b13/v1/{owner}/{mediaID}/{uploadID}。
func (u uploadSession) stem() string { return fmt.Sprintf("b13/v1/%d/%d/%s", u.Owner, u.MediaID, u.ID) }

// validStore 校验会话绑定的存储实例 ID、UUID、属主/媒体 ID 及暂存对象键均与当前运行的 S3 配置严格一致。
func (u uploadSession) validStore(cfg LocalStorageConfig) bool {
	return cfg.s3 != nil && storeIDPattern.MatchString(cfg.storeID) && u.Store == cfg.storeID && uploadUUID.MatchString(u.ID) && u.Owner > 0 && u.MediaID > 0 && u.Stage == "temp/"+u.stem()+"/source"
}

// finalKey 根据访问域派生发布后的原图权威对象键（公开位于 posts/，私有位于 private/{scope}/）。
func (u uploadSession) finalKey() string {
	if u.Scope == "public" {
		return "posts/" + u.stem() + "/original"
	}
	return "private/" + u.Scope + "/" + u.stem() + "/original"
}

// uploadBody 严格读取分片上传接口的 JSON 请求体：
// 要求 Content-Type 为 application/json、无 URL 查询串、体积 <=128KiB、合法 UTF-8 及合法 JSON 代理对。
func uploadBody(r *http.Request) (map[string]json.RawMessage, bool) {
	typ, _, e := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if e != nil || typ != "application/json" || r.URL.RawQuery != "" {
		return nil, false
	}
	b, e := io.ReadAll(io.LimitReader(r.Body, 131073))
	if e != nil || len(b) > 131072 || !utf8.Valid(b) || !validJSONSurrogates(b) {
		return nil, false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(b, &fields) != nil || fields == nil {
		return nil, false
	}
	return fields, true
}

// uploadInitFields 校验并解析初始化请求字段：禁止未知键与 null 值，
// 强制约束文件大小在 [1B, 500MB]、安全文件名（无控制字符与路径分隔符）、规范 MIME/SHA-256 及合法作用域。
func uploadInitFields(f map[string]json.RawMessage) (u uploadSession, ok bool) {
	fields := map[string]*string{"file_name": &u.Name, "mime_type": &u.MIME, "sha256": &u.Digest, "access_scope": &u.Scope, "alt_text": &u.Alt, "description": &u.Description}
	for k, v := range f {
		if k == "file_size" {
			if json.Unmarshal(v, &u.Size) != nil {
				return u, false
			}
			continue
		}
		dst, known := fields[k]
		if !known || bytes.Equal(v, []byte("null")) || json.Unmarshal(v, dst) != nil {
			return u, false
		}
	}
	control := func(r rune) bool { return r < 32 || r == 127 || r == '/' || r == '\\' }
	return u, u.Size >= 1 && u.Size <= 524288000 && strings.TrimSpace(u.Name) != "" && len(u.Name) <= 255 && u.Name != "." && u.Name != ".." && strings.IndexFunc(u.Name, control) < 0 && len(u.MIME) <= 100 && uploadMIME.MatchString(u.MIME) && uploadSHA.MatchString(u.Digest) && (u.Scope == "public" || u.Scope == "post" || u.Scope == "chat") && len(u.Alt) <= 500 && len(u.Description) <= 1000
}

// uploadInitStore 定义分片上传初始化所需的库表就绪检查、账号状态核验、媒体 ID 预留与会话落库接口。
type uploadInitStore interface {
	multipartReadiness
	UploadActorAllowed(context.Context, int64) (bool, error)
	ReserveMedia(context.Context) (int64, error)
	InsertUpload(context.Context, uploadSession) (bool, error)
}

// UploadActorAllowed 检查目标用户是否处于激活且正常（is_active=1 且 status='active'）状态，封禁/停用账号禁止上传或恢复。
func (s OracleSessions) UploadActorAllowed(ctx context.Context, user int64) (bool, error) {
	var n int
	e := s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM n_users WHERE user_id=:id AND is_active=1 AND status='active'`, sql.Named("id", user)).Scan(&n)
	return n == 1, e
}

// ReserveMedia 从 Oracle 序列 seq_media_id 预先分配全局唯一媒体 ID，以便在上传初始化阶段即锁定规范对象路径。
func (s OracleSessions) ReserveMedia(ctx context.Context) (int64, error) {
	var id int64
	e := s.DB.QueryRowContext(ctx, "SELECT seq_media_id.NEXTVAL FROM dual").Scan(&id)
	return id, e
}

// InsertUpload 在事务内插入初始状态为 open 的上传会话。
// 返回值的首个布尔标志 safe 表示“若返回错误，是否确认事务未提交（可安全 abort 远端 S3 分片上传）”：
// 仅在 BeginTx 失败或 INSERT 报错且 Rollback 成功时返回 true；Commit 结果不明时返回 false 避免误杀已提交会话。
func (s OracleSessions) InsertUpload(ctx context.Context, u uploadSession) (bool, error) {
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return true, e
	}
	_, e = tx.ExecContext(ctx, `INSERT INTO n_media_upload_sessions(upload_id,owner_id,media_id,access_scope,file_name,mime_type,expected_size,expected_sha256,alt_text,description,store_id,staging_key,provider_upload_id,state,expires_at) VALUES(:id,:owner,:media,:access_scope,:file_name,:mime,:file_size,:digest,:alt,:description,:store,:stage,:provider,'open',TO_TIMESTAMP(:expiry,'YYYY-MM-DD"T"HH24:MI:SS'))`,
		u.ID, u.Owner, u.MediaID, u.Scope, u.Name, u.MIME, u.Size, u.Digest, u.Alt, u.Description, u.Store, u.Stage, u.Provider, u.Expires.UTC().Format("2006-01-02T15:04:05"))
	if e != nil {
		return tx.Rollback() == nil, e
	}
	return false, tx.Commit()
}

// uploadError 按固定文案表将状态码（400/403/404/409/503）统一序列化为标准错误响应。
func uploadError(w http.ResponseWriter, status int) {
	respond(w, status, status*100+1, map[int]string{400: "上传参数无效", 403: "操作受限", 404: "上传不存在", 409: "上传状态冲突", 503: "媒体存储暂不可用"}[status], nil)
}

// uploadActor 校验登录态、断言存储层实现 uploadInitStore 并确认当前用户账号处于可上传的激活态。
func uploadActor(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository) (int64, uploadInitStore, bool) {
	owner, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return 0, nil, false
	}
	s, ok := repo.(uploadInitStore)
	if !ok {
		uploadError(w, 503)
		return 0, nil, false
	}
	allowed, e := s.UploadActorAllowed(r.Context(), owner)
	if e != nil {
		uploadError(w, 503)
		return 0, nil, false
	}
	if !allowed {
		uploadError(w, 403)
		return 0, nil, false
	}
	return owner, s, true
}

// uploadPartURL 表示签发给客户端直传 S3 的单个分片编号及对应的 AWS SigV4 预签名 PUT URL。
type uploadPartURL struct {
	Number int    `json:"part_number"`
	URL    string `json:"url"`
}

// initMultipart 处理 POST /api/v2/media/uploads/init：
// - 本地存储模式直接返回 mode="local" 与对应上传端点；
// - S3 模式先计算受临时凭证截止时间裁剪的会话有效期，再预留 media_id、创建远端分片上传、落库会话并签发全部分片预签名 URL。
func initMultipart(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, c RefreshConfig) {
	owner, s, ok := uploadActor(w, r, codec, repo)
	if !ok {
		return
	}
	fields, ok := uploadBody(r)
	u, valid := uploadInitFields(fields)
	if !ok || !valid {
		uploadError(w, 400)
		return
	}
	cfg := c.LocalStorage
	ctx := r.Context()
	// 初始化前先核验数据库分片上传表结构及私有域（如需）的 access_scope 约束均已就绪。
	if s.CheckMultipartSchema(ctx, cfg.mediaCatalog, u.Scope != "public") != nil {
		uploadError(w, 503)
		return
	}
	if cfg.provider == "local" {
		// 本地存储不走 S3 分片直传，引导客户端回退到现有服务端直传接口。
		path := "/api/v2/media"
		if u.Scope != "public" {
			path += "/private"
		}
		respond(w, 200, 200, "upload initialized", map[string]string{"mode": "local", "upload_path": path})
		return
	}
	if cfg.provider != "s3" || cfg.s3 == nil || !storeIDPattern.MatchString(cfg.storeID) {
		uploadError(w, 503)
		return
	}
	// 默认授予 900 秒上传窗口；若启用临时 STS 凭证，则将窗口上限裁剪至凭证过期时刻之前，避免签出必然过期的 URL。
	start := c.clock().UTC().Truncate(time.Second)
	u.Expires = start.Add(900 * time.Second)
	if cfg.s3.token != "" || cfg.credentialExpirySet {
		if cfg.credentialExpiry.IsZero() {
			uploadError(w, 503)
			return
		}
		if cfg.credentialExpiry.Before(u.Expires) {
			u.Expires = cfg.credentialExpiry.UTC().Truncate(time.Second)
		}
	}
	ttl := int64(u.Expires.Sub(start) / time.Second)
	if ttl < 1 {
		uploadError(w, 503)
		return
	}
	var e error
	u.Owner = owner
	u.Store = cfg.storeID
	u.ID, e = randomUUID()
	if e != nil {
		uploadError(w, 503)
		return
	}
	u.MediaID, e = s.ReserveMedia(ctx)
	if e != nil || u.MediaID <= 0 {
		uploadError(w, 503)
		return
	}
	u.Stage = "temp/" + u.stem() + "/source"
	u.Provider, e = cfg.s3.startUpload(ctx, u.Stage)
	if e != nil {
		uploadError(w, 503)
		return
	}
	safe, e := s.InsertUpload(ctx, u)
	if e != nil {
		// 仅在确认数据库事务已回滚时主动中止远端上传；Commit 状态不确定时交由桶生命周期规则清理。
		if safe {
			cfg.s3.abortUpload(ctx, u.Stage, u.Provider)
		}
		uploadError(w, 503)
		return
	}
	// 为每个 8 MiB 分片生成带精确 Content-Length 签名约束的预签名 PUT URL。
	parts := make([]uploadPartURL, partCount(u.Size))
	for i := range parts {
		parts[i] = uploadPartURL{i + 1, cfg.s3.signedPart(u.Stage, u.Provider, i+1, partBytes(u.Size, i+1), start, ttl)}
	}
	respond(w, 200, 200, "upload initialized", map[string]any{"mode": "s3", "upload_id": u.ID, "expires_at": u.Expires.Format(time.RFC3339), "part_size": partSize, "parts": parts})
}
