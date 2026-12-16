// storage_local_http.go 实现 /storage/* 文件读取服务、旧版 /upload(s)/* 退役拦截及存储配置解析。
// 支持本地目录（防符号链接与路径穿越的 os.OpenRoot 隔离读取）、S3 透传、HTTP Range 分片以及默认头像内置兜底。
package server

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// LocalStorageConfig 封装本地文件系统与可选 S3 对象存储的运行参数、媒体契约开关及删除适配器。
type LocalStorageConfig struct {
	provider, storeID   string
	localStoreID        string
	DeleteAdapter       MediaDeleteAdapter
	credentialExpiry    time.Time
	credentialExpirySet bool
	mediaDraft          bool
	mediaCatalog        *schemaCatalog
	Root                string
	Unsupported         bool
	s3                  *s3Storage
}

// localStorageConfig 从环境变量加载存储配置；当 STORAGE_TYPE=s3 但缺少必要配置时标记 Unsupported。
func localStorageConfig(lookup func(string) (string, bool)) LocalStorageConfig {
	get := func(key string) string { v, _ := lookup(key); return strings.TrimSpace(v) }
	root := get("STORAGE_PATH")
	if root == "" {
		root = get("STORAGE_ROOT_DIR")
	}
	if root == "" {
		root = "./storage"
	}
	config := LocalStorageConfig{Root: root, mediaDraft: get("NEKOTRIBE_MEDIA_CONTRACT") != "0"}
	if config.mediaDraft {
		config.mediaCatalog = loadMediaCatalog(get("NEKOTRIBE_MEDIA_CATALOG"))
	}
	config.provider = get("STORAGE_TYPE")
	config.storeID, _ = lookup("STORAGE_S3_STORE_ID")
	config.localStoreID, _ = lookup("STORAGE_LOCAL_STORE_ID")
	expiry := get("STORAGE_S3_CREDENTIAL_EXPIRES_AT")
	config.credentialExpirySet = expiry != ""
	config.credentialExpiry, _ = time.Parse(time.RFC3339, expiry)
	if get("STORAGE_TYPE") == "s3" {
		config.s3 = configuredS3(get)
		config.Unsupported = config.s3 == nil
	}
	return config
}

// localMIME 定义公开静态文件常见扩展名对应的安全 Content-Type 映射，未知类型一律回退为二进制流。
var localMIME = map[string]string{
	".avif": "image/avif", ".webp": "image/webp",
	".oga": "audio/ogg", ".opus": "audio/ogg", ".spx": "audio/ogg",
	".ogm": "video/ogg", ".ogv": "video/ogg",
	".7z": "application/x-7z-compressed", ".csv": "text/csv", ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".gif": "image/gif", ".gz": "application/gzip", ".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".json": "application/json", ".md": "text/markdown",
	".mp3": "audio/mpeg", ".mp4": "video/mp4", ".odp": "application/vnd.oasis.opendocument.presentation", ".ods": "application/vnd.oasis.opendocument.spreadsheet", ".odt": "application/vnd.oasis.opendocument.text",
	".ogg": "audio/ogg", ".pdf": "application/pdf", ".png": "image/png", ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".rar": "application/vnd.rar", ".rtf": "application/rtf", ".tar": "application/x-tar", ".tsv": "text/tab-separated-values", ".txt": "text/plain", ".wav": "audio/wav", ".webm": "video/webm",
	".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xml": "application/xml", ".zip": "application/zip",
}

// defaultAvatar 为内置 64x64 默认头像 PNG 的 Base64 编码，当存储中不存在 default-avatar.png 时用于兜底返回。
const defaultAvatar = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAA/UlEQVR42u2YOw4CMQxENyOuyg2oKai5AbejouQI9FCQOJOf8lyuVva8OJE/6fl6HyubjsUNAAAAAAAAAJa2UyO/t/vj68v1cm4RKNl7oV/pTTHUU33ODyMBMsV5GdRZvZ1B/dV7GagDFWdpSQIZAAAAAMLtjaUvIgPRs3S1pbYMFAkyNtXOK5QpyzsSmN/AX3H2gSY12k4vPFJSyAA49tkLucbCmvcdfMT27UgYQ5OoD7vVJOrDzjWP+lgITaU+EGibOtDt+EvDUYkBAGATgEbzVH24na5QtyQUBdKQbZQxhEZt1FzONWop63JbtVZZeKSkkAEAAAAAADCHfQBIWmGUrvIeKwAAAABJRU5ErkJggg=="

