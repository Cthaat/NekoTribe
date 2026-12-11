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

const (
	mediaCatalogLegacySHA  = "1b90dbb99f7e57b4a9c0baad20841750ad73927ea212ea2a1a54c8840868005a"
	mediaCatalogUnifiedSHA = "9fffb0e7430b1e16fb8d95eda47e314f0a0e81004dc97075f96f913c20821fa4"
)

type mediaDraftContext struct{}

func mediaDraftEnabled(ctx context.Context) bool {
	_, enabled := ctx.Value(mediaDraftContext{}).(LocalStorageConfig)
	return enabled
}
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

type multipartReadiness interface {
	CheckMultipartSchema(context.Context, *schemaCatalog, bool) error
}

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

type previewReadiness interface {
	previewColumnsReady(context.Context, *schemaCatalog) bool
}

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

func checkMultipartScope(ctx context.Context, q schemaQueryer) error {
	return checkSchemaTable(ctx, q, schemaStep{Table: "N_MEDIA_ASSETS", Columns: json.RawMessage(`[{"name":"ACCESS_SCOPE","type":"VARCHAR2(16)","nullable":false,"default":"'public'"}]`), Constraints: []schemaConstraint{{Type: "C", Expression: "access_scope IN ('public','chat','post')"}}})
}

func previewSelect(ctx context.Context, query string) string {
	if !mediaDraftEnabled(ctx) {
		return query
	}
	return strings.Replace(query, "ma.status,ma.created_at", "ma.status,ma.created_at,ma.blurhash,ma.medium_storage_key,ma.storage_key", 1)
}

// Old readers can still serve their original projection before the additive
// columns arrive. The fallback preserves all joins and authorization predicates.
func queryMediaProjection(ctx context.Context, q schemaQueryer, query string, args ...any) (*sql.Rows, error) {
	rows, err := q.QueryContext(ctx, previewSelect(ctx, query), args...)
	if mediaDraftEnabled(ctx) && oracleErrorCode(err, "ORA-00904") {
		legacy := strings.Replace(query, "ma.status,ma.created_at", "ma.status,ma.created_at,NULL,NULL,NULL", 1)
		return q.QueryContext(ctx, legacy, args...)
	}
	return rows, err
}

type publishedPreview struct {
	key     string
	cleanup func() error
	release func()
}

func publishPreviews(ctx context.Context, m *mediaMultipart, config LocalStorageConfig, in *mediaUploadInput) (func(), func()) {
	noop := func() {}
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

func scanPreviewMedia(ctx context.Context, row notificationScanner, prefix ...any) (PostMedia, error) {
	if !mediaDraftEnabled(ctx) {
		return scanPostMedia(row, prefix...)
	}
	var hash, key, original sql.NullString
	p, err := scanPostMedia(scannerWithExtra{row, []any{&hash, &key, &original}}, prefix...)
	p.BlurHash, p.mediumKey, p.originalKey = hash.String, key.String, original.String
	return p, err
}
