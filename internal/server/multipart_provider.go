// 本文件实现 S3 分片上传的底层协议适配与 AWS SigV4 签名原语，包括分片切分计算、
// 规范查询串编码、预签名分片 PUT URL 签发、服务端签名请求封装、XML 响应解析以及分片初始化/中止调用。
// 上下游交互：供 multipart_init.go、multipart_objects.go、multipart_deleted.go、multipart_reconcile.go
// 及 multipart_stage_cleanup.go 统一调用，底层依赖 s3Storage 配置、s3Path/s3HMAC 及共享客户端 s3HTTP。
// 关键不变量：固定分片大小为 8 MiB；客户端预签名 URL 将精确 Content-Length 编入签名，防止上传超额或短缺分片。
package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

// partSize 为固定分片字节数（8 MiB）；配合 63 片上限覆盖 500 MB 最大媒体体积且满足 S3 最小 5 MiB 分片要求。
const partSize int64 = 8388608

// partBytes 计算指定总大小 size 下第 number 片（从 1 开始）应上传的精确字节数（尾片可能小于 partSize）。
func partBytes(size int64, number int) int64 { return min(partSize, size-int64(number-1)*partSize) }

// partCount 计算总大小 size 对应的向上取整分片总数。
func partCount(size int64) int               { return int((size + partSize - 1) / partSize) }

// canonicalQuery 按 AWS SigV4 规范对查询参数键值进行 URI 编码（含 '/' -> %2F）并按 (key, value) 字典序拼接。
func canonicalQuery(values url.Values) string {
	type field struct{ key, value string }
	var fields []field
	escape := func(s string) string { return strings.ReplaceAll(s3Path(s), "/", "%2F") }
	for k, vs := range values {
		for _, v := range vs {
			fields = append(fields, field{escape(k), escape(v)})
		}
	}
	sort.Slice(fields, func(i, j int) bool {
		if fields[i].key != fields[j].key {
			return fields[i].key < fields[j].key
		}
		return fields[i].value < fields[j].value
	})
	pairs := make([]string, len(fields))
	for i, f := range fields {
		pairs[i] = f.key + "=" + f.value
	}
	return strings.Join(pairs, "&")
}
// signCanonical 依据 AWS SigV4 规范推导当日区域签名密钥，对规范请求（canonical）计算并返回 credential scope 与十六进制签名。
func (s *s3Storage) signCanonical(stamp, canonical string) (string, string) {
	day := stamp[:8]
	scope := day + "/" + s.region + "/s3/aws4_request"
	signing := s3HMAC(s3HMAC(s3HMAC(s3HMAC([]byte("AWS4"+s.secretKey), day), s.region), "s3"), "aws4_request")
	digest := sha256.Sum256([]byte(canonical))
	return scope, hex.EncodeToString(s3HMAC(signing, "AWS4-HMAC-SHA256\n"+stamp+"\n"+scope+"\n"+hex.EncodeToString(digest[:])))
}

// objectURL 以 path-style 构造指向当前存储桶下指定对象键的 URL，并生成符合 SigV4 的编码路径 RawPath。
func (s *s3Storage) objectURL(key string) url.URL {
	u := s.endpoint
	u.Path = "/" + s.bucket + "/" + key
	u.RawPath = s3Path(u.Path)
	return u
}

// signedPart 为单个分片生成 AWS SigV4 预签名 PUT URL：
// 将 content-length 与 host 纳入 X-Amz-SignedHeaders 且固定负载哈希为 UNSIGNED-PAYLOAD，
// 强约束客户端对该分片必须上传恰好 length 字节；启用临时凭证时自动附加 X-Amz-Security-Token。
func (s *s3Storage) signedPart(key, upload string, part int, length int64, start time.Time, ttl int64) string {
	stamp := start.UTC().Format("20060102T150405Z")
	u := s.objectURL(key)
	q := url.Values{"partNumber": {strconv.Itoa(part)}, "uploadId": {upload},
		"X-Amz-Algorithm": {"AWS4-HMAC-SHA256"}, "X-Amz-Credential": {s.accessKey + "/" + stamp[:8] + "/" + s.region + "/s3/aws4_request"},
		"X-Amz-Date": {stamp}, "X-Amz-Expires": {strconv.FormatInt(ttl, 10)}, "X-Amz-SignedHeaders": {"content-length;host"}}
	if s.token != "" {
		q.Set("X-Amz-Security-Token", s.token)
	}
	canonical := canonicalQuery(q)
	headers := fmt.Sprintf("content-length:%d\nhost:%s\n", length, u.Host)
	_, sig := s.signCanonical(stamp, strings.Join([]string{"PUT", u.RawPath, canonical, headers, "content-length;host", "UNSIGNED-PAYLOAD"}, "\n"))
	u.RawQuery = canonical + "&X-Amz-Signature=" + sig
	return u.String()
}

