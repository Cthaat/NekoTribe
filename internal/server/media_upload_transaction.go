// 本文件实现媒体上传的数据库原子落库事务（CreateMediaAtomic）以及基础/私密表结构预检。
// 上下游交互：在 media_upload.go 将媒体文件发布到存储后端后调用，写入 n_media_assets 并回读规范化的 PostMedia 响应。
// 关键不变量：严格维护 result.CleanupSafe 语义——事务尚未开始提交且回滚确认成功时才允许调用方删除刚发布的存储对象，
// 一旦进入 Commit 阶段或回滚结果不可确认，CleanupSafe 保持 false 防止误删可能已生效的资产文件。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// errMediaSchema 表示媒体主表或增量特性列（如 access_scope）未通过 schema 校验。
var errMediaSchema = errors.New("media schema unavailable")

// mediaUploadInput 汇总待写入 n_media_assets 的全部业务字段、存储定位与可选预览元数据。
type mediaUploadInput struct {
	MediumKey, BlurHash                                                 string
	UserID, Size                                                        int64
	Key, PublicURL, FileName, MediaType, MIMEType, AltText, Description string
	AccessScope                                                         string
	Width, Height, Duration                                             *float64
	ThumbnailURL                                                        *string
}

// CleanupSafe only concerns the object created by this request. It becomes
// false once commit starts or when rollback cannot be confirmed.
// mediaUploadResult 返回新创建的媒体实体及对象回滚清理安全标志 CleanupSafe。
type mediaUploadResult struct {
	Media       PostMedia
	CleanupSafe bool
}

// verifyMediaUploadSchema 校验数据库满足内置 MediaSchemaCatalog 中 "media" 特性的表结构定义。
func verifyMediaUploadSchema(ctx context.Context, conn *sql.Conn) error {
	var catalog schemaCatalog
	if json.Unmarshal(contracts.MediaSchemaCatalog, &catalog) != nil {
		return errMediaSchema
	}
	if validateFeatureSchema(ctx, conn, catalog, "media") != nil {
		return errMediaSchema
	}
	return nil
}

// CreateMediaAtomic 使用标准 schema 校验器执行媒体资产原子落库。
func (s OracleSessions) CreateMediaAtomic(ctx context.Context, input mediaUploadInput, policy StorageURLPolicy) (mediaUploadResult, error) {
	return s.createMediaAtomic(ctx, input, policy, verifyMediaUploadSchema)
}

// CheckPrivateMediaUploadSchema 通过零行探测快速确认 n_media_assets 表已存在 access_scope 列。
func (s OracleSessions) CheckPrivateMediaUploadSchema(ctx context.Context) error {
	rows, err := s.DB.QueryContext(ctx, "SELECT access_scope FROM n_media_assets WHERE 1=0")
	if err != nil {
		return errMediaSchema
	}
	defer rows.Close()
	if rows.Next() || rows.Err() != nil {
		return errMediaSchema
	}
	return nil
}

