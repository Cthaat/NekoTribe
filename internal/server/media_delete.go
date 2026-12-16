// media_delete.go 负责媒体资源删除接口（DELETE /api/v2/media/{id}）、业务引用完整性检查、草稿异步出箱删除及本地/S3 物理对象安全清理。
// 核心流程：鉴权与参数校验 -> 事务行锁核对归属与全链路引用（帖子/群组/私信/已发布 URL）-> 若启用异步出箱则同事务入队删库，否则提交删库后清理主文件及衍生预览图。
// 关键不变量：被任何业务引用的媒体禁止删除（返回 409）；本地删除使用 os.OpenRoot 并逐级 Lstat 阻止符号链接、非常规文件以及 temp/ 与非法 private/ 路径。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// mediaDeleteRecord 描述数据库删除事务的产出，包含是否已删除、是否已进入异步清理队列以及待删对象的存储键与预览 URL。
type mediaDeleteRecord struct {
	Deleted, Queued                         bool
	Key, PublicURL, ThumbnailURL, MediumKey string
}

// errMediaInUse 表示目标媒体仍被帖子、群组或私信等业务记录引用，路由层据此返回 HTTP 409。
var errMediaInUse = errors.New("media in use")

// mediaReferenceContract 映射 contracts.MediaDeleteReferences 契约，提供引用检查 SQL 及群组图片存储键/别名正则。
type mediaReferenceContract struct {
	CheckReferences   string `json:"checkReferences"`
	KeyPattern        string `json:"keyPattern"`
	AliasPattern      string `json:"aliasPattern"`
	LookupGroupImages string `json:"lookupGroupImages"`
	LockGroupImage    string `json:"lockGroupImage"`
}

// mediaReferences 在启动时解析并强校验媒体删除引用契约，缺失任一字段则 panic 终止启动。
var mediaReferences = func() mediaReferenceContract {
	var spec mediaReferenceContract
	if err := json.Unmarshal(contracts.MediaDeleteReferences, &spec); err != nil ||
		spec.CheckReferences == "" || spec.KeyPattern == "" || spec.AliasPattern == "" ||
		spec.LookupGroupImages == "" || spec.LockGroupImage == "" {
		panic("invalid media delete reference contract")
	}
	return spec
}()

// 预编译群组图片别名路径与标准存储键校验正则。
var groupImageAlias = regexp.MustCompile(mediaReferences.AliasPattern)
var groupImageKey = regexp.MustCompile(mediaReferences.KeyPattern)

// managedGroupImageKey 从群组图片引用（支持受管别名或相对/同源 URL）提取并校验标准受管存储键；非受管地址返回空串。
func managedGroupImageKey(policy StorageURLPolicy, reference string) string {
	url := strings.TrimFunc(reference, jsTrimSpace)
	var key string
	if alias := groupImageAlias.FindStringSubmatch(url); alias != nil {
		key = alias[3]
	} else {
		if end := strings.IndexAny(url, "?#"); end >= 0 {
			url = url[:end]
		}
		key, _ = mediaManagedKey(policy, url)
	}
	if groupImageKey.MatchString(key) {
		return key
	}
	return ""
}

// mediaDeleteStore 定义媒体资产删除仓储接口。
type mediaDeleteStore interface {
	DeleteMedia(context.Context, int64, float64) (mediaDeleteRecord, error)
}

// mediaSegment 校验并提取 /api/v2/media/{id} 路径中的单段媒体 ID。
func mediaSegment(path string) (string, bool) {
	const prefix = "/api/v2/media/"
	if !strings.HasPrefix(path, prefix) {
		return "", false
	}
	id := strings.TrimPrefix(path, prefix)
	return id, id != "" && !strings.Contains(id, "/")
}

