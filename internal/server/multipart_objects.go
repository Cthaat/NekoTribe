// 本文件实现 S3 分片上传的后端对象侧核心处理：远端分片清点与合并（assemble）、
// 流式拉取与深度安全验签/魔数嗅探/预览渲染（verifiedSource），以及带元数据条件写的幂等发布转正（promote/publishVerified）。
// 上下游交互：由 multipart_complete.go 的 finishClaim 调度，底层通过 multipart_provider.go 与 S3 通信；
// matchesObject 同时被 multipart_deleted.go 复用，用于删除前核验最终对象归属元数据。
// 关键不变量：首次认领必须验证远端分片清点；严禁未通过摘要与文件魔数安全检查的对象进入发布路径；412 冲突时必须完整回读校验内容等价性。
package server

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"image"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
)

// inventoryPart 对应 S3 ListParts 响应 XML 中的单个已上传分片条目。
type inventoryPart struct {
	Number int `xml:"PartNumber"`
	ETag   string
	Size   int64
}

// assemble 先调用 S3 ListParts 校验远端分片清点与会话预期完全一致，再发送带 If-None-Match:* 的 CompleteMultipartUpload 合并暂存对象。
// 当 parts 为空（后台恢复路径）时，从远端完整清点反建回执并核对其指纹与数据库持久化的 u.Fingerprint 相等后才允许合并。
func (s *s3Storage) assemble(ctx context.Context, u uploadSession, parts []partReceipt) error {
	q := url.Values{"uploadId": {u.Provider}}
	res, e := s.objectRequest(ctx, "GET", u.Stage, q, nil, nil, 0, "")
	if e != nil {
		return e
	}
	var list struct {
		Part        []inventoryPart
		IsTruncated bool
		Key         string
		UploadId    string
		Bucket      string
	}
	if xmlResult(res, "ListPartsResult", &list) != nil || list.Key != u.Stage || list.UploadId != u.Provider || list.Bucket != s.bucket {
		return errMediaStorage
	}
	if len(parts) == 0 {
		// A background takeover has only the durable fingerprint. Only the exact
		// current inventory can reconstruct the receipt before provider completion.
		if list.IsTruncated || len(list.Part) != partCount(u.Size) {
			return claimError(409)
		}
		for _, p := range list.Part {
			parts = append(parts, partReceipt{p.Number, p.ETag})
		}
		if receiptFingerprint(parts) != u.Fingerprint {
			return claimError(409)
		}
	}
	// 逐片核对数量、无截断、连续编号、ETag 及精确字节大小，任一不符返回 409 清点冲突。
	if list.IsTruncated || len(list.Part) != len(parts) {
		return claimError(409)
	}
	for i, p := range list.Part {
		if p.Number != i+1 || p.ETag != parts[i].ETag || p.Size != partBytes(u.Size, i+1) {
			return claimError(409)
		}
	}
	payload, e := xml.Marshal(struct {
		XMLName xml.Name      `xml:"CompleteMultipartUpload"`
		Parts   []partReceipt `xml:"Part"`
	}{Parts: parts})
	if e != nil {
		return claimError(400)
	}
	// 携带 If-None-Match:* 防止覆盖已存在于暂存路径上的意外对象。
	res, e = s.objectRequest(ctx, "POST", u.Stage, q, map[string]string{"content-type": "application/xml", "if-none-match": "*"}, bytes.NewReader(payload), int64(len(payload)), bytesDigest(payload))
	if e != nil {
		return e
	}
	// S3 can return HTTP 200 followed by an Error document.
	var out struct{ Key, Bucket, ETag string }
	if e := xmlResult(res, "CompleteMultipartUploadResult", &out); e != nil {
		return e
	}
	if out.Key != u.Stage || out.Bucket != s.bucket || out.ETag == "" {
		return errMediaStorage
	}
	return nil
}

// readObject 从 S3 读取指定键的对象流；200 返回响应由调用方关闭 Body，404 映射为 os.ErrNotExist，其余状态返回 errMediaStorage。
func (s *s3Storage) readObject(ctx context.Context, key string) (*http.Response, error) {
	res, e := s.objectRequest(ctx, "GET", key, nil, nil, nil, 0, "")
	if e != nil {
		return nil, e
	}
	if res.StatusCode == 200 {
		return res, nil
	}
	res.Body.Close()
	if res.StatusCode == 404 {
		return nil, os.ErrNotExist
	}
	return nil, errMediaStorage
}

// stagedMedia 持有已通过摘要与安全校验的本地临时媒体文件、嗅探出的类型元数据、图片宽高及可选公开预览图字节。
type stagedMedia struct {
	file          *os.File
	typ           mediaSelectedType
	previews      previewImages
	hasPreviews   bool
	width, height *float64
}

// close 关闭并立即删除本地临时文件，防止大媒体校验在磁盘遗留垃圾文件。
func (s *stagedMedia) close() { name := s.file.Name(); s.file.Close(); os.Remove(name) }

