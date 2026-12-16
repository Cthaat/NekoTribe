// 本文件负责媒体预览与分片上传特性的 schema 目录校验、增量字段兼容查询以及缩略图/中等图/BlurHash 的发布编排。
// 上下游交互：media_upload.go 在上传公开 JPEG/PNG 时调用 publishPreviews 生成并发布预览资产；
// 媒体读取路径调用 queryMediaProjection 与 scanPreviewMedia，以兼容尚未迁移增量预览列的旧库结构。
// 关键不变量：schema 目录须通过内置 SHA-256 白名单校验；预览发布必须缩略图与中等图同时成功，否则全量回滚并降级为无预览上传。
package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// 内置受信任的媒体 schema 目录文件（旧版与统一版）的 SHA-256 摘要白名单，防止加载被篡改或版本漂移的目录文件。
const (
	mediaCatalogLegacySHA  = "1b90dbb99f7e57b4a9c0baad20841750ad73927ea212ea2a1a54c8840868005a"
	mediaCatalogUnifiedSHA = "9fffb0e7430b1e16fb8d95eda47e314f0a0e81004dc97075f96f913c20821fa4"
)

// mediaDraftContext 作为 context.Value 的私有键，用于在请求上下文中标记是否启用媒体预览扩展读取。
type mediaDraftContext struct{}

// mediaDraftEnabled 判断当前上下文是否已激活 mediaDraft 扩展投影模式。
func mediaDraftEnabled(ctx context.Context) bool {
	_, enabled := ctx.Value(mediaDraftContext{}).(LocalStorageConfig)
	return enabled
}

// loadMediaCatalog 加载媒体分片与预览功能的 schema 目录：path 为空时使用内置契约，否则从磁盘读取；
// 统一换行符为 LF 后核验 SHA-256 白名单，校验失败或 JSON 解析失败返回 nil。
func loadMediaCatalog(path string) *schemaCatalog {
	var data []byte
	if path == "" {
		data = contracts.MediaMultipartSchemaCatalog
	} else {
		var err error
		data, err = os.ReadFile(path)
		if err != nil {
			return nil
		}
	}
	data = bytes.ReplaceAll(data, []byte("\r\n"), []byte("\n"))
	digest := fmt.Sprintf("%x", sha256.Sum256(data))
	if digest != mediaCatalogLegacySHA && digest != mediaCatalogUnifiedSHA {
		return nil
	}
	var c schemaCatalog
	if json.Unmarshal(data, &c) != nil {
		return nil
	}
	return &c
}

// multipartReadiness 抽象分片上传所需数据库 schema 的就绪检查能力。
type multipartReadiness interface {
	CheckMultipartSchema(context.Context, *schemaCatalog, bool) error
}

// CheckMultipartSchema 验证数据库具备 media-multipart 特性对应的表与列；
// 当 private 为 true 时，额外校验 N_MEDIA_ASSETS.ACCESS_SCOPE 列及取值检查约束。
func (s OracleSessions) CheckMultipartSchema(ctx context.Context, c *schemaCatalog, private bool) error {
	if c == nil {
		return errMediaSchema
	}
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return errMediaSchema
	}
	defer conn.Close()
	if validateFeatureSchema(ctx, conn, *c, "media-multipart") != nil {
		return errMediaSchema
	}
	if private {
		return checkMultipartScope(ctx, conn)
	}
	return nil
}

// previewReadiness 抽象媒体预览增量列（blurhash 与 medium_storage_key）的就绪检查能力。
type previewReadiness interface {
	previewColumnsReady(context.Context, *schemaCatalog) bool
}

// previewColumnsReady 校验当前连接归属正确 schema 且 N_MEDIA_ASSETS 的两个增量预览列均已就绪，
// 供上传路径决定是否执行预览图渲染与落库。
func (s OracleSessions) previewColumnsReady(ctx context.Context, catalog *schemaCatalog) bool {
	if catalog == nil {
		return false
	}
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return false
	}
	defer conn.Close()
	if !schemaOwnerMatches(ctx, conn) {
		return false
	}
	checked := 0
	for _, step := range catalog.Feature.Steps {
		if step.Kind == "column" && step.Table == "N_MEDIA_ASSETS" {
			if checkSchemaTable(ctx, conn, step) != nil {
				return false
			}
			checked++
		}
	}
	return checked == 2
}

// checkMultipartScope 校验 N_MEDIA_ASSETS.ACCESS_SCOPE 列的定义、非空默认值及枚举检查约束。
func checkMultipartScope(ctx context.Context, q schemaQueryer) error {
	return checkSchemaTable(ctx, q, schemaStep{Table: "N_MEDIA_ASSETS", Columns: json.RawMessage(`[{"name":"ACCESS_SCOPE","type":"VARCHAR2(16)","nullable":false,"default":"'public'"}]`), Constraints: []schemaConstraint{{Type: "C", Expression: "access_scope IN ('public','chat','post')"}}})
}