// deleteMedia 处理 DELETE /api/v2/media/{id} 请求：执行鉴权、删库、错误码映射及未入队场景下的同步物理文件清理。
func deleteMedia(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, raw string) {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	decoded, err := url.PathUnescape(raw)
	id, valid := postNullableNumber(decoded)
	if err != nil || !valid || id <= 0 {
		respond(w, 400, 40001, "id 参数错误", nil)
		return
	}
	store, ok := repository.(mediaDeleteStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 启用媒体草稿/出箱特性时把 StorageURLPolicy 放入上下文，供仓储校验已发布 URL 引用与构造删除出箱记录。
	ctx := r.Context()
	if config.LocalStorage.mediaDraft {
		ctx = context.WithValue(ctx, mediaDeleteURLContext{}, config.Storage)
	}
	record, err := store.DeleteMedia(ctx, user, id)
	if errors.Is(err, errMediaSchema) {
		uploadError(w, 503)
		return
	}
	if errors.Is(err, errMediaInUse) {
		respond(w, 409, 40901, "媒体正在使用", nil)
		return
	}
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !record.Deleted {
		respond(w, 404, 40401, "媒体不存在", nil)
		return
	}
	// 已由数据库事务写入异步删除出箱的记录直接返回成功，物理清理交由后台 worker 执行。
	if record.Queued {
		respond(w, 200, 200, "media deleted", nil)
		return
	}
	// 同步清理路径：先删主存储对象，再按是否存在 medium 变体决定并行尽力清理所有归属当前主文件的衍生预览图。
	err = deleteMediaReference(config.LocalStorage, config.Storage, record.Key, record.PublicURL)
	if record.MediumKey != "" {
		// Attempt each owned sibling even when a preceding removal failed.
		// 即使主文件或前一个衍生文件删除失败，仍尝试删除其余归属当前主文件的 medium/thumb 衍生对象并聚合错误。
		if ownedPreviewKey(record.Key, record.MediumKey, "medium") {
			err = errors.Join(err, deleteMediaReference(config.LocalStorage, config.Storage, record.MediumKey, ""))
		}
		thumb, _ := mediaManagedKey(config.Storage, record.ThumbnailURL)
		if ownedPreviewKey(record.Key, thumb, "thumb") {
			err = errors.Join(err, deleteMediaReference(config.LocalStorage, config.Storage, thumb, ""))
		}
	} else if err == nil {
		err = deleteMediaReference(config.LocalStorage, config.Storage, "", record.ThumbnailURL)
	}
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	respond(w, 200, 200, "media deleted", nil)
}

// DeleteMedia 在单个数据库事务中锁定当前用户的媒体行、校验所有业务引用、可选写入删除出箱，并删除资产记录。
func (s OracleSessions) DeleteMedia(ctx context.Context, user int64, id float64) (mediaDeleteRecord, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return mediaDeleteRecord{}, errSessionStore
	}
	defer tx.Rollback()
	// 仅锁定且删除归属当前操作者的资产行，草稿模式下额外读取 medium_storage_key 字段。
	const read = `SELECT storage_key, public_url, thumbnail_url FROM n_media_assets WHERE media_id=:media_id AND owner_user_id=:user_id FOR UPDATE`
	var key, public, thumbnail sql.NullString
	mediaID := sql.Named("media_id", id)
	owner := sql.Named("user_id", user)
	var medium sql.NullString
	query := read
	dest := []any{&key, &public, &thumbnail}
	if mediaDraftEnabled(ctx) {
		query = strings.Replace(query, "thumbnail_url FROM", "thumbnail_url, medium_storage_key FROM", 1)
		dest = append(dest, &medium)
	}
	err = tx.QueryRowContext(ctx, query, mediaID, owner).Scan(dest...)
	if errors.Is(err, sql.ErrNoRows) {
		return mediaDeleteRecord{}, nil
	}
	if err != nil {
		if mediaDraftEnabled(ctx) && privateMediaSchemaMissing(err) {
			return mediaDeleteRecord{}, errMediaSchema
		}
		return mediaDeleteRecord{}, errSessionStore
	}
	// 对保留前缀（已发布/受保护）的存储键，先核验发布状态表与架构完整性。
	if reservedMediaKey(key.String) {
		cfg, _ := ctx.Value(mediaDraftContext{}).(LocalStorageConfig)
		if _, err := verifyPublished(ctx, tx, cfg, key.String); err != nil {
			return mediaDeleteRecord{}, errMediaSchema
		}
	}
	// 按契约 SQL 检查通用业务引用；草稿模式下将预览衍生键视图并入引用扫描范围。
	var inUse int
	refs := mediaReferences.CheckReferences
	if mediaDraftEnabled(ctx) {
		refs = strings.Replace(refs, "FROM n_media_assets asset", "FROM (SELECT k.*,k.public_url AS thumbnail_url FROM "+previewAssetKeys+" k UNION ALL SELECT media_id,storage_key,public_url,thumbnail_url FROM n_media_assets) asset", 1)
	}
	err = tx.QueryRowContext(ctx, refs, mediaID).Scan(&inUse)
	if err == nil {
		return mediaDeleteRecord{}, errMediaInUse
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return mediaDeleteRecord{}, errSessionStore
	}
	// 对保留键资产额外校验其公网已发布 URL 是否仍被外部业务引用。
	if policy, ok := ctx.Value(mediaDeleteURLContext{}).(StorageURLPolicy); ok && reservedMediaKey(key.String) {
		if err := checkPublishedURLs(ctx, tx, policy, int64(id), key.String, medium.String, thumbnail.String); err != nil {
			return mediaDeleteRecord{}, err
		}
	}
	// 校验该媒体是否仍关联在私信附件中。
	linked, err := directAssetLinked(ctx, tx, mediaID)
	if err != nil {
		return mediaDeleteRecord{}, err
	}
	if linked {
		return mediaDeleteRecord{}, errMediaInUse
	}
	// 开启草稿出箱且非保留键时，在同一事务内登记删除出箱任务，保证删库与物理清理的最终一致性。
	cfg, enabled := ctx.Value(mediaDraftContext{}).(LocalStorageConfig)
	queued := enabled && !reservedMediaKey(key.String)
	if queued {
		policy, ok := ctx.Value(mediaDeleteURLContext{}).(StorageURLPolicy)
		if !ok || checkDeleteOutbox(ctx, tx, cfg.mediaCatalog) != nil {
			return mediaDeleteRecord{}, errMediaSchema
		}
		if err := enqueueMediaDelete(ctx, tx, cfg, policy, int64(id), user, key.String, public.String, thumbnail.String, medium.String); err != nil {
			return mediaDeleteRecord{}, err
		}
	}
	const remove = `DELETE FROM n_media_assets WHERE media_id=:media_id AND owner_user_id=:user_id`
	count, err := postTxExecute(ctx, tx, remove, mediaID, owner)
	if err != nil {
		return mediaDeleteRecord{}, errSessionStore
	}
	if count == 0 {
		return mediaDeleteRecord{}, nil
	}
	if count != 1 || tx.Commit() != nil {
		return mediaDeleteRecord{}, errSessionStore
	}
	return mediaDeleteRecord{Deleted: true, Queued: queued, Key: key.String, PublicURL: public.String, ThumbnailURL: thumbnail.String, MediumKey: medium.String}, nil
}