// verifiedSource 获取待发布源文件并落地到临时文件完成全量安全与完整性校验：
// - 首次认领（state=="open"）必须先执行 assemble 合并分片；接管恢复（state=="verifying"）按“暂存对象 -> 已发布原图 -> 重新 assemble”顺序恢复；
// - 校验精确字节数、SHA-256 摘要、真实文件魔数 MIME（禁止 text/* 与 application/json）及 ZIP 容器防伪装（拦截 JAR/XPI/APK 及多义文档）；
// - 对图片提取宽高，对公开域 PNG/JPEG 生成 thumb/medium 预览图与 BlurHash。
func (s *s3Storage) verifiedSource(ctx context.Context, u uploadSession, parts []partReceipt) (*stagedMedia, error) {
	var res *http.Response
	var e error
	fromFinal := false
	// A new claim must validate the provider inventory even if an unexpected
	// object already exists at the staging address. Only a takeover may resume it.
	if u.State == "open" {
		if e = s.assemble(ctx, u, parts); e != nil {
			return nil, e
		}
		res, e = s.readObject(ctx, u.Stage)
		if e != nil {
			return nil, errMediaStorage
		}
	} else {
		res, e = s.readObject(ctx, u.Stage)
	}
	if errors.Is(e, os.ErrNotExist) && u.State == "verifying" {
		// 恢复接管时若暂存对象已被前任清理但提交尚未落库，尝试从已发布原图路径回读继续完成发布。
		res, e = s.readObject(ctx, u.finalKey())
		fromFinal = e == nil
	}
	if errors.Is(e, os.ErrNotExist) {
		if e = s.assemble(ctx, u, parts); e != nil {
			return nil, e
		}
		res, e = s.readObject(ctx, u.Stage)
	}
	if e != nil {
		return nil, errMediaStorage
	}
	defer res.Body.Close()
	// 来自暂存对象的校验失败判为客户端提交非法内容（400）；来自已发布原图的不一致则视为存储异常（503），避免误将已发布会话置 rejected。
	bad := error(claimError(400))
	if fromFinal {
		bad = errMediaStorage
		if !matchesObject(res, u, "original", u.Digest) {
			return nil, bad
		}
	}
	if res.ContentLength < 0 {
		return nil, errMediaStorage
	}
	if res.ContentLength != u.Size {
		return nil, bad
	}
	file, e := os.CreateTemp("", "neko-b13-*")
	if e != nil {
		return nil, errMediaStorage
	}
	src := &stagedMedia{file: file}
	keep := false
	defer func() {
		if !keep {
			src.close()
		}
	}()
	// 一边落盘到临时文件一边增量计算 SHA-256，并用 LimitReader(Size+1) 防止超量读取。
	hash := sha256.New()
	n, e := io.Copy(io.MultiWriter(file, hash), io.LimitReader(res.Body, u.Size+1))
	if e != nil || n != res.ContentLength {
		return nil, errMediaStorage
	}
	if hex.EncodeToString(hash.Sum(nil)) != u.Digest {
		return nil, bad
	}
	typ, e := detectMediaFile(ctx, file, n)
	if ctx.Err() != nil {
		return nil, errMediaStorage
	}
	if e != nil || typ == nil || strings.HasPrefix(typ.MIME, "text/") || typ.MIME == "application/json" {
		return nil, bad
	}
	src.typ = selectMediaFileType(u.Name, "", typ)
	if !src.typ.Supported {
		return nil, bad
	}
	if typ.Ext == "zip" || strings.Contains(typ.MIME, "openxmlformats") || strings.Contains(typ.MIME, "opendocument") {
		// 对 ZIP 及 Office/ODF 压缩容器执行安全检查：拦截 JAR/Mozilla 签名、APK 结构及混装多种文档标记的多义包。
		z, e := zip.NewReader(file, n)
		if e != nil {
			return nil, bad
		}
		markers := 0
		for _, entry := range z.File {
			switch strings.ToLower(entry.Name) {
			case "meta-inf/manifest.mf", "meta-inf/mozilla.rsa":
				return nil, bad
			case "mimetype", "[content_types].xml":
				markers++
			}
			if markers > 1 || mediaAPKName.MatchString(entry.Name) {
				return nil, bad
			}
		}
	}
	if fromFinal && res.Header.Get("Content-Type") != src.typ.MIMEType {
		return nil, errMediaStorage
	}
	if cfg, _, e := image.DecodeConfig(io.NewSectionReader(file, 0, n)); e == nil {
		w, h := float64(cfg.Width), float64(cfg.Height)
		src.width, src.height = &w, &h
	}
	if u.Scope == "public" && (typ.MIME == "image/png" || typ.MIME == "image/jpeg") {
		src.previews, src.hasPreviews = renderPreviews(ctx, file, n)
	}
	keep = true
	return src, nil
}

// matchesObject 核验 S3 响应头中的 b13 自定义归属元数据（upload_id、源文件摘要、角色、当前对象摘要及派生转换标记）与会话完全匹配。
func matchesObject(r *http.Response, u uploadSession, role, digest string) bool {
	h := r.Header
	return h.Get("x-amz-meta-b13-upload-id") == u.ID && h.Get("x-amz-meta-b13-source-sha256") == u.Digest && h.Get("x-amz-meta-b13-role") == role && h.Get("x-amz-meta-b13-object-sha256") == digest && (role == "original" || h.Get("x-amz-meta-b13-transform") == "jpeg-v1")
}

