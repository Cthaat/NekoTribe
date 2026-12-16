// 本文件负责 b13 分片上传协议已发布媒体对象键的格式解析、数据库绑定核验与受控读取分发。
// 上下游交互：由 storage_local_http.go（公开媒体）与 media_private_read.go（私有媒体）在命中 reservedMediaKey 后调用 serveVerifiedMedia；
// 下游联查 n_media_upload_sessions 与 n_media_assets 确认发布态与对象一致性，再委托 s3Storage.serveWithType 按可信 MIME 输出对象。
// 关键不变量：绝不直接放行未绑定至 complete 会话与 ready 资产的保留前缀对象，避免暴露未提交或错配存储实例的孤立文件。
package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"strings"
)

// publicationRef 保存从 b13 规范化发布路径中解析出的上传 ID、媒体 ID、属主、对象角色与访问域。
type publicationRef struct {
	id             string
	mediaID, owner int64
	role, scope    string
}

// parsePublishedKey 严格解析 b13 发布对象键：
// 公开域格式为 posts/b13/v1/{owner}/{mediaID}/{uuid}/(original|thumb.jpg|medium.jpg)；
// 私有域格式为 private/(chat|post)/b13/v1/{owner}/{mediaID}/{uuid}/original（私有域不提供派生预览图）。
// 同时校验 owner/mediaID 为无前导零的正整数且 UUID 符合 v4 规范，防止路径变形绕过校验。
func parsePublishedKey(key string) (p publicationRef, ok bool) {
	fields := strings.Split(key, "/")
	p.scope = "public"
	if len(fields) == 8 && fields[0] == "private" && (fields[1] == "chat" || fields[1] == "post") {
		p.scope = fields[1]
		fields = fields[1:]
	} else if len(fields) != 7 || fields[0] != "posts" {
		return p, false
	}
	if fields[1] != "b13" || fields[2] != "v1" || !uploadUUID.MatchString(fields[5]) {
		return p, false
	}
	p.owner, _ = strconv.ParseInt(fields[3], 10, 64)
	p.mediaID, _ = strconv.ParseInt(fields[4], 10, 64)
	// 反向格式化比对可排除前导零或符号前缀，确保路径与数据库派生键逐字节唯一对应。
	if p.owner < 1 || p.mediaID < 1 || strconv.FormatInt(p.owner, 10) != fields[3] || strconv.FormatInt(p.mediaID, 10) != fields[4] {
		return p, false
	}
	p.role = fields[6]
	p.id = fields[5]
	return p, p.role == "original" || p.scope == "public" && (p.role == "thumb.jpg" || p.role == "medium.jpg")
}

// reservedMediaKey 判断对象键是否属于 b13 分片上传保留命名空间；
// 命中该前缀的读取必须经由 verifyPublished 校验，删除清理也走专用保留回执对账流程而非普通 outbox。
func reservedMediaKey(k string) bool {
	return strings.HasPrefix(k, "posts/b13/") || strings.HasPrefix(k, "private/chat/b13/") || strings.HasPrefix(k, "private/post/b13/")
}

// verifyPublished 联表核验目标发布键是否在 Oracle 中绑定到已完成的上传会话与 ready 媒体资产，并返回权威 MIME 类型。
// 不存在或派生预览键未登记时返回 404（claimError(404)），存储实例/作用域/原图键/MIME 不一致时返回 503 拒绝服务。
func verifyPublished(ctx context.Context, q mediaQueryRow, cfg LocalStorageConfig, key string) (string, error) {
	p, ok := parsePublishedKey(key)
	if !ok {
		return "", claimError(404)
	}
	var u uploadSession
	var mime, original string
	var thumb, medium sql.NullString
	query := `SELECT s.upload_id,s.media_id,s.owner_id,s.access_scope,s.store_id,s.staging_key,a.storage_key,a.mime_type,a.thumbnail_url,a.medium_storage_key FROM n_media_upload_sessions s JOIN n_media_assets a ON a.media_id=s.media_id AND a.owner_user_id=s.owner_id WHERE s.upload_id=:id AND s.media_id=:media AND s.owner_id=:owner AND s.state='complete' AND a.status='ready'`
	if p.role != "original" {
		// 派生缩略图/中图必须满足完整的预览集不变量（blurhash、路径与公开作用域校验）。
		query += previewSetSQL
	}
	e := q.QueryRowContext(ctx, query, p.id, p.mediaID, p.owner).Scan(&u.ID, &u.MediaID, &u.Owner, &u.Scope, &u.Store, &u.Stage, &original, &mime, &thumb, &medium)
	if errors.Is(e, sql.ErrNoRows) {
		return "", claimError(404)
	}
	// 核验当前存储实例 ID、权威最终路径及访问作用域严格匹配，防止跨存储或元数据漂移导致越权读取。
	if e != nil || !u.validStore(cfg) || original != u.finalKey() || u.Scope != p.scope {
		return "", claimError(503)
	}
	if p.role == "original" {
		if !uploadMIME.MatchString(mime) {
			return "", claimError(503)
		}
		return mime, nil
	}
	if p.role == "thumb.jpg" && !strings.HasSuffix(thumb.String, "/"+key) || p.role == "medium.jpg" && medium.String != key {
		return "", claimError(404)
	}
	return "image/jpeg", nil
}

// publishedReader 抽象验证已发布媒体对象并返回可信 MIME 类型的存储只读接口。
type publishedReader interface {
	publishedType(context.Context, LocalStorageConfig, string) (string, error)
}

// publishedType 通过 OracleSessions 验证 b13 发布对象绑定关系并返回对应 Content-Type。
func (s OracleSessions) publishedType(ctx context.Context, c LocalStorageConfig, k string) (string, error) {
	return verifyPublished(ctx, s.DB, c, k)
}

// serveVerifiedMedia 先向数据库确认保留路径对象的发布绑定与可信 MIME，再从 S3 透传流式响应。
func serveVerifiedMedia(w http.ResponseWriter, r *http.Request, repo SessionRepository, c LocalStorageConfig, key string, private bool) {
	reader, ok := repo.(publishedReader)
	if !ok {
		storageHTTPError(w, private, 503, "Storage unavailable")
		return
	}
	mime, e := reader.publishedType(r.Context(), c, key)
	if e != nil {
		storageHTTPError(w, private, claimStatus(e), "Media unavailable")
		return
	}
	c.s3.serveWithType(w, r, key, private, mime)
}
