// 本文件负责媒体删除出站队列回放阶段的底层对象物理删除，覆盖本地存储（os.Root 隔离目录）与 S3 兼容存储。
// 核心流程：由 media_delete_replay.go 在 MediaDeleteAdapter.WithClaim 租约互斥保护内调用 removeIntentObject，
// 根据预留阶段记录的身份证明（fenced-sha256 或 s3-version）核验当前对象内容或版本，防止误删被覆盖或复用的文件。
// 关键不变量：本地删除须逐级拒绝符号链接并验证 inode、大小、修改时间及 SHA-256 一致；S3 删除须携带 If-Match ETag 条件执行。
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
// removeIntentObject 根据删除意图的存储类型分发至本地或 S3 物理删除实现；
// 本地存储强制要求提供已固定的根目录句柄且证明类型为 fenced-sha256，不满足条件时返回 DeleteUnknown 以保守挂起。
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

// digestMatches 在支持上下文取消的前提下流式校验输入流的字节长度与 SHA-256 摘要，
// 通过读取最多 size+1 字节确保实际内容严格等于预期 size 且未超过单文件上传上限。
func digestMatches(ctx context.Context, r io.Reader, size int64, want string) (bool, error) {
	if size < 0 || size > defaultMediaMultipartLimits.fileBytes {
		return false, nil
	}
	h := sha256.New()
	n, err := io.Copy(h, mediaContextReader{ctx: ctx, source: io.LimitReader(r, size+1)})
	return err == nil && n == size && hex.EncodeToString(h.Sum(nil)) == want, err
}

// removeLocalIntent 在固定本地存储卷 volume 内安全删除目标文件，全程防范路径穿越、符号链接替换与并发覆写。
func removeLocalIntent(ctx context.Context, volume *os.Root, i MediaDeleteIntent) (MediaDeleteDecision, error) {
	parts := strings.Split(i.Key, "/")
	parent, err := volume.OpenRoot(".")
	if err != nil {
		return DeleteTransient, err
	}
	defer func() { parent.Close() }()
	// 逐级进入父目录：先 Lstat 拒绝符号链接与非目录，再 OpenRoot 并通过 os.SameFile 校验未发生 TOCTOU 目录替换。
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
	// 校验末级普通文件并打开句柄，通过 os.SameFile 确认打开的正是刚 Lstat 检查的 inode，随后核验全量 SHA-256。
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
	// 删除前再次 Lstat 复核 inode、修改时间与大小，确认校验之后文件未被替换或修改；否则判定为已共享/变更。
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

// removeS3Intent 对 S3 对象执行“先观测核验、再条件删除”的两阶段清理：
// s3-version 模式使用 HEAD 校验当前版本号，fenced-sha256 模式使用 GET 校验对象体摘要，最后携带 If-Match ETag 发起 DELETE。
func removeS3Intent(ctx context.Context, s *s3Storage, i MediaDeleteIntent) (MediaDeleteDecision, error) {
	method := http.MethodHead
	var generation url.Values
	if i.Kind == "s3-version" {
		generation = url.Values{"versionId": {i.Value}}
	} else {
		method = http.MethodGet
	}
	// 先探测对象当前最新状态，确认记录版本仍处于当前活动视图中且未被新上传覆盖。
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
	// 校验 ETag 必须为标准带引号格式，同时确认对象版本与意图匹配（无版本模式禁止匹配到非空/非 null 版本）。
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
	// 非版本化 S3 场景下，通过流式核验响应体 SHA-256 确认待删对象与预留时内容完全一致。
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
	// 携带 If-Match: ETag 发起条件删除，若并发写导致 ETag 变化将返回 412 并映射为 DeleteShared。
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
