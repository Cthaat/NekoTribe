// 本文件实现用户头像上传路由及对应的 Oracle 事务替换逻辑。
// 核心流程：鉴权 -> 校验 multipart 配额并读取文件魔数识别 jpg/png/gif -> 发布对象到媒体存储 -> 在锁定用户行的事务中插入媒体记录并更新用户头像指针。
// 关键不变量：仅当数据库事务尚未进入 Commit 且已确认回滚成功时，才允许触发已上传存储文件的清理回调，避免提交不确定时误删有效媒体。
package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// avatarSpec 映射嵌入契约 UserAvatarContract 中的头像配额、允许的图片魔数签名及 SQL 语句。
type avatarSpec struct {
	MaxFileBytes, MaxFieldBytes int64
	MaxFiles, MaxFields         int
	Formats                     []struct {
		Hex, MIME, Extension string
		prefix               []byte
	}
	SQL map[string]string
}

// avatarContract 在包初始化阶段解析头像上传契约并预解码图片魔数字节，契约损坏时立即中止启动。
var avatarContract = func() avatarSpec {
	var spec avatarSpec
	if err := json.Unmarshal(contracts.UserAvatarContract, &spec); err != nil {
		panic("invalid avatar contract")
	}
	for i := range spec.Formats {
		var err error
		spec.Formats[i].prefix, err = hex.DecodeString(spec.Formats[i].Hex)
		if err != nil {
			panic("invalid avatar signature")
		}
	}
	return spec
}()

// avatarStore 抽象用户头像替换持久化能力；cleanupSafe 为 true 表示事务已明确未提交，可安全回滚清理媒体文件。
type avatarStore interface {
	ReplaceUserAvatar(context.Context, mediaUploadInput) (int64, bool, error)
}

// ReplaceUserAvatar 在单个数据库事务中锁定用户行、分配安全整数范围内的媒体 ID、插入媒体记录并更新用户头像字段。
// 一旦开始调用 tx.Commit，cleanupSafe 固定为 false，防止提交超时/不确定状态下误删已落库引用的文件。
func (s OracleSessions) ReplaceUserAvatar(ctx context.Context, input mediaUploadInput) (id int64, cleanupSafe bool, err error) {
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return 0, true, errSessionStore
	}
	commitStarted := false
	defer func() {
		if !commitStarted {
			cleanupSafe = tx.Rollback() == nil
		}
	}()
	user := sql.Named("user_id", input.UserID)
	var locked int64
	// 锁定用户行防止并发覆盖，并校验序列号位于 JS 安全整数范围（<= 2^53 - 1）。
	if tx.QueryRowContext(ctx, avatarContract.SQL["lock"], user).Scan(&locked) != nil || locked != input.UserID ||
		tx.QueryRowContext(ctx, avatarContract.SQL["next"]).Scan(&id) != nil || id <= 0 || id > 9007199254740991 {
		return 0, false, errSessionStore
	}
	reference := []any{user, sql.Named("media_id", id), sql.Named("public_url", input.PublicURL)}
	result, e := tx.ExecContext(ctx, avatarContract.SQL["insert"], append(reference, sql.Named("file_name", input.FileName),
		sql.Named("storage_key", input.Key), sql.Named("file_size", input.Size), sql.Named("mime_type", input.MIMEType))...)
	if e != nil {
		return 0, false, errSessionStore
	}
	count, e := result.RowsAffected()
	if e != nil || count != 1 {
		return 0, false, errSessionStore
	}
	result, e = tx.ExecContext(ctx, avatarContract.SQL["update"], reference...)
	if e != nil {
		return 0, false, errSessionStore
	}
	count, e = result.RowsAffected()
	if e != nil || count != 1 {
		return 0, false, errSessionStore
	}
	commitStarted = true
	if tx.Commit() != nil {
		return 0, false, errSessionStore
	}
	return id, false, nil
}

