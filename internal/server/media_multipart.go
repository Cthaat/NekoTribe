// 本文件负责解析媒体上传的 multipart/form-data 请求，并将上传文件流式暂存至请求隔离的临时目录。
// 上下游交互：由 media_upload.go 及其他上传接口调用，产出的 mediaMultipart 对象供内容检测、预览渲染和
// media_storage.go 原子硬链接/S3 上传复用；请求结束时须调用 Close 回收本请求生成的临时文件与目录。
// 关键不变量：全程基于 os.Root 隔离路径并拒绝符号链接，严格限制单文件大小、总文件大小、字段大小与分片数量。
package server

import (
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"os"
	"strings"
)

// 媒体上传表单解析的分类哨兵错误，供上层 HTTP 处理器映射为精确的 400 错误码与提示文案。
var errMediaMultipart = errors.New("invalid media upload")
var errMediaNoFile = errors.New("media upload missing file")
var errMediaAccessScope = errors.New("invalid media access scope")

// mediaMultipartLimits 定义单次 multipart 请求在字节体积与分片数量上的硬性上限。
type mediaMultipartLimits struct {
	fileBytes, totalBytes, fieldBytes int64
	fields, files                     int
}

// defaultMediaMultipartLimits 为标准媒体上传配额：单文件与总文件上限 500MiB，文本字段上限 20MiB，字段/文件各最多 1000 个。
var defaultMediaMultipartLimits = mediaMultipartLimits{fileBytes: 500 << 20, totalBytes: 500 << 20, fieldBytes: 20 << 20, fields: 1000, files: 1000}

// mediaTempFile 记录已落盘至请求隔离临时目录中的单个上传文件元数据。
type mediaTempFile struct {
	Name, MIME, path string
	Size             int64
}

// mediaMultipart 封装单次上传解析后的选中文件、表单元数据及分层 os.Root 句柄，负责全生命周期临时文件清理。
type mediaMultipart struct {
	Selected             mediaTempFile
	AltText, Description string
	AccessScope          string
	root, temp, request  *os.Root
	directory            string
	files                []string
	closed               bool
}

// Close removes only files created by this request and its own empty directory.
func (m *mediaMultipart) Close() error {
	if m.closed {
		return nil
	}
	m.closed = true
	var result error
	if m.request != nil {
		for _, name := range m.files {
			if err := m.request.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
				result = err
			}
		}
		if err := m.request.Close(); err != nil {
			result = err
		}
	}
	if m.temp != nil {
		if m.directory != "" {
			if err := m.temp.Remove(m.directory); err != nil && !errors.Is(err, os.ErrNotExist) {
				result = err
			}
		}
		if err := m.temp.Close(); err != nil {
			result = err
		}
	}
	if m.root != nil {
		if err := m.root.Close(); err != nil {
			result = err
		}
	}
	return result
}

// OpenSelected 从当前请求的隔离临时目录中打开被选中的上传文件，用于后续探测或发布读取。
func (m *mediaMultipart) OpenSelected() (*os.File, error) {
	if m.closed || m.request == nil || m.Selected.path == "" {
		return nil, errMediaMultipart
	}
	return m.request.Open(m.Selected.path)
}

// parseMediaMultipart 使用默认备用文件字段名 "media" 解析公开/混合媒体上传请求。
func parseMediaMultipart(r *http.Request, config LocalStorageConfig, limits mediaMultipartLimits) (_ *mediaMultipart, err error) {
	return parseMediaMultipartWithAlias(r, config, limits, "media")
}

// parseMediaMultipartWithAlias 允许调用方指定除 "file" 外的备用文件字段别名（如头像等特定接口）。
func parseMediaMultipartWithAlias(r *http.Request, config LocalStorageConfig, limits mediaMultipartLimits, alias string) (*mediaMultipart, error) {
	return parseMediaMultipartRequest(r, config, limits, alias, false)
}