// retiredStorageRoute 拦截已退役的旧版 /upload/* 与 /uploads/* 路径并返回 410 Gone 迁移提示。
func retiredStorageRoute(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	requested := r.URL.EscapedPath()
	prefix, suffix, found := strings.Cut(strings.TrimPrefix(requested, "/"), "/")
	if !found || suffix == "" || (prefix != "upload" && prefix != "uploads") {
		return false
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusGone)
		return true
	}
	respond(w, http.StatusGone, http.StatusGone,
		"Legacy /"+prefix+" path removed. Public files are served from /storage.",
		map[string]string{"requested_path": requested, "storage_base": "/storage"})
	return true
}

// serveLocalStorage 提供不带数据库仓储的公开存储读取入口（主要用于测试或非受管文件）。
func serveLocalStorage(w http.ResponseWriter, r *http.Request, config LocalStorageConfig) {
	serveLocalStorageWithRepo(w, r, config, nil)
}

// serveLocalStorageWithRepo 处理 /storage/* 公开资源读取：校验路径键、阻断 temp/private 目录直访、
// 处理配置缺失降级，并将受管媒体键路由到数据库元数据核验流程。
func serveLocalStorageWithRepo(w http.ResponseWriter, r *http.Request, config LocalStorageConfig, repo SessionRepository) {
	key, err := normalizeLocalFileKey(strings.TrimPrefix(r.URL.Path, "/storage/"))
	if err != nil {
		http.Error(w, "Invalid storage path", http.StatusBadRequest)
		return
	}
	// 严禁通过公开 /storage/ 入口直接访问临时区或私有目录对象。
	prefix, _, _ := strings.Cut(key, "/")
	if strings.EqualFold(prefix, "temp") || strings.EqualFold(prefix, "private") {
		http.NotFound(w, r)
		return
	}
	// 若后端被配置为不可用（如 S3 参数不完整），仅对受管前缀报 503，其余走常规不存在/默认头像兜底。
	if config.Unsupported {
		if _, managed := s3ManagedKey(key); !managed {
			storageReadError(w, r, key, os.ErrNotExist, false)
			return
		}
		storageHTTPError(w, false, http.StatusServiceUnavailable, "Storage unavailable")
		return
	}
	// 保留媒体目录（如媒体上传资产）需先核验数据库记录合法性再输出文件内容。
	if reservedMediaKey(key) {
		serveVerifiedMedia(w, r, repo, config, key, false)
		return
	}
	serveStorageObject(w, r, config, key, false)
}

