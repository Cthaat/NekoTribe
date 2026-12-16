// storage_s3.go 实现零外部依赖的 S3 兼容对象存储客户端与 AWS SigV4 签名器。
// 负责受管媒体对象的防覆盖上传（If-None-Match: *）、幂等删除以及带严格 Range 校验的流式读取代理。
package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// s3Storage 封装经配置校验后的 S3 Path-Style 端点、存储桶及访问凭据。
type s3Storage struct {
	endpoint                                    url.URL
	bucket, region, accessKey, secretKey, token string
}

// s3HTTP 禁用 HTTP 重定向以防止 SSRF 跳转及 SigV4 签名头外泄到非预期主机。
var s3HTTP = &http.Client{Timeout: 5 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

// S3 配置参数与 HTTP Range/Content-Range 响应格式校验正则。
var (
	s3Bucket      = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)
	s3Region      = regexp.MustCompile(`^[a-z0-9-]{1,63}$`)
	s3Access      = regexp.MustCompile(`^[A-Za-z0-9_+=.@-]{1,128}$`)
	s3Range       = regexp.MustCompile(`(?i)^bytes=([0-9]{0,16})-([0-9]{0,16})$`)
	s3Partial     = regexp.MustCompile(`^bytes [0-9]+-[0-9]+/[0-9]+$`)
	s3Unsatisfied = regexp.MustCompile(`^bytes \*/[0-9]+$`)
)

// configuredS3 解析并严格验证 S3 环境变量配置（端点不含路径/参数/凭据，桶名/区域/密钥符合字符约束）。
// 任意必填配置缺失或格式非法时返回 nil，由调用方降级为不可用状态。
func configuredS3(get func(string) string) *s3Storage {
	address := get("STORAGE_S3_ENDPOINT")
	endpoint, err := url.Parse(address)
	storage := &s3Storage{bucket: get("STORAGE_S3_BUCKET"), region: get("STORAGE_S3_REGION"), accessKey: get("STORAGE_S3_ACCESS_KEY"), secretKey: get("STORAGE_S3_SECRET_KEY"), token: get("STORAGE_S3_SESSION_TOKEN")}
	if err != nil || (endpoint.Scheme != "http" && endpoint.Scheme != "https") || endpoint.Hostname() == "" ||
		endpoint.User != nil || (endpoint.EscapedPath() != "" && endpoint.EscapedPath() != "/") ||
		endpoint.RawQuery != "" || endpoint.ForceQuery || strings.Contains(address, "#") ||
		!s3Bucket.MatchString(storage.bucket) || !s3Region.MatchString(storage.region) || !s3Access.MatchString(storage.accessKey) ||
		!s3Printable(storage.secretKey, 1, 512) || !s3Printable(storage.token, 0, 8192) {
		return nil
	}
	storage.endpoint = *endpoint
	return storage
}

// s3Printable 检查密钥/临时令牌长度区间并限定仅包含无空白的可打印 ASCII 字符（'!'..'~'）。
func s3Printable(value string, minimum, maximum int) bool {
	return len(value) >= minimum && len(value) <= maximum && strings.IndexFunc(value, func(r rune) bool { return r < '!' || r > '~' }) == -1
}

// s3ManagedKey 校验并判定对象键是否属于公开受管前缀（posts/ 或 avatars/）。
func s3ManagedKey(raw string) (string, bool) {
	key, err := normalizeLocalFileKey(raw)
	return key, err == nil && (strings.HasPrefix(key, "posts/") || strings.HasPrefix(key, "avatars/"))
}