// parseMediaMultipartRequest 流式解析 multipart/form-data 请求：创建受 os.Root 约束的请求级临时目录，
// 逐分片校验大小/数量限额并落盘，提取 alt_text/description/access_scope 元数据并按优先级选定目标文件。
func parseMediaMultipartRequest(r *http.Request, config LocalStorageConfig, limits mediaMultipartLimits, alias string, requirePrivate bool) (_ *mediaMultipart, err error) {
	contentType, params, e := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if e != nil || !strings.EqualFold(contentType, "multipart/form-data") || params["boundary"] == "" {
		return nil, errMediaMultipart
	}
	if limits.fileBytes <= 0 || limits.totalBytes <= 0 || limits.fieldBytes <= 0 || limits.fields <= 0 || limits.files <= 0 {
		return nil, errMediaMultipart
	}
	reader, e := r.MultipartReader()
	if e != nil {
		return nil, errMediaMultipart
	}
	rootPath := config.Root
	if rootPath == "" {
		rootPath = "./storage"
	}
	if e = os.MkdirAll(rootPath, 0700); e != nil {
		return nil, e
	}
	m := &mediaMultipart{}
	// 任意后续步骤返回错误时，自动清理本次已创建的临时文件与请求子目录。
	defer func() {
		if err != nil {
			if m.Close() != nil {
				log.Print("media upload temporary cleanup unavailable")
			}
		}
	}()
	// 逐层打开 root -> temp -> media-<uuid> 隔离目录，并在打开 temp 前通过 Lstat 拒绝符号链接。
	m.root, e = os.OpenRoot(rootPath)
	if e != nil {
		return nil, e
	}
	if e = m.root.Mkdir("temp", 0700); e != nil && !errors.Is(e, os.ErrExist) {
		return nil, e
	}
	info, e := m.root.Lstat("temp")
	if e != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errMediaStorage
	}
	m.temp, e = m.root.OpenRoot("temp")
	if e != nil {
		return nil, e
	}
	id, e := randomUUID()
	if e != nil {
		return nil, e
	}
	m.directory = "media-" + id
	if e = m.temp.Mkdir(m.directory, 0700); e != nil {
		m.directory = ""
		return nil, e
	}
	m.request, e = m.temp.OpenRoot(m.directory)
	if e != nil {
		return nil, e
	}
	var primary, alternate *mediaTempFile
	var fields, files int
	var totalFile, totalFields int64
	seen := map[string]bool{}
	for {
		part, e := reader.NextRawPart()
		if errors.Is(e, io.EOF) {
			break
		}
		if e != nil {
			return nil, errMediaMultipart
		}
		disposition, attrs, e := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
		if e != nil || !strings.EqualFold(disposition, "form-data") || attrs["name"] == "" {
			return nil, errMediaMultipart
		}
		field := attrs["name"]
		filename, isFile := attrs["filename"]
		if !isFile {
			// 处理普通文本表单字段：累计校验字段数与总字节配额，同名字段仅采纳首次出现的值。
			fields++
			if fields > limits.fields {
				return nil, errMediaMultipart
			}
			available := limits.fieldBytes - totalFields
			value, e := io.ReadAll(io.LimitReader(part, available+1))
			if e != nil || int64(len(value)) > available {
				return nil, errMediaMultipart
			}
			_ = part.Close()
			totalFields += int64(len(value))
			if !seen[field] {
				seen[field] = true
				if field == "alt_text" {
					m.AltText = string(value)
				}
				if field == "description" {
					m.Description = string(value)
				}
				if field == "access_scope" && alias == "media" {
					m.AccessScope = string(value)
				}
			}
			continue
		}
		// 处理文件分片：以 O_EXCL 独占创建服务端自命名临时文件，按单文件与总量剩余额度中较小者限流写入。
		files++
		if files > limits.files {
			return nil, errMediaMultipart
		}
		name := fmt.Sprintf("part-%d", files)
		file, e := m.request.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if e != nil {
			return nil, e
		}
		m.files = append(m.files, name)
		remaining := limits.totalBytes - totalFile
		if remaining > limits.fileBytes {
			remaining = limits.fileBytes
		}
		n, e := io.Copy(file, io.LimitReader(part, remaining+1))
		closeErr := file.Close()
		if closeErr != nil {
			return nil, errors.New("temporary media write failed")
		}
		// 客户端提前断开或触发 http.MaxBytesReader 上限归为请求无效（400），其余磁盘异常返回服务端错误（500）。
		var bodyLimit *http.MaxBytesError
		if errors.Is(e, io.ErrUnexpectedEOF) || errors.As(e, &bodyLimit) {
			return nil, errMediaMultipart
		}
		if e != nil || closeErr != nil {
			return nil, errors.New("temporary media write failed")
		}
		if n == 0 || n > remaining {
			return nil, errMediaMultipart
		}
		_ = part.Close()
		totalFile += n
		// 优先选择首个 "file" 字段，若缺失则回退至首个 alias 字段。
		item := &mediaTempFile{Name: filename, MIME: part.Header.Get("Content-Type"), path: name, Size: n}
		if field == "file" && primary == nil {
			primary = item
		}
		if field == alias && alternate == nil {
			alternate = item
		}
	}
	// 校验私密上传范围：显式传入 access_scope 或接口强制私密时，仅允许 chat/post（非强制私密时 public 归一为空串）。
	if alias == "media" && (requirePrivate || seen["access_scope"]) {
		switch m.AccessScope {
		case "public":
			if requirePrivate {
				return nil, errMediaAccessScope
			}
			m.AccessScope = ""
		case "chat", "post":
		default:
			return nil, errMediaAccessScope
		}
	}
	if primary != nil {
		m.Selected = *primary
	} else if alternate != nil {
		m.Selected = *alternate
	} else {
		return nil, errMediaNoFile
	}
	return m, nil
}
