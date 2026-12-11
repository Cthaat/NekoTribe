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

type inventoryPart struct {
	Number int `xml:"PartNumber"`
	ETag   string
	Size   int64
}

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

type stagedMedia struct {
	file          *os.File
	typ           mediaSelectedType
	previews      previewImages
	hasPreviews   bool
	width, height *float64
}

func (s *stagedMedia) close() { name := s.file.Name(); s.file.Close(); os.Remove(name) }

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
func matchesObject(r *http.Response, u uploadSession, role, digest string) bool {
	h := r.Header
	return h.Get("x-amz-meta-b13-upload-id") == u.ID && h.Get("x-amz-meta-b13-source-sha256") == u.Digest && h.Get("x-amz-meta-b13-role") == role && h.Get("x-amz-meta-b13-object-sha256") == digest && (role == "original" || h.Get("x-amz-meta-b13-transform") == "jpeg-v1")
}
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