// createMediaAtomic 在单连接事务内完成媒体 ID 分配、schema 校验、按模式（公开/私密/带预览）写入、回读校验与提交；
// 接受可注入的 verify 回调便于单元测试验证 schema 失败分支。
func (s OracleSessions) createMediaAtomic(ctx context.Context, input mediaUploadInput, policy StorageURLPolicy, verify func(context.Context, *sql.Conn) error) (result mediaUploadResult, err error) {
	// 事务开启前任何前置校验或连接失败均未写入数据库，因此调用方可安全清理刚发布的存储对象。
	result.CleanupSafe = true
	private := input.AccessScope != ""
	if input.UserID <= 0 || input.Size <= 0 || input.Key == "" || (!private && input.PublicURL == "") {
		return result, errSessionStore
	}
	if private {
		key, err := normalizePrivateMediaStorageKey(input.Key, input.AccessScope)
		if err != nil || key != input.Key {
			return result, errSessionStore
		}
	}
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return result, errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			result.Media = PostMedia{}
			err = errSessionStore
		}
	}()
	// 预先从序列分配 media_id；私密媒体需用此 ID 生成受鉴权代理路径 /api/v2/media/<id>/content 并禁用缩略图。
	var id int64
	if conn.QueryRowContext(ctx, `SELECT seq_media_id.NEXTVAL FROM dual`).Scan(&id) != nil || id <= 0 {
		return result, errSessionStore
	}
	if private {
		if id > 9007199254740991 {
			return result, errSessionStore
		}
		input.PublicURL = privateMediaContentPath(id)
		input.ThumbnailURL = nil
	}
	if verify(ctx, conn) != nil {
		return result, errMediaSchema
	}
	tx, e := conn.BeginTx(ctx, nil)
	if e != nil {
		return result, errSessionStore
	}
	// 一旦开启事务即假设清理不安全；仅在尚未尝试 Commit 且明确 Rollback 成功时才恢复 CleanupSafe=true。
	result.CleanupSafe = false
	commitAttempted := false
	defer func() {
		if !commitAttempted {
			if e := tx.Rollback(); e == nil {
				result.CleanupSafe = true
			} else {
				result.CleanupSafe = false
				result.Media = PostMedia{}
				err = errSessionStore
			}
		}
	}()
	// 按上传模式选择对应列集合：普通公开资产不写新增列以保持向后兼容，私密资产附加 access_scope，带预览公开资产附加 blurhash 与 medium_storage_key。
	const columns = `media_id,owner_user_id,media_type,file_name,storage_key,public_url,file_size,mime_type,width,height,duration,thumbnail_url,alt_text,description,status`
	const values = `:media_id,:owner_user_id,:media_type,:file_name,:storage_key,:public_url,:file_size,:mime_type,:width,:height,:duration,:thumbnail_url,:alt_text,:description,'ready'`
	insert := `INSERT INTO n_media_assets (` + columns + `) VALUES (` + values + `)`
	binds := []any{sql.Named("media_id", id), sql.Named("owner_user_id", input.UserID), sql.Named("media_type", input.MediaType), sql.Named("file_name", input.FileName), sql.Named("storage_key", input.Key), sql.Named("public_url", input.PublicURL), sql.Named("file_size", input.Size), sql.Named("mime_type", input.MIMEType), sql.Named("width", input.Width), sql.Named("height", input.Height), sql.Named("duration", input.Duration), sql.Named("thumbnail_url", input.ThumbnailURL), sql.Named("alt_text", nullablePostString(input.AltText)), sql.Named("description", nullablePostString(input.Description))}
	if private {
		insert = `INSERT INTO n_media_assets (` + columns + `,access_scope) VALUES (` + values + `,:access_scope)`
		binds = append(binds, sql.Named("access_scope", input.AccessScope))
	}
	if !private && input.BlurHash != "" {
		insert = `INSERT INTO n_media_assets (` + columns + `,blurhash,medium_storage_key) VALUES (` + values + `,:blurhash,:medium_storage_key)`
		binds = append(binds, sql.Named("blurhash", input.BlurHash), sql.Named("medium_storage_key", input.MediumKey))
	}
	inserted, e := tx.ExecContext(ctx, insert, binds...)
	if e != nil {
		if private && privateMediaSchemaMissing(e) {
			return result, errMediaSchema
		}
		return result, errSessionStore
	}
	count, e := inserted.RowsAffected()
	if e != nil || count != 1 {
		return result, errSessionStore
	}
	// 在提交前先于事务内回读新写入记录，校验数据库落盘结果并完成 URL/预览字段归一化。
	const read = `SELECT media_id,media_type,file_name,public_url,file_size,mime_type,width,height,duration,thumbnail_url,alt_text,description,status,created_at FROM n_media_assets WHERE media_id=:media_id`
	var media PostMedia
	var kind, name, public, mime, thumb, alt, description, status sql.NullString
	var size sql.NullInt64
	var width, height, duration sql.NullFloat64
	var created sql.NullTime
	if tx.QueryRowContext(ctx, read, sql.Named("media_id", id)).Scan(&media.MediaID, &kind, &name, &public, &size, &mime, &width, &height, &duration, &thumb, &alt, &description, &status, &created) != nil {
		return result, errSessionStore
	}
	media.MediaType = kind.String
	media.FileName = name.String
	media.FileSize = size.Int64
	media.MIMEType = mime.String
	media.Width = nullableFloat(width)
	media.Height = nullableFloat(height)
	media.Duration = nullableFloat(duration)
	media.AltText = nullableString(alt)
	media.Description = nullableString(description)
	media.Status = status.String
	if private {
		if media.MediaID != id || public.String != input.PublicURL || thumb.Valid {
			return result, errSessionStore
		}
		media.PublicURL = input.PublicURL
	} else {
		media.PublicURL, e = normalizeAvatarURL(policy, public.String)
		if e != nil {
			return result, errSessionStore
		}
		if thumb.Valid && thumb.String != "" {
			value, e := normalizeAvatarURL(policy, thumb.String)
			if e != nil {
				return result, errSessionStore
			}
			media.ThumbnailURL = &value
		}
	}
	if date := profileDate(created); date != nil {
		media.CreatedAt = *date
	}
	if !private && input.BlurHash != "" {
		media.BlurHash, media.mediumKey, media.originalKey = input.BlurHash, input.MediumKey, input.Key
		if normalizePostMedia(policy, &media) != nil {
			return result, errSessionStore
		}
	}
	// 标记即将提交：即便 tx.Commit 返回错误，因数据库提交状态可能模糊，CleanupSafe 必须保持 false 避免误删已提交对象。
	commitAttempted = true
	if tx.Commit() != nil {
		return result, errSessionStore
	}
	result.Media = media
	return result, nil
}
