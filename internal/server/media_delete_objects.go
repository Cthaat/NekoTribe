package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
)

// Called only inside the adapter's verified namespace/key exclusion.
func removeIntentObject(ctx context.Context, c LocalStorageConfig, volume *os.Root, i MediaDeleteIntent) (MediaDeleteDecision, error) {
	if i.StoreKind == "local" {
		if volume == nil || i.Kind != "fenced-sha256" {
			return DeleteUnknown, nil
		}
		return removeLocalIntent(ctx, volume, i)
	}
	if c.s3 == nil {
		return DeleteUnknown, nil
	}
	return removeS3Intent(ctx, c.s3, i)
}

func digestMatches(ctx context.Context, r io.Reader, size int64, want string) (bool, error) {
	if size < 0 || size > defaultMediaMultipartLimits.fileBytes {
		return false, nil
	}
	h := sha256.New()
	n, err := io.Copy(h, mediaContextReader{ctx: ctx, source: io.LimitReader(r, size+1)})
	return err == nil && n == size && hex.EncodeToString(h.Sum(nil)) == want, err
}

func removeLocalIntent(ctx context.Context, volume *os.Root, i MediaDeleteIntent) (MediaDeleteDecision, error) {
	parts := strings.Split(i.Key, "/")
	parent, err := volume.OpenRoot(".")
	if err != nil {
		return DeleteTransient, err
	}
	defer func() { parent.Close() }()
	for _, dir := range parts[:len(parts)-1] {
		entry, err := parent.Lstat(dir)
		if errors.Is(err, os.ErrNotExist) {
			return DeleteAbsent, nil
		}
		if err != nil {
			return DeleteTransient, err
		}
		if !entry.IsDir() || entry.Mode()&os.ModeSymlink != 0 {
			return DeleteUnknown, nil
		}
		child, err := parent.OpenRoot(dir)
		if err != nil {
			return DeleteTransient, err
		}
		info, err := child.Stat(".")
		if err != nil || !os.SameFile(entry, info) {
			child.Close()
			return DeleteUnknown, err
		}
		parent.Close()
		parent = child
	}
	name := parts[len(parts)-1]
	entry, err := parent.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return DeleteAbsent, nil
	}
	if err != nil {
		return DeleteTransient, err
	}
	if !entry.Mode().IsRegular() {
		return DeleteUnknown, nil
	}
	f, err := parent.Open(name)
	if err != nil {
		return DeleteTransient, err
	}
	info, err := f.Stat()
	if err != nil || !os.SameFile(entry, info) {
		f.Close()
		return DeleteUnknown, err
	}
	match, err := digestMatches(ctx, f, info.Size(), i.Value)
	closeErr := f.Close()
	if err != nil {
		return DeleteTransient, err
	}
	if closeErr != nil {
		return DeleteTransient, closeErr
	}
	if !match {
		return DeleteShared, nil
	}
	last, err := parent.Lstat(name)
	if err != nil || !os.SameFile(info, last) || !info.ModTime().Equal(last.ModTime()) || info.Size() != last.Size() {
		return DeleteShared, err
	}
	if err := ctx.Err(); err != nil {
		return DeleteTransient, err
	}
	if err := parent.Remove(name); err != nil {
		return DeleteTransient, err
	}
	return DeleteRemoved, nil
}

func removeS3Intent(ctx context.Context, s *s3Storage, i MediaDeleteIntent) (MediaDeleteDecision, error) {
	method := http.MethodHead
	var generation url.Values
	if i.Kind == "s3-version" {
		generation = url.Values{"versionId": {i.Value}}
	} else {
		method = http.MethodGet
	}
	res, err := s.objectRequest(ctx, method, i.Key, nil, nil, nil, 0, "")
	if err != nil {
		return DeleteTransient, err
	}
	if res.StatusCode == http.StatusNotFound {
		res.Body.Close()
		if generation == nil {
			return DeleteAbsent, nil
		}
		// A delete marker can hide a still-present generation. Only absence of
		// the recorded version completes that intent without a DELETE.
		old, err := s.objectRequest(ctx, http.MethodHead, i.Key, generation, nil, nil, 0, "")
		if err != nil {
			return DeleteTransient, err
		}
		old.Body.Close()
		if old.StatusCode == http.StatusNotFound {
			return DeleteAbsent, nil
		}
		if old.StatusCode == 200 {
			return DeleteShared, nil
		}
		return DeleteTransient, errMediaStorage
	}
	if res.StatusCode != http.StatusOK {
		res.Body.Close()
		return DeleteTransient, errMediaStorage
	}
	etag := res.Header.Get("ETag")
	version := res.Header.Get("x-amz-version-id")
	if len(etag) < 2 || etag[0] != '"' || etag[len(etag)-1] != '"' {
		res.Body.Close()
		return DeleteUnknown, nil
	}
	if generation != nil && version != i.Value || generation == nil && version != "" && version != "null" {
		res.Body.Close()
		return DeleteShared, nil
	}
	if generation == nil {
		match, err := digestMatches(ctx, res.Body, res.ContentLength, i.Value)
		if err != nil {
			res.Body.Close()
			return DeleteTransient, err
		}
		if !match {
			res.Body.Close()
			return DeleteShared, nil
		}
	}
	res.Body.Close()
	res, err = s.objectRequest(ctx, http.MethodDelete, i.Key, generation, map[string]string{"if-match": etag}, nil, 0, "")
	if err != nil {
		return DeleteTransient, err
	}
	res.Body.Close()
	switch res.StatusCode {
	case http.StatusNoContent:
		if generation != nil && res.Header.Get("x-amz-version-id") != i.Value {
			return DeleteTransient, errMediaStorage
		}
		return DeleteRemoved, nil
	case http.StatusPreconditionFailed:
		return DeleteShared, nil
	default:
		// Includes 404 after DELETE: reconcile a fresh observation on retry.
		return DeleteTransient, errMediaStorage
	}
}
