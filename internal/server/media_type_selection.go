// 本文件负责媒体上传文件的类型判定与白名单校验：综合文件名扩展名、客户端声明 MIME 与服务端内容魔数探测结果，
// 确定最终落盘扩展名、规范化 MIME、业务媒体分类（image/gif/video/audio/file）以及是否允许上传。
// 上下游交互：被 media_upload.go 调用 selectMediaFileType，其输出直接控制后续元数据探测、预览生成和对象存储桶划分。
package server

import (
	"path/filepath"
	"strings"
)

// Detector output is supplied by a separate content inspection component.
// mediaDetectedType 表示内容魔数嗅探组件返回的真实扩展名（不含前导点）与 MIME 类型。
type mediaDetectedType struct {
	Ext  string `json:"ext"`
	MIME string `json:"mime"`
}

// mediaSelectedType 表示综合文件名、请求头与内容探测后敲定的媒体类型决策结果。
type mediaSelectedType struct {
	Extension string `json:"extension"`
	MIMEType  string `json:"mimeType"`
	MediaType string `json:"mediaType"`
	Supported bool   `json:"supported"`
}

// mediaFallbackMIME 为常见文档、文本与压缩包提供按扩展名推导的回退 MIME 映射，
// 用于弥补浏览器上传时缺少 Content-Type 或统一上报 application/octet-stream 的场景。
var mediaFallbackMIME = map[string]string{
	".7z": "application/x-7z-compressed", ".csv": "text/csv", ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".gz": "application/gzip", ".json": "application/json", ".md": "text/markdown", ".odp": "application/vnd.oasis.opendocument.presentation", ".ods": "application/vnd.oasis.opendocument.spreadsheet", ".odt": "application/vnd.oasis.opendocument.text", ".pdf": "application/pdf", ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation", ".rar": "application/vnd.rar", ".rtf": "application/rtf", ".tar": "application/x-tar", ".tsv": "text/tab-separated-values", ".txt": "text/plain", ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xml": "application/xml", ".zip": "application/zip",
}

// mediaSupportedMIME 定义平台允许上传的媒体 MIME 白名单（图片、音视频、办公文档、纯文本与压缩包）。
var mediaSupportedMIME = map[string]bool{
	"image/avif": true, "image/gif": true, "image/jpeg": true, "image/png": true, "image/webp": true,
	"audio/mpeg": true, "audio/ogg": true, "audio/wav": true, "video/mp4": true, "video/ogg": true, "video/webm": true,
	"application/json": true, "application/msword": true, "application/pdf": true, "application/rtf": true, "application/vnd.ms-excel": true, "application/vnd.ms-powerpoint": true,
	"application/vnd.oasis.opendocument.presentation": true, "application/vnd.oasis.opendocument.spreadsheet": true, "application/vnd.oasis.opendocument.text": true,
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": true, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": true, "application/vnd.openxmlformats-officedocument.wordprocessingml.document": true,
	"application/xml": true, "text/csv": true, "text/markdown": true, "text/plain": true, "text/tab-separated-values": true, "text/xml": true,
	"application/gzip": true, "application/vnd.rar": true, "application/x-7z-compressed": true, "application/x-rar-compressed": true, "application/x-tar": true, "application/zip": true,
}

// selectMediaFileType 按“魔数探测 > 客户端声明 > 扩展名回退”优先级敲定上传文件的最终扩展名、MIME 与业务媒体分类。
func selectMediaFileType(name, uploaded string, detected *mediaDetectedType) mediaSelectedType {
	// 从基础文件名提取小写扩展名，排除 "."、".." 及无主名的点文件（如 ".env"），缺省回退为 ".bin"。
	base := filepath.Base(name)
	extension := filepath.Ext(base)
	if base == "." || base == ".." || (extension == base && strings.HasPrefix(base, ".")) {
		extension = ""
	}
	extension = strings.ToLower(extension)
	if extension == "" {
		extension = ".bin"
	}
	// 内容魔数探测结果优先级最高，可修正伪造或缺失的文件扩展名与 MIME。
	detectedMIME := ""
	if detected != nil {
		if detected.Ext != "" {
			extension = "." + strings.ToLower(detected.Ext)
		}
		detectedMIME = mediaNormalizeMIME(detected.MIME)
	}
	uploaded = mediaNormalizeMIME(uploaded)
	fallback := mediaFallbackMIME[extension]
	mimeType := detectedMIME
	if mimeType == "" {
		// 未能通过内容魔数识别时，若客户端仅上报通用二进制流且扩展名命中白名单则采用回退 MIME。
		if uploaded == "application/octet-stream" && fallback != "" {
			mimeType = fallback
		} else if uploaded != "" {
			mimeType = uploaded
		} else {
			mimeType = fallback
		}
	}
	// 按最终 MIME 划分业务媒体大类，未命中图像/音视频的受支持类型统一归为通用文件 "file"。
	mediaType := "file"
	switch {
	case mimeType == "image/gif":
		mediaType = "gif"
	case mediaSupportedMIME[mimeType] && strings.HasPrefix(mimeType, "image/"):
		mediaType = "image"
	case strings.HasPrefix(mimeType, "video/"):
		mediaType = "video"
	case strings.HasPrefix(mimeType, "audio/"):
		mediaType = "audio"
	}
	return mediaSelectedType{Extension: extension, MIMEType: mimeType, MediaType: mediaType, Supported: mediaSupportedMIME[mimeType]}
}

// mediaNormalizeMIME 去除 MIME 头部参数部分（如 "; charset=utf-8"），裁剪空白并转为全小写。
func mediaNormalizeMIME(value string) string {
	return strings.ToLower(strings.TrimFunc(strings.SplitN(value, ";", 2)[0], jsTrimSpace))
}