// promote 使用 If-None-Match:* 将已校验的原图或派生预览图写入最终发布路径并附带 b13 归属元数据（私有域附加 private, no-store）。
// 若目标键已存在（HTTP 412，多见于跨节点重试或接管恢复），则回读现存对象并验证其元数据、Content-Type、完整性摘要及尺寸（预览图）完全等价。
func (s *s3Storage) promote(ctx context.Context, u uploadSession, role, key, mime, digest string, src io.Reader, size int64, w, h int) error {
	headers := map[string]string{"content-type": mime, "if-none-match": "*", "x-amz-meta-b13-upload-id": u.ID, "x-amz-meta-b13-source-sha256": u.Digest, "x-amz-meta-b13-role": role, "x-amz-meta-b13-object-sha256": digest}
	if role != "original" {
		headers["x-amz-meta-b13-transform"] = "jpeg-v1"
	}
	if u.Scope != "public" {
		headers["cache-control"] = "private, no-store"
	}
	res, e := s.objectRequest(ctx, "PUT", key, nil, headers, src, size, digest)
	if e != nil {
		return e
	}
	status := res.StatusCode
	res.Body.Close()
	if status == 200 {
		return nil
	}
	if status != 412 {
		return errMediaStorage
	}
	// 命中 412 Precondition Failed：确认已存在对象确实由同一上传会话生成且内容完好，保证发布步骤严格幂等。
	stored, e := s.readObject(ctx, key)
	if e != nil {
		return errMediaStorage
	}
	defer stored.Body.Close()
	existing := stored.Header.Get("x-amz-meta-b13-object-sha256")
	if !uploadSHA.MatchString(existing) || !matchesObject(stored, u, role, existing) || stored.Header.Get("Content-Type") != mime {
		return errMediaStorage
	}
	hash := sha256.New()
	if role == "original" {
		// 原图必须逐字节一致：摘要、体积与实际流哈希均须与会话期望完全匹配。
		if existing != digest || stored.ContentLength != size {
			return errMediaStorage
		}
		n, e := io.Copy(hash, io.LimitReader(stored.Body, size+1))
		if e != nil || n != size {
			return errMediaStorage
		}
	} else {
		// Allow equivalent JPEGs from a different encoder. Bound both compressed bytes and decoded dimensions.
		if stored.ContentLength <= 0 || stored.ContentLength > 16<<20 {
			return errMediaStorage
		}
		b, e := io.ReadAll(io.LimitReader(io.TeeReader(stored.Body, hash), 16<<20+1))
		if e != nil || int64(len(b)) != stored.ContentLength {
			return errMediaStorage
		}
		cfg, typ, e := image.DecodeConfig(bytes.NewReader(b))
		if e != nil || typ != "jpeg" || cfg.Width != w || cfg.Height != h {
			return errMediaStorage
		}
		if _, _, e = image.Decode(bytes.NewReader(b)); e != nil {
			return errMediaStorage
		}
	}
	if hex.EncodeToString(hash.Sum(nil)) != existing {
		return errMediaStorage
	}
	return nil
}

// publishVerified 将通过校验的原图及（若为公开图片）thumb.jpg/medium.jpg 逐一转正写入 S3 最终路径，
// 并构造供 commitUpload 写入 n_media_assets 的 mediaUploadInput 元数据。
func (s *s3Storage) publishVerified(ctx context.Context, u uploadSession, src *stagedMedia) (mediaUploadInput, error) {
	key := u.finalKey()
	in := mediaUploadInput{UserID: u.Owner, Size: u.Size, Key: key, FileName: u.Name, MIMEType: src.typ.MIMEType, MediaType: src.typ.MediaType, AltText: u.Alt, Description: u.Description, Width: src.width, Height: src.height}
	if u.Scope == "public" {
		in.PublicURL = "/storage/" + key
	} else {
		in.AccessScope = u.Scope
		in.PublicURL = privateMediaContentPath(u.MediaID)
	}
	if e := s.promote(ctx, u, "original", key, in.MIMEType, u.Digest, io.NewSectionReader(src.file, 0, u.Size), u.Size, 0, 0); e != nil {
		return in, e
	}
	if src.hasPreviews {
		for _, p := range []struct {
			role string
			b    []byte
		}{{"thumb", src.previews.Thumb}, {"medium", src.previews.Medium}} {
			k := strings.TrimSuffix(key, "original") + p.role + ".jpg"
			cfg, _, e := image.DecodeConfig(bytes.NewReader(p.b))
			if e != nil {
				return in, errMediaStorage
			}
			if e = s.promote(ctx, u, p.role, k, "image/jpeg", bytesDigest(p.b), bytes.NewReader(p.b), int64(len(p.b)), cfg.Width, cfg.Height); e != nil {
				return in, e
			}
			if p.role == "thumb" {
				url := "/storage/" + k
				in.ThumbnailURL = &url
			} else {
				in.MediumKey = k
			}
		}
		in.BlurHash = src.previews.Hash
	}
	return in, nil
}