// mediaManagedKey 根据存储 URL 策略从相对路径或同源绝对 URL（CDN/BaseURL）解析并归一化受管对象键；非受管外链返回空串。
func mediaManagedKey(policy StorageURLPolicy, reference string) (string, error) {
	if reference == "" {
		return "", nil
	}
	if policy.invalidPublicBase || hasStorageCredentials(policy) {
		return "", errLocalFileKey
	}
	basePath := policy.PublicBase
	if basePath == "" {
		basePath = "/storage"
	}
	prefixes := []string{basePath + "/", "/storage/", "/uploads/", "/upload/"}
	find := func(value string) (string, error) {
		for _, prefix := range prefixes {
			if strings.HasPrefix(value, prefix) {
				return normalizeLocalFileKey(strings.TrimPrefix(value, prefix))
			}
		}
		return "", nil
	}
	if strings.HasPrefix(reference, "/") {
		return find(reference)
	}
	base := policy.CDNBaseURL
	if base == "" {
		base = policy.BaseURL
	}
	if base == "" {
		return "", nil
	}
	parsed, err := url.Parse(reference)
	if err != nil {
		return "", nil
	}
	origin, err := url.Parse(base + "/")
	if err != nil || !sameURLOrigin(parsed, origin) {
		return "", nil
	}
	return find(parsed.EscapedPath())
}

// deleteMediaReference 安全删除单个物理媒体对象：优先采用显式 storageKey，否则从受管 URL 解析键，并区分 S3 与本地根目录隔离删除。
func deleteMediaReference(config LocalStorageConfig, policy StorageURLPolicy, storageKey, reference string) error {
	key := storageKey
	if key == "" {
		var err error
		key, err = mediaManagedKey(policy, reference)
		if err != nil || key == "" {
			return err
		}
	}
	key, err := normalizeLocalFileKey(key)
	if err != nil {
		return err
	}
	// 目录安全边界：从 URL 推算出的 private/ 键静默跳过，显式拒绝删除 temp/ 临时区及格式非法的 private/ 键。
	prefix, _, _ := strings.Cut(key, "/")
	if strings.EqualFold(prefix, "private") && storageKey == "" {
		return nil
	}
	if strings.EqualFold(prefix, "temp") || (strings.EqualFold(prefix, "private") && !isPrivateStorageKey(key)) {
		return errLocalFileKey
	}
	if config.Unsupported {
		return errors.New("storage unavailable")
	}
	if config.s3 != nil {
		return config.s3.delete(context.Background(), key)
	}
	rootPath := config.Root
	if rootPath == "" {
		rootPath = "./storage"
	}
	// 使用 os.OpenRoot 将文件操作牢牢限制在存储根目录内，根目录或目标文件已不存在时视为幂等成功。
	root, err := os.OpenRoot(rootPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	// 逐级 Lstat 校验整条路径：禁止任意中间或末级符号链接，要求所有父级为目录且目标本身为普通文件。
	parts := strings.Split(key, "/")
	for i := range parts {
		info, err := root.Lstat(filepath.Join(parts[:i+1]...))
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || (i < len(parts)-1 && !info.IsDir()) || (i == len(parts)-1 && !info.Mode().IsRegular()) {
			return errLocalFileKey
		}
	}
	err = root.Remove(filepath.FromSlash(key))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