// s3Path 按 AWS SigV4 规范对规范 URI 路径执行百分号编码，保留未保留字符与斜杠分隔符。
func s3Path(value string) string {
	const digits = "0123456789ABCDEF"
	var output strings.Builder
	for i := 0; i < len(value); i++ {
		b := value[i]
		if (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || strings.ContainsRune("-._~/", rune(b)) {
			output.WriteByte(b)
		} else {
			output.WriteByte('%')
			output.WriteByte(digits[b>>4])
			output.WriteByte(digits[b&15])
		}
	}
	return output.String()
}

// s3HMAC 计算单步 HMAC-SHA256，用于 SigV4 多级派生签名密钥与最终请求签名。
func s3HMAC(key []byte, data string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = io.WriteString(mac, data)
	return mac.Sum(nil)
}

// request 校验对象键读写权限边界，组装 Path-Style 请求并附加 AWS4-HMAC-SHA256 签名后发往 S3。
// 私有键仅允许 PUT/DELETE，或在显式声明 privateRead=true 时执行 GET/HEAD。
func (storage *s3Storage) request(ctx context.Context, method, raw, mediaType, byteRange, digest string, body io.Reader, size int64, privateRead bool) (*http.Response, error) {
	key, err := normalizeLocalFileKey(raw)
	_, public := s3ManagedKey(key)
	private := isPrivateStorageKey(key)
	// 严格隔离公开与私有对象操作权限，避免未授权路径意外读出私有键。
	privateAllowed := private && (method == http.MethodPut || method == http.MethodDelete ||
		(privateRead && (method == http.MethodGet || method == http.MethodHead)))
	if err != nil || (!public && !privateAllowed) {
		return nil, errMediaStorage
	}
	endpoint := storage.endpoint
	endpoint.Path = "/" + storage.bucket + "/" + key
	endpoint.RawPath = s3Path(endpoint.Path)
	request, err := http.NewRequestWithContext(ctx, method, endpoint.String(), body)
	if err != nil {
		return nil, errMediaStorage
	}
	date := time.Now().UTC().Format("20060102T150405Z")
	if digest == "" {
		empty := sha256.Sum256(nil)
		digest = hex.EncodeToString(empty[:])
	}
	headers := map[string]string{"host": endpoint.Host, "x-amz-date": date, "x-amz-content-sha256": digest}
	if storage.token != "" {
		headers["x-amz-security-token"] = storage.token
	}
	if method == http.MethodPut {
		request.ContentLength = size
		headers["content-length"] = strconv.FormatInt(size, 10)
		headers["content-type"] = mediaType
		// 通过 If-None-Match: * 防止并发上传或键碰撞覆盖已有媒体对象。
		headers["if-none-match"] = "*"
		if private {
			headers["cache-control"] = "private, no-store"
		}
	}
	if byteRange != "" {
		headers["range"] = byteRange
	}
	// 按字典序排序参与签名的请求头，生成 CanonicalHeaders 与 SignedHeaders。
	keys := make([]string, 0, len(headers))
	for name := range headers {
		keys = append(keys, name)
	}
	sort.Strings(keys)
	var canonical strings.Builder
	for _, name := range keys {
		value := headers[name]
		if name != "host" && name != "content-length" {
			request.Header.Set(name, value)
		}
		canonical.WriteString(name + ":" + strings.Join(strings.Fields(value), " ") + "\n")
	}
	// 强制禁用透明压缩，保证上游 Content-Length 与字节 Range 语义完全一致。
	request.Header.Set("Accept-Encoding", "identity")
	signed := strings.Join(keys, ";")
	canonicalHash := sha256.Sum256([]byte(strings.Join([]string{method, endpoint.RawPath, "", canonical.String(), signed, digest}, "\n")))
	scope := date[:8] + "/" + storage.region + "/s3/aws4_request"
	signingKey := s3HMAC(s3HMAC(s3HMAC(s3HMAC([]byte("AWS4"+storage.secretKey), date[:8]), storage.region), "s3"), "aws4_request")
	signature := s3HMAC(signingKey, "AWS4-HMAC-SHA256\n"+date+"\n"+scope+"\n"+hex.EncodeToString(canonicalHash[:]))
	request.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+storage.accessKey+"/"+scope+",SignedHeaders="+signed+",Signature="+hex.EncodeToString(signature))
	response, err := s3HTTP.Do(request)
	if err != nil {
		return nil, errMediaStorage
	}
	return response, nil
}

// put 将校验后的临时上传文件计算 SHA-256 载荷摘要并回绕至文件头，再以 PUT 上传至目标 S3 键。
func (storage *s3Storage) put(ctx context.Context, media *mediaMultipart, key, mime string) error {
	file, err := media.OpenSelected()
	if err != nil {
		return errMediaStorage
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() < 1 || info.Size() != media.Selected.Size {
		return errMediaStorage
	}
	// 先扫描文件计算 x-amz-content-sha256（支持 ctx 取消），再 Seek 回起点供 HTTP 请求体读取。
	hash := sha256.New()
	if _, err := io.CopyN(hash, mediaContextReader{ctx: ctx, source: file}, info.Size()); err != nil {
		return errMediaStorage
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return errMediaStorage
	}
	response, err := storage.request(ctx, http.MethodPut, key, mime, "", hex.EncodeToString(hash.Sum(nil)), io.LimitReader(file, info.Size()), info.Size(), false)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return errMediaStorage
	}
	return nil
}

// delete 幂等删除指定 S3 对象，将 204 No Content 与 404 Not Found 均视为成功。
func (storage *s3Storage) delete(ctx context.Context, key string) error {
	response, err := storage.request(ctx, http.MethodDelete, key, "", "", "", nil, 0, false)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusNoContent && response.StatusCode != http.StatusNotFound {
		return errMediaStorage
	}
	return nil
}