// uploadUserAvatar 处理用户头像上传 HTTP 请求：校验身份、请求格式、文件魔数与文件名安全性，
// 完成存储发布与数据库事务替换后返回规范化后的头像地址与媒体 ID。
func uploadUserAvatar(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	serverError := func() { respond(w, 500, 50001, "服务器内部错误", nil) }
	store, ok := repository.(avatarStore)
	if !ok {
		serverError()
		return
	}
	contentType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || contentType != "multipart/form-data" {
		respond(w, 400, 40001, "请使用 multipart/form-data 上传头像", nil)
		return
	}
	if config.LocalStorage.Unsupported {
		respond(w, http.StatusServiceUnavailable, 50301, "媒体存储暂不可用", nil)
		return
	}
	// 为 multipart 边界与请求头预留 10 MiB 缓冲，防止超大请求体耗尽内存或磁盘。
	r.Body = http.MaxBytesReader(w, r.Body, avatarContract.MaxFileBytes+avatarContract.MaxFieldBytes+(10<<20))
	limits := mediaMultipartLimits{fileBytes: avatarContract.MaxFileBytes, totalBytes: avatarContract.MaxFileBytes,
		fieldBytes: avatarContract.MaxFieldBytes, files: avatarContract.MaxFiles, fields: avatarContract.MaxFields}
	media, err := parseMediaMultipartWithAlias(r, config.LocalStorage, limits, "avatar")
	if err != nil {
		switch {
		case errors.Is(err, errMediaNoFile):
			respond(w, 400, 40001, "上传文件为空", nil)
		case errors.Is(err, errMediaMultipart):
			respond(w, 400, 40001, "头像上传失败", nil)
		default:
			serverError()
		}
		return
	}
	defer func() {
		if media.Close() != nil {
			log.Print("avatar temporary cleanup failed")
		}
	}()
	// 读取文件前 8 字节按契约魔数识别真实图片格式，避免信任客户端声明的 Content-Type 或后缀名。
	source, err := media.OpenSelected()
	if err != nil {
		serverError()
		return
	}
	var data [8]byte
	size, err := io.ReadFull(source, data[:])
	closeErr := source.Close()
	if (err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF)) || closeErr != nil {
		serverError()
		return
	}
	format, mimeType := "", ""
	for _, candidate := range avatarContract.Formats {
		if bytes.HasPrefix(data[:size], candidate.prefix) {
			format, mimeType = candidate.Extension, candidate.MIME
			break
		}
	}
	if format == "" {
		respond(w, 400, 40001, "头像仅支持 jpg、png、gif 图片", nil)
		return
	}
	// 过滤含路径分隔符、控制字符或超长的原始文件名，异常时回退为安全的默认文件名。
	name := media.Selected.Name
	if name == "" || len(name) > 255 || strings.ContainsAny(name, "/\\") || strings.ContainsFunc(name, func(r rune) bool { return r < 32 || r == 127 }) {
		name = "avatar" + format
	}
	id, err := randomUUID()
	if err != nil {
		serverError()
		return
	}
	now := config.clock().UTC()
	key := fmt.Sprintf("avatars/%d/%04d/%02d/%s%s", user, now.Year(), now.Month(), id, format)
	url, err := normalizeAvatarURL(config.Storage, "/storage/"+key)
	if err != nil {
		serverError()
		return
	}
	// 先发布媒体对象再写库；仅在数据库明确未提交（cleanupSafe=true）时执行补偿清理。
	cleanup, release, err := publishRouteMedia(r.Context(), media, config.LocalStorage, key, mimeType)
	if err != nil {
		serverError()
		return
	}
	defer release()
	mediaID, cleanupSafe, err := store.ReplaceUserAvatar(r.Context(), mediaUploadInput{UserID: user, Size: media.Selected.Size, Key: key, PublicURL: url, FileName: name, MIMEType: mimeType})
	if err != nil {
		if cleanupSafe && cleanup() != nil {
			log.Print("avatar rollback storage cleanup failed")
		}
		serverError()
		return
	}
	respond(w, 200, 200, "success", map[string]any{"avatar_url": url, "avatar_media_id": mediaID})
}
