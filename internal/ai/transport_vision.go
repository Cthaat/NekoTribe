// 本文件负责多模态推理请求中视觉图片（VisionImage）的格式/体积校验及协议编码。
// 仅接受已由服务端授权存储读取的 JPEG/PNG/WebP 原始字节，并通过魔数嗅探防止 MIME 声明伪造；
// 校验通过后按 Ollama 与 OpenAI-compatible 的不同载荷结构附加到最后一条 user 消息中。
package ai

import (
	"encoding/base64"
	"net/http"
)

// 多模态视觉输入的硬性配额上限：最多 4 张图、单图不超过 4 MiB、总计不超过 8 MiB。
const (
	MaxVisionImages     = 4
	MaxVisionImageBytes = 4 << 20
	MaxVisionTotalBytes = 8 << 20
)

// VisionImage 持有已从服务端授权存储读出的图片 MIME 类型与原始字节。
// VisionImage holds bytes already read from authorized server-side storage.
type VisionImage struct {
	MIMEType string
	Data     []byte
}

// IsVisionImageType 判断声明的 MIME 类型是否在允许的视觉图片白名单内（JPEG/PNG/WebP）。
func IsVisionImageType(mime string) bool {
	return mime == "image/jpeg" || mime == "image/png" || mime == "image/webp"
}

// Valid 校验图片非空、未超单图体积上限，且字节内容嗅探出的真实类型与声明 MIMEType 一致。
func (image VisionImage) Valid() bool {
	return len(image.Data) > 0 && len(image.Data) <= MaxVisionImageBytes && IsVisionImageType(image.MIMEType) && http.DetectContentType(image.Data) == image.MIMEType
}

// attachVisionImages 将视觉图片原地挂载到编码后消息列表的最后一条 user 消息上，
// 并返回 Base64 编码后需要额外放宽的请求体字节预算（含结构包装余量）。
func attachVisionImages(selection Selection, messages []any, images []VisionImage) (int, error) {
	if len(images) == 0 {
		return 0, nil
	}
	// 仅当选中模型明确声明支持 vision 能力时才允许附带图片。
	if !contains(selection.Capabilities, "vision") {
		return 0, ErrUnsupportedCapability
	}
	// 图片只能附加在对话末尾的 user 消息上，且数量不得超过 MaxVisionImages。
	last, ok := transportObject(messages[len(messages)-1])
	if !ok || last["role"] != "user" || len(images) > MaxVisionImages {
		return 0, ErrInvalidRequest
	}
	var total, encodedBytes int
	for _, image := range images {
		if !image.Valid() || total+len(image.Data) > MaxVisionTotalBytes {
			return 0, ErrInvalidRequest
		}
		total += len(image.Data)
		encodedBytes += base64.StdEncoding.EncodedLen(len(image.Data))
	}
	if selection.Adapter == "ollama" {
		// Ollama 协议将纯 Base64 字符串数组写入消息的 images 字段。
		encoded := make([]string, 0, len(images))
		for _, image := range images {
			encoded = append(encoded, base64.StdEncoding.EncodeToString(image.Data))
		}
		last["images"] = encoded
	} else {
		// OpenAI 兼容协议将 content 改写为由 text 段落和多个 data URI image_url 段落组成的多模态数组。
		parts := []map[string]any{{"type": "text", "text": last["content"]}}
		for _, image := range images {
			parts = append(parts, map[string]any{"type": "image_url", "image_url": map[string]string{
				"url": "data:" + image.MIMEType + ";base64," + base64.StdEncoding.EncodeToString(image.Data),
			}})
		}
		last["content"] = parts
	}
	return encodedBytes + 1024, nil
}