// unsatisfiedRange 处理 416 Range 不可满足响应：若上游未给出合法 bytes */total，则补发 HEAD 查询对象总长。
func (storage *s3Storage) unsatisfiedRange(w http.ResponseWriter, r *http.Request, key, contentRange string, private bool) {
	if !s3Unsatisfied.MatchString(contentRange) {
		metadata, err := storage.request(r.Context(), http.MethodHead, key, "", "", "", nil, 0, private)
		if err != nil {
			storageHTTPError(w, private, http.StatusServiceUnavailable, "Storage unavailable")
			return
		}
		metadata.Body.Close()
		if metadata.StatusCode == http.StatusNotFound {
			storageReadError(w, r, key, os.ErrNotExist, private)
			return
		}
		contentRange = "bytes */" + metadata.Header.Get("Content-Length")
		if metadata.StatusCode != http.StatusOK || !s3Unsatisfied.MatchString(contentRange) {
			storageHTTPError(w, private, http.StatusServiceUnavailable, "Storage unavailable")
			return
		}
	}
	w.Header().Set("Content-Range", contentRange)
	storageHTTPError(w, private, http.StatusRequestedRangeNotSatisfiable, "Requested range not satisfiable")
}

// serve 以默认扩展名推断 MIME 代理读取 S3 对象。
func (storage *s3Storage) serve(w http.ResponseWriter, r *http.Request, key string, private bool) {
	storage.serveWithType(w, r, key, private, "")
}

// serveWithType 代理读取 S3 对象并透传元数据与字节流；若提供 verifiedMIME 则覆盖响应 Content-Type。
// 严格核对请求与上游响应的 Range/状态码一致性（如带 Range 请求收到 200 视为上游异常返回 503）。
func (storage *s3Storage) serveWithType(w http.ResponseWriter, r *http.Request, key string, private bool, verifiedMIME string) {
	// 确认对象键与当前公开/私有访问模式匹配，不匹配按不存在处理（支持公开默认头像兜底）。
	_, public := s3ManagedKey(key)
	if (private && !isPrivateStorageKey(key)) || (!private && !public) {
		storageReadError(w, r, key, os.ErrNotExist, private)
		return
	}
	// 非 HEAD 请求若携带 Range 头，则先验证为合法单区间再转发至 S3。
	var byteRange string
	if value := strings.TrimSpace(r.Header.Get("Range")); r.Method != http.MethodHead && value != "" {
		parts := s3Range.FindStringSubmatch(value)
		if len(parts) == 0 || (parts[1] == "" && parts[2] == "") {
			storage.unsatisfiedRange(w, r, key, "", private)
			return
		}
		byteRange = "bytes=" + parts[1] + "-" + parts[2]
	}
	response, err := storage.request(r.Context(), r.Method, key, "", byteRange, "", nil, 0, private)
	if err != nil {
		storageHTTPError(w, private, http.StatusServiceUnavailable, "Storage unavailable")
		return
	}
	contentRange := response.Header.Get("Content-Range")
	if response.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		response.Body.Close()
		if byteRange == "" {
			storageHTTPError(w, private, http.StatusServiceUnavailable, "Storage unavailable")
			return
		}
		storage.unsatisfiedRange(w, r, key, contentRange, private)
		return
	}
	defer response.Body.Close()
	// 校验 S3 返回的状态码与 Range 意图匹配，防止错误响应破坏断点续传客户端。
	switch response.StatusCode {
	case 404:
		storageHTTPError(w, private, http.StatusNotFound, "404 page not found")
		return
	case 200:
		if byteRange != "" {
			storageHTTPError(w, private, http.StatusServiceUnavailable, "Storage unavailable")
			return
		}
	case 206:
		if byteRange == "" || !s3Partial.MatchString(contentRange) {
			storageHTTPError(w, private, http.StatusServiceUnavailable, "Storage unavailable")
			return
		}
		w.Header().Set("Content-Range", contentRange)
	default:
		storageHTTPError(w, private, http.StatusServiceUnavailable, "Storage unavailable")
		return
	}
	setStorageReadHeaders(w.Header(), key, private)
	if verifiedMIME != "" {
		w.Header().Set("Content-Type", verifiedMIME)
	}
	for _, name := range []string{"Content-Length", "ETag", "Last-Modified"} {
		if value := response.Header.Get(name); value != "" {
			w.Header().Set(name, value)
		}
	}
	w.WriteHeader(response.StatusCode)
	if r.Method != http.MethodHead {
		_, _ = io.Copy(w, response.Body)
	}
}