// Server calls can address only keys derived from the authoritative session.
// objectRequest 构造并发送带 AWS SigV4 Authorization 头的服务端 S3 HTTP 请求：
// 空 digest 自动回填为空体 SHA-256，所有自定义 headers 均纳入签名头集合，并禁用压缩以确保 Content-Length 精确。
func (s *s3Storage) objectRequest(ctx context.Context, method, key string, q url.Values, headers map[string]string, body io.Reader, length int64, digest string) (*http.Response, error) {
	u := s.objectURL(key)
	u.RawQuery = canonicalQuery(q)
	req, e := http.NewRequestWithContext(ctx, method, u.String(), body)
	if e != nil {
		return nil, errMediaStorage
	}
	req.ContentLength = length
	stamp := time.Now().UTC().Format("20060102T150405Z")
	if digest == "" {
		d := sha256.Sum256(nil)
		digest = hex.EncodeToString(d[:])
	}
	signed := map[string]string{"host": u.Host, "x-amz-date": stamp, "x-amz-content-sha256": digest}
	if s.token != "" {
		signed["x-amz-security-token"] = s.token
	}
	for k, v := range headers {
		signed[k] = v
	}
	names := make([]string, 0, len(signed))
	for k := range signed {
		names = append(names, k)
	}
	sort.Strings(names)
	var lines strings.Builder
	for _, k := range names {
		lines.WriteString(k + ":" + signed[k] + "\n")
		// Go http.Request 会单独发送 Host 头，无需重复写入 Header map。
		if k != "host" {
			req.Header.Set(k, signed[k])
		}
	}
	list := strings.Join(names, ";")
	scope, sig := s.signCanonical(stamp, strings.Join([]string{method, u.RawPath, u.RawQuery, lines.String(), list, digest}, "\n"))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+s.accessKey+"/"+scope+",SignedHeaders="+list+",Signature="+sig)
	// 显式关闭透明 gzip 解压，保证下游看到的字节流与 Content-Length/SHA-256 严格一致。
	req.Header.Set("Accept-Encoding", "identity")
	res, e := s3HTTP.Do(req)
	if e != nil {
		return nil, errMediaStorage
	}
	return res, nil
}

// xmlResult 限时限量（<=1 MiB）读取并校验 S3 XML 响应体：
// 专门拦截 CompleteMultipartUpload 在 HTTP 200 下返回的分片不匹配 XML 错误并映射为 claimError(409)，
// 确认状态码为 200 且根元素名与 root 一致后再反序列化到 out。
func xmlResult(res *http.Response, root string, out any) error {
	defer res.Body.Close()
	data, e := io.ReadAll(io.LimitReader(res.Body, (1<<20)+1))
	if e != nil || len(data) > 1<<20 {
		return errMediaStorage
	}
	var tag struct {
		XMLName xml.Name
		Code    string
	}
	if xml.Unmarshal(data, &tag) != nil {
		return errMediaStorage
	}
	if root == "CompleteMultipartUploadResult" && tag.XMLName.Local == "Error" && (tag.Code == "InvalidPart" || tag.Code == "InvalidPartOrder" || tag.Code == "EntityTooSmall") {
		return claimError(409)
	}
	if res.StatusCode != 200 || tag.XMLName.Local != root || xml.Unmarshal(data, out) != nil {
		return errMediaStorage
	}
	return nil
}

// startUpload 调用 S3 CreateMultipartUpload（POST ?uploads=）创建远端分片上传会话，校验响应桶/键与 UploadId 长度后返回 provider UploadId。
func (s *s3Storage) startUpload(ctx context.Context, key string) (string, error) {
	res, e := s.objectRequest(ctx, "POST", key, url.Values{"uploads": {""}}, nil, nil, 0, "")
	if e != nil {
		return "", e
	}
	var out struct {
		UploadId string
		Key      string
		Bucket   string
	}
	if xmlResult(res, "InitiateMultipartUploadResult", &out) != nil || out.Key != key || out.Bucket != s.bucket || len(out.UploadId) == 0 || len(out.UploadId) > 2048 {
		return "", errMediaStorage
	}
	return out.UploadId, nil
}

// abortUpload 在独立 10 秒非取消上下文中尽力中止远端 S3 分片上传（用于初始化落库确认回滚后的清理）；
// 若因网络或存储异常未能收到 204/404，仅记日志并依赖存储桶生命周期策略异步清理。
func (s *s3Storage) abortUpload(ctx context.Context, key, id string) {
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	res, e := s.objectRequest(cleanup, "DELETE", key, url.Values{"uploadId": {id}}, nil, nil, 0, "")
	if e == nil {
		res.Body.Close()
		if res.StatusCode == 204 || res.StatusCode == 404 {
			return
		}
	}
	log.Print("multipart abort awaits storage lifecycle")
}

// bytesDigest 计算字节切片的小写十六进制 SHA-256 摘要，供 S3 签名与对象元数据校验使用。
func bytesDigest(b []byte) string { d := sha256.Sum256(b); return hex.EncodeToString(d[:]) }
