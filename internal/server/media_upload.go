// 本文件实现媒体上传 HTTP 端点处理逻辑（兼容公开媒体与私密媒体上传），
// 串联身份鉴权、multipart 流式暂存、内容魔数识别、图片/音视频元信息探测、对象存储发布、可选预览图生成与数据库原子落库。
// 关键不变量：数据库写入失败时，仅在事务明确未进入提交且回滚成功（result.CleanupSafe）的情况下清理已发布存储对象，避免误删。
package server

import (
	"context"
	"errors"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"log"
	"mime"
	"net/http"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	_ "golang.org/x/image/webp"
)

// mediaUploadStore 抽象媒体资产的数据库原子创建能力。
type mediaUploadStore interface {
	CreateMediaAtomic(context.Context, mediaUploadInput, StorageURLPolicy) (mediaUploadResult, error)
}

// privateMediaUploadSchemaChecker 抽象私密媒体上传前置 schema（access_scope 列）检查能力。
type privateMediaUploadSchemaChecker interface {
	CheckPrivateMediaUploadSchema(context.Context) error
}

// mediaUploadBodyTimeout 与 mediaUploadResponseGrace 为大文件上传放宽连接读写截止时间，避免 500MiB 上传或后处理超时断链。
const mediaUploadBodyTimeout = 15 * time.Minute
const mediaUploadResponseGrace = 6 * time.Minute