// serveStorageObject 执行实际的对象内容读取与传输（S3 模式直接代理，本地模式使用 os.OpenRoot 隔离读取）。
// 支持逐段拒绝符号链接、Range 单区间断点续传（206/416）、Last-Modified/ETag 生成及 HEAD 响应。
func serveStorageObject(w http.ResponseWriter, r *http.Request, config LocalStorageConfig, key string, private bool) {
	if config.s3 != nil {
		config.s3.serve(w, r, key, private)
		return
	}
	rootPath := config.Root
	if rootPath == "" {
		rootPath = "./storage"
	}
	// 使用 os.OpenRoot 将文件访问严格限制在存储根目录内，防止符号链接逃逸与目录穿越。
	root, err := os.OpenRoot(rootPath)
	if err != nil {
		storageReadError(w, r, key, err, private)
		return
	}
	defer root.Close()
	// 逐级检查路径组件，确保中间段均为真实目录、末段为普通文件且全程无符号链接。
	parts := strings.Split(key, "/")
	for i := range parts {
		info, err := root.Lstat(filepath.Join(parts[:i+1]...))
		if err != nil {
			storageReadError(w, r, key, err, private)
			return
		}
		if info.Mode()&os.ModeSymlink != 0 || (i < len(parts)-1 && !info.IsDir()) {
			storageHTTPError(w, private, http.StatusNotFound, "404 page not found")
			return
		}
		if i == len(parts)-1 && !info.Mode().IsRegular() {
			storageHTTPError(w, private, http.StatusNotFound, "404 page not found")
			return
		}
	}
	file, err := root.Open(filepath.FromSlash(key))
	if err != nil {
		storageReadError(w, r, key, err, private)
		return
	}
	defer file.Close()
	// 打开后再次 Stat 确认文件句柄指向普通文件，缩小 Lstat 与 Open 之间的 TOCTOU 窗口。
	info, err := file.Stat()
	if err != nil {
		storageHTTPError(w, private, http.StatusInternalServerError, "Internal Server Error")
		return
	}
	if !info.Mode().IsRegular() {
		storageHTTPError(w, private, http.StatusNotFound, "404 page not found")
		return
	}
	size := uint64(info.Size())
	rangeHeader := ""
	if r.Method != http.MethodHead {
		rangeHeader = r.Header.Get("Range")
	}
	byteRange, err := parseLocalByteRange(rangeHeader, size)
	if err != nil {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", size))
		storageHTTPError(w, private, http.StatusRequestedRangeNotSatisfiable, "Invalid range header")
		return
	}
	h := w.Header()
	setStorageReadHeaders(h, key, private)
	h.Set("Last-Modified", info.ModTime().UTC().Format(http.TimeFormat))
	// 按文件大小与毫秒修改时间构造与 Nuxt 端一致的 ETag。
	millis := float64(info.ModTime().UnixNano()) / float64(time.Millisecond)
	h.Set("ETag", fmt.Sprintf("\"%d-%s\"", size, strconv.FormatFloat(millis, 'f', -1, 64)))
	length := size
	if byteRange != nil {
		length = byteRange.End - byteRange.Start + 1
		h.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", byteRange.Start, byteRange.End, size))
	}
	h.Set("Content-Length", strconv.FormatUint(length, 10))
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	if byteRange != nil {
		w.WriteHeader(http.StatusPartialContent)
		_, _ = io.CopyN(w, io.NewSectionReader(file, int64(byteRange.Start), int64(length)), int64(length))
		return
	}
	_, _ = io.CopyN(w, file, int64(length))
}

// setStorageReadHeaders 写入防嗅探、Range 能力、Content-Type 与缓存响应头。
// 私有媒体强制以二进制附件下载且禁止缓存，公开资源按后缀推断 MIME 并开启长期不可变缓存。
func setStorageReadHeaders(h http.Header, key string, private bool) {
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Accept-Ranges", "bytes")
	if private {
		h.Set("Content-Type", "application/octet-stream")
		h.Set("Content-Disposition", "attachment")
		h.Set("Cache-Control", "private, no-store")
		return
	}
	base := path.Base(key)
	extension := path.Ext(base)
	// 类似 ".env" 的隐藏文件不将整段文件名视为扩展名。
	if extension == base {
		extension = ""
	}
	mimeType := localMIME[strings.ToLower(extension)]
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	h.Set("Content-Type", mimeType)
	h.Set("Cache-Control", "public, max-age=31536000, immutable")
}

// storageHTTPError 根据资源公开/私有属性选用标准 JSON 私有错误或纯文本 HTTP 错误响应。
func storageHTTPError(w http.ResponseWriter, private bool, status int, publicMessage string) {
	if private {
		respondPrivateMediaError(w, status)
		return
	}
	http.Error(w, publicMessage, status)
}

// storageReadError 统一映射文件读取错误：对缺失的公开 default-avatar.png 返回内置 PNG 兜底，其余返回 404/500。
func storageReadError(w http.ResponseWriter, r *http.Request, key string, err error, private bool) {
	if errors.Is(err, os.ErrNotExist) {
		if !private && key == "default-avatar.png" {
			data, _ := base64.StdEncoding.DecodeString(defaultAvatar)
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusOK)
			} else {
				_, _ = w.Write(data)
			}
			return
		}
		storageHTTPError(w, private, http.StatusNotFound, "404 page not found")
		return
	}
	storageHTTPError(w, private, http.StatusInternalServerError, "Internal Server Error")
}
