// 本文件实现受鉴权私密媒体读取接口（GET /api/v2/media/:id/content）的权限核验、存储键解析与对象下发。
// 核心流程：readPrivateMediaContent 鉴权后调用 ReadPrivateMedia 在数据库层核验 viewer 可见性（兼容聊天线程隔离
// 及直连附件表渐进部署回退），校验返回键符合 private/<scope>/ 约束，再按是否保留分片发布键分发至对应文件下发路径。
// 关键不变量：越权、不存在或键格式不合法统一返回 404 避免信息泄露；底层 schema 缺失返回 503。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// privateMediaReadQuery 在初始化阶段从内置契约加载标准私密媒体读取鉴权 SQL，缺失则 panic。
var privateMediaReadQuery = func() string {
	var spec struct {
		Query string `json:"query"`
	}
	if err := json.Unmarshal(contracts.MediaPrivateRead, &spec); err != nil || strings.TrimSpace(spec.Query) == "" {
		panic("invalid private media read contract")
	}
	return spec.Query
}()

// privateMediaReader 抽象按访问者与媒体 ID 解析私密对象存储键与作用域的仓储能力。
type privateMediaReader interface {
	ReadPrivateMedia(context.Context, int64, int64) (key, scope string, err error)
}

// ReadPrivateMedia 查询 viewer 是否有权读取指定私密媒体并返回其 (storage_key, access_scope)。
// 若数据库启用了聊天线程隔离列，自动向 SQL 注入线程可见性守卫；优先查询支持私信直连附件的扩展 SQL，
// 当直连附件表尚未创建时平滑回退到基础 privateMediaReadQuery。
func (s OracleSessions) ReadPrivateMedia(ctx context.Context, viewer, media int64) (string, string, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return "", "", err
	}
	defer conn.Close()
	threaded, err := chatThreadColumn(ctx, conn)
	if err != nil {
		return "", "", err
	}
	var key, scope sql.NullString
	args := []any{sql.Named("viewer_id", viewer), sql.Named("media_id", media)}
	view := threadViewer(ctx, viewer)
	// 当聊天线程列存在时，在消息附件关联谓词处精准注入线程访问守卫，避免跨子线程读取私密聊天媒体。
	query := func(base string) string {
		if !threaded {
			return base
		}
		const channelPredicate = "cm.media_id = a.media_id AND m.is_deleted = 0"
		return strings.Replace(base, channelPredicate, channelPredicate+view.guard("m"), 1)
	}
	read := func(base string) error {
		statement := query(base)
		// 防御性校验：启用线程隔离但守卫未能注入到 SQL 模板时拒绝执行，避免静默绕过隔离检查。
		if threaded && statement == base {
			return errChatThreadUnavailable
		}
		return conn.QueryRowContext(ctx, statement, view.binds(statement, args...)...).Scan(&key, &scope)
	}
	err = read(directExtrasContract.SQL["private_media_read"])
	if directExtrasAbsent(ctx, conn, "attachment_table_present", err) {
		err = read(privateMediaReadQuery)
	}
	return key.String, scope.String, err
}

// privateMediaContentSegment 匹配 "/api/v2/media/<id>/content" 路径并提取媒体 ID 段。
func privateMediaContentSegment(path string) (string, bool) {
	path, ok := strings.CutSuffix(path, "/content")
	if !ok {
		return "", false
	}
	return mediaSegment(path)
}

// privateMediaContentPath 构造私密媒体对外暴露的受鉴权内容代理路径，避免泄露底层存储路径。
func privateMediaContentPath(id int64) string {
	return "/api/v2/media/" + strconv.FormatInt(id, 10) + "/content"
}

// normalizePrivateMediaStorageKey 规范化私密对象键并强制校验作用域为 chat/post 且键前缀为 private/<scope>/。
func normalizePrivateMediaStorageKey(raw, scope string) (string, error) {
	key, err := normalizeLocalFileKey(raw)
	if err != nil || (scope != "chat" && scope != "post") || !strings.HasPrefix(key, "private/"+scope+"/") {
		return "", errLocalFileKey
	}
	return key, nil
}

// privateMediaSchemaMissing 判断错误是否源于私密媒体或聊天线程相关的表/列尚未迁移（ORA-00904/ORA-00942）。
func privateMediaSchemaMissing(err error) bool {
	return errors.Is(err, errChatThreadUnavailable) || oracleErrorCode(err, "ORA-00904") || oracleErrorCode(err, "ORA-00942")
}

// oracleErrorCode 优先通过驱动结构化 ErrorCode() 接口，其次按错误文本前缀匹配指定 Oracle 错误码。
func oracleErrorCode(err error, code string) bool {
	if err == nil {
		return false
	}
	var oracleErr interface{ ErrorCode() string }
	if errors.As(err, &oracleErr) {
		return oracleErr.ErrorCode() == code
	}
	return strings.HasPrefix(err.Error(), code+":")
}

// respondPrivateMediaError 将私密媒体访问失败的 HTTP 状态码统一映射为前端约定的中文业务错误响应。
func respondPrivateMediaError(w http.ResponseWriter, status int) {
	switch status {
	case http.StatusNotFound:
		respond(w, status, 40401, "媒体不存在", nil)
	case http.StatusRequestedRangeNotSatisfiable:
		respond(w, status, 41601, "请求范围无效", nil)
	case http.StatusServiceUnavailable:
		respond(w, status, 50301, "媒体存储暂不可用", nil)
	default:
		respond(w, http.StatusInternalServerError, 50001, "服务器内部错误", nil)
	}
}

// readPrivateMediaContent 处理私密媒体内容下载请求：完成鉴权、数据库权限解析、私密键规范化校验，
// 并按普通存储键与分片发布保留键分别下发受保护的媒体内容流。
func readPrivateMediaContent(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config LocalStorageConfig, raw string) {
	viewer, media, ok := interactionIdentity(w, r, codec, repository, raw)
	if !ok {
		return
	}
	// 限制用户 ID 位于正的 JS 安全整数范围内，防止异常令牌 ID 进入数据库查询。
	if viewer <= 0 || viewer > 9007199254740991 {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	store, ok := repository.(privateMediaReader)
	if !ok {
		respondPrivateMediaError(w, http.StatusServiceUnavailable)
		return
	}
	rawKey, scope, err := store.ReadPrivateMedia(r.Context(), viewer, media)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		if privateMediaSchemaMissing(err) {
			respondPrivateMediaError(w, http.StatusServiceUnavailable)
		} else {
			respondPrivateMediaError(w, http.StatusInternalServerError)
		}
		return
	}
	// 无访问权限（sql.ErrNoRows）或返回的存储键不符合私密路径规范时，统一返回 404 避免枚举探测。
	key, keyErr := normalizePrivateMediaStorageKey(rawKey, scope)
	if err != nil || keyErr != nil {
		respondPrivateMediaError(w, http.StatusNotFound)
		return
	}
	if config.Unsupported {
		respondPrivateMediaError(w, http.StatusServiceUnavailable)
		return
	}
	// 若命中分片上传保留键格式，须额外核验键中编码的 mediaID 与 scope 与当前请求完全一致后再经验证通道下发。
	if reservedMediaKey(key) {
		publication, valid := parsePublishedKey(rawKey)
		if !valid || rawKey != key || publication.mediaID != media || publication.scope != scope {
			respondPrivateMediaError(w, http.StatusNotFound)
			return
		}
		serveVerifiedMedia(w, r, repository, config, key, true)
		return
	}
	serveStorageObject(w, r, config, key, true)
}