// previewSelect 在 mediaDraft 模式下向媒体基础查询投影追加 blurhash、medium_storage_key 和 storage_key 三列。
func previewSelect(ctx context.Context, query string) string {
	if !mediaDraftEnabled(ctx) {
		return query
	}
	return strings.Replace(query, "ma.status,ma.created_at", "ma.status,ma.created_at,ma.blurhash,ma.medium_storage_key,ma.storage_key", 1)
}

// Old readers can still serve their original projection before the additive
// columns arrive. The fallback preserves all joins and authorization predicates.
// queryMediaProjection 执行媒体查询：开启 mediaDraft 时优先查询增量预览列，若遇到旧库尚未加列导致的 ORA-00904，
// 自动回退为等价的 NULL 占位投影，保持联表与鉴权条件完全不变。
func queryMediaProjection(ctx context.Context, q schemaQueryer, query string, args ...any) (*sql.Rows, error) {
	rows, err := q.QueryContext(ctx, previewSelect(ctx, query), args...)
	if mediaDraftEnabled(ctx) && oracleErrorCode(err, "ORA-00904") {
		legacy := strings.Replace(query, "ma.status,ma.created_at", "ma.status,ma.created_at,NULL,NULL,NULL", 1)
		return q.QueryContext(ctx, legacy, args...)
	}
	return rows, err
}

// publishedPreview 记录单个已发布预览对象的存储键及回滚清理/句柄释放回调。
type publishedPreview struct {
	key     string
	cleanup func() error
	release func()
}

// publishPreviews 为公开的 JPEG/PNG 图片渲染缩略图（.thumb.jpg）、中等预览图（.medium.jpg）与 BlurHash 并发布至存储后端。
// 预览属于增强能力：渲染失败或任意一个衍生图发布失败时自动清理已发布对象并降级为无预览（返回空回调），不阻断原图上传；
// 全部成功时回填 in.ThumbnailURL/in.MediumKey/in.BlurHash，并返回供数据库事务回滚使用的 cleanup 与 release 回调。
func publishPreviews(ctx context.Context, m *mediaMultipart, config LocalStorageConfig, in *mediaUploadInput) (func(), func()) {
	noop := func() {}
	// 仅对公开 JPEG/PNG 生成预览；私密媒体禁止衍生公开可访问的预览文件。
	if in.AccessScope != "" || (in.MIMEType != "image/jpeg" && in.MIMEType != "image/png") {
		return noop, noop
	}
	f, err := m.OpenSelected()
	if err != nil {
		return noop, noop
	}
	imgs, ok := renderPreviews(ctx, f, in.Size)
	f.Close()
	if !ok {
		return noop, noop
	}
	var objects []publishedPreview
	cleanup := func() {
		for _, o := range objects {
			if o.cleanup() != nil {
				log.Print("media preview cleanup unavailable")
			}
		}
	}
	release := func() {
		for _, o := range objects {
			o.release()
		}
	}
	// 临时借用 m.Selected 复用 publishRouteMedia 发布预览文件，并在函数退出时恢复原始选中文件信息。
	original := m.Selected
	defer func() { m.Selected = original }()
	for i, data := range [][]byte{imgs.Thumb, imgs.Medium} {
		key := in.Key + []string{".thumb.jpg", ".medium.jpg"}[i]
		name := "preview-" + key[strings.LastIndexByte(key, '/')+1:]
		tmp, e := m.request.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if e != nil {
			break
		}
		m.files = append(m.files, name)
		_, e = tmp.Write(data)
		closed := tmp.Close()
		if e != nil || closed != nil {
			break
		}
		m.Selected = mediaTempFile{Name: name, MIME: "image/jpeg", path: name, Size: int64(len(data))}
		undo, closeObject, e := publishRouteMedia(ctx, m, config, key, "image/jpeg")
		if e != nil {
			break
		}
		objects = append(objects, publishedPreview{key, undo, closeObject})
	}
	// 必须确保缩略图与中等图成对发布成功，否则立即清理半成品并回退至无预览状态。
	if len(objects) != 2 {
		cleanup()
		release()
		return noop, noop
	}
	thumb := "/storage/" + objects[0].key
	in.ThumbnailURL = &thumb
	in.MediumKey = objects[1].key
	in.BlurHash = imgs.Hash
	return cleanup, release
}

// scanPreviewMedia 按当前上下文是否启用 mediaDraft 扫描 PostMedia 行；启用时额外读取 BlurHash、中等图键与原图键。
func scanPreviewMedia(ctx context.Context, row notificationScanner, prefix ...any) (PostMedia, error) {
	if !mediaDraftEnabled(ctx) {
		return scanPostMedia(row, prefix...)
	}
	var hash, key, original sql.NullString
	p, err := scanPostMedia(scannerWithExtra{row, []any{&hash, &key, &original}}, prefix...)
	p.BlurHash, p.mediumKey, p.originalKey = hash.String, key.String, original.String
	return p, err
}
