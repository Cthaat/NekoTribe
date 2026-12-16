// media_content.go 负责基于前 4 KiB 有界前缀的二进制魔数嗅探，使媒体内容检测结果与 Nuxt 端 file-type 策略保持一致。
// 核心流程：读取最多 4096 字节前缀 -> 拒绝无法仅凭 4 KiB 确认的完整 ZIP 与长头部 PNG -> 通过 mimetype 库识别并按规则归一化 PE/ELF 与纯文本家族。
// 关键不变量：application/octet-stream 及除 RTF 外的 text/plain 派生类型均返回 (nil, nil) 表示无二进制魔数；缺失扩展名或容器被截断不确定时返回 errMediaStorage。
package server

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"strings"

	"github.com/gabriel-vasile/mimetype"
)

// This bounded detector is not yet wired into the upload route. Its output is
// compared against Nuxt's file-type library before the policy is accepted.
// detectMediaContent 从流的前 4096 字节嗅探媒体扩展名与规范 MIME；当需要完整容器扫描才能定性时显式返回错误。
func detectMediaContent(reader io.Reader) (*mediaDetectedType, error) {
	buffer := make([]byte, 4096)
	n, err := io.ReadFull(reader, buffer)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, errMediaStorage
	}
	prefix := buffer[:n]
	// A ZIP entry or APNG control chunk may lie beyond this bounded prefix.
	// Reject uncertain results until streaming container inspection is added.
	// 当读满整个 4 KiB 缓冲区时，ZIP 派生类型或 APNG 的 acTL 块可能位于 4 KiB 之后，此处拒绝猜测以防漏判（交由 detectMediaFile 处理）。
	if n == len(buffer) {
		if bytes.HasPrefix(prefix, []byte{'P', 'K', 3, 4}) {
			return nil, errMediaStorage
		}
		if bytes.HasPrefix(prefix, []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}) && !pngHasDecisiveChunk(prefix) {
			return nil, errMediaStorage
		}
	}
	detected := mimetype.Detect(prefix)
	if detected.Is("application/octet-stream") {
		return nil, nil
	}
	// 将常见可执行文件（PE/ELF 及其子类型）统一映射为稳定的扩展名和 MIME，便于上传白/黑名单精准拦截。
	if detected.Is("application/vnd.microsoft.portable-executable") {
		return &mediaDetectedType{Ext: "exe", MIME: "application/x-msdownload"}, nil
	}
	for parent := detected; parent != nil; parent = parent.Parent() {
		if parent.Is("application/x-elf") {
			return &mediaDetectedType{Ext: "elf", MIME: "application/x-elf"}, nil
		}
	}
	// Nuxt's binary detector does not infer ordinary text or its textual
	// subtypes; RTF is a binary-signature exception in its detector.
	// 与 Nuxt 二进制检测对齐：除具备显式二进制签名的 RTF 外，忽略所有继承自 text/plain 的纯文本嗅探结果。
	if !detected.Is("application/rtf") {
		for parent := detected; parent != nil; parent = parent.Parent() {
			if parent.Is("text/plain") {
				return nil, nil
			}
		}
	}
	ext := strings.TrimPrefix(detected.Extension(), ".")
	if ext == "" {
		return nil, errMediaStorage
	}
	return &mediaDetectedType{Ext: ext, MIME: mediaNormalizeMIME(detected.String())}, nil
}

// pngHasDecisiveChunk 检查已读入的 PNG 前缀字节内是否已出现可决定类型（PNG vs APNG）的 acTL 或 IDAT 块。
func pngHasDecisiveChunk(data []byte) bool {
	for position := 8; position+8 <= len(data); {
		length := uint64(binary.BigEndian.Uint32(data[position : position+4]))
		if length > 0x7fffffff {
			return false
		}
		kind := string(data[position+4 : position+8])
		if kind == "acTL" || kind == "IDAT" {
			return true
		}
		next := uint64(position) + 12 + length
		if next > uint64(len(data)) {
			return false
		}
		position = int(next)
	}
	return false
}