// uploadMedia 处理媒体上传请求；requirePrivate 为 true 时强制要求提供私密访问范围（chat 或 post）。
func uploadMedia(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, requirePrivate bool) {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	store, ok := repository.(mediaUploadStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	typ, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || !strings.EqualFold(typ, "multipart/form-data") {
		respond(w, 400, 40001, "请使用 multipart/form-data 上传媒体文件", nil)
		return
	}
	// 为当前长耗时上传连接单独放宽读/写 deadline，防止被全局短超时中间件中断。
	deadline := time.Now().Add(mediaUploadBodyTimeout)
	response := http.NewResponseController(w)
	_ = response.SetReadDeadline(deadline)
	_ = response.SetWriteDeadline(deadline.Add(mediaUploadResponseGrace))
	media, err := parseMediaMultipartRequest(r, config.LocalStorage, defaultMediaMultipartLimits, "media", requirePrivate)
	if err != nil {
		switch {
		case errors.Is(err, errMediaAccessScope):
			respond(w, 400, 40001, "媒体访问范围无效", nil)
		case errors.Is(err, errMediaNoFile):
			respond(w, 400, 40001, "上传文件为空", nil)
		case errors.Is(err, errMediaMultipart):
			respond(w, 400, 40001, "媒体上传失败", nil)
		default:
			respond(w, 500, 50001, "服务器内部错误", nil)
		}
		return
	}
	defer func() {
		if media.Close() != nil {
			log.Print("media upload temporary cleanup unavailable")
		}
	}()
	if len(media.AltText) > 500 || len(media.Description) > 1000 {
		respond(w, 400, 40001, "媒体替代文本或描述过长", nil)
		return
	}
	// 打开请求隔离暂存文件，校验为完整普通文件后执行魔数嗅探与图片/音视频元信息提取。
	file, err := media.OpenSelected()
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	info, statErr := file.Stat()
	var detected *mediaDetectedType
	if statErr == nil && info.Mode().IsRegular() && info.Size() == media.Selected.Size {
		detected, err = detectMediaFile(r.Context(), file, info.Size())
	} else {
		err = errMediaStorage
	}
	var width, height, duration *float64
	if err == nil {
		selected := selectMediaFileType(media.Selected.Name, media.Selected.MIME, detected)
		// 图片/GIF 仅读取前 4MiB 头部解析宽高；标准解码器不支持的 AVIF 回退至专用 ISOBMFF 解析器。
		if selected.Supported && (selected.MediaType == "image" || selected.MediaType == "gif") {
			if imageInfo, _, decodeErr := image.DecodeConfig(io.NewSectionReader(file, 0, min(info.Size(), int64(4<<20)))); decodeErr == nil {
				w, h := float64(imageInfo.Width), float64(imageInfo.Height)
				width, height = &w, &h
			} else if selected.MIMEType == "image/avif" {
				prefix, readErr := io.ReadAll(io.NewSectionReader(file, 0, min(info.Size(), int64(4<<20))))
				if readErr == nil {
					if iw, ih, ok := avifDimensions(prefix); ok {
						w, h := float64(iw), float64(ih)
						width, height = &w, &h
					}
				}
			}
		}
		// 音视频通过 ffprobe 探测分辨率与时长；若 WAV 未能从 ffprobe 获取时长，则回退至纯 Go RIFF 头部解析器。
		if selected.Supported && !config.LocalStorage.Unsupported && (selected.MediaType == "video" || selected.MediaType == "audio") {
			metadata := probeMedia(r.Context(), file, selected.MIMEType, probeOptions{})
			width, height, duration = metadata.Width, metadata.Height, metadata.Duration
			if duration == nil && selected.MIMEType == "audio/wav" {
				duration = pcmWAVDuration(file)
			}
		}
	}
	closeErr := file.Close()
	if err != nil || closeErr != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	name := media.Selected.Name
	if name == "" {
		name = media.Selected.path
	}
	selected := selectMediaFileType(name, media.Selected.MIME, detected)
	if !selected.Supported {
		respond(w, 400, 40001, "仅支持图片、视频、音频、文档、文本或压缩包文件", nil)
		return
	}
	// 发布存储对象前先校验存储可用性与私密/预览 schema 就绪状态，避免无意义的磁盘或对象存储写入。
	private := media.AccessScope != ""
	if private {
		checker, ok := repository.(privateMediaUploadSchemaChecker)
		if config.LocalStorage.Unsupported || !ok || checker.CheckPrivateMediaUploadSchema(r.Context()) != nil {
			respondPrivateMediaError(w, http.StatusServiceUnavailable)
			return
		}
	} else if config.LocalStorage.Unsupported {
		respond(w, http.StatusServiceUnavailable, 50301, "媒体存储暂不可用", nil)
		return
	}
	// 仅在启用 mediaDraft、非私密且数据库预览增量列已就绪时，为 JPEG/PNG 生成缩略图/中等图与 BlurHash。
	withPreview := false
	if config.LocalStorage.mediaDraft && !private && (selected.MIMEType == "image/jpeg" || selected.MIMEType == "image/png") {
		if checker, ok := repository.(previewReadiness); ok {
			withPreview = checker.previewColumnsReady(r.Context(), config.LocalStorage.mediaCatalog)
		}
	}
	// 生成服务端唯一对象键：私密媒体重写为 private/<scope>/...（其对外代理 URL 将在事务分配 media_id 后填入）。
	key, err := newMediaObjectKey(user, selected.MediaType, selected.Extension, config.clock())
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	var publicURL string
	if private {
		key = "private/" + media.AccessScope + "/" + strings.TrimPrefix(key, "posts/")
	} else {
		publicURL, err = normalizeAvatarURL(config.Storage, "/storage/"+key)
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
	}
	// 先发布主文件与可选预览对象，再进入数据库原子落库事务；仅当事务明确安全回滚（CleanupSafe）时才删除已发布对象。
	cleanup, release, err := publishRouteMedia(r.Context(), media, config.LocalStorage, key, selected.MIMEType)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	defer release()
	input := mediaUploadInput{UserID: user, Size: media.Selected.Size, Key: key, PublicURL: publicURL, AccessScope: media.AccessScope, FileName: name, MediaType: selected.MediaType, MIMEType: selected.MIMEType, AltText: media.AltText, Description: media.Description, Width: width, Height: height, Duration: duration}
	undoPreviews := func() {}
	if withPreview {
		undo, releasePreviews := publishPreviews(r.Context(), media, config.LocalStorage, &input)
		undoPreviews = undo
		defer releasePreviews()
	}
	result, err := store.CreateMediaAtomic(r.Context(), input, config.Storage)
	if err != nil {
		if result.CleanupSafe {
			undoPreviews()
			if cleanup() != nil {
				log.Print("media upload object cleanup unavailable")
			}
		}
		if errors.Is(err, errMediaSchema) {
			if private {
				respondPrivateMediaError(w, http.StatusServiceUnavailable)
			} else {
				respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
			}
		} else {
			respond(w, 500, 50001, "服务器内部错误", nil)
		}
		return
	}
	respond(w, 200, 200, "media uploaded", result.Media)
}
