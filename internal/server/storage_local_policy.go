// storage_local_policy.go 定义存储路径键的安全规范化规则、私有目录判定及 HTTP 单区间 Range 解析。
// 供本地存储与 S3 存储共享，用于阻断目录穿越、非法控制字符及 Windows 保留设备名等跨平台风险。
package server

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// localByteRange 表示闭区间 [Start, End] 的合法字节读取范围（包含两端字节）。
type localByteRange struct {
	Start uint64 `json:"start"`
	End   uint64 `json:"end"`
}

// 路径与字节区间校验失败错误，以及 Windows 保留设备名与单区间 Range 正则。
var errLocalFileKey = errors.New("invalid storage path")
var errLocalRange = errors.New("invalid storage byte range")
var localDeviceName = regexp.MustCompile(`^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)$`)
var localRangePattern = regexp.MustCompile(`^bytes=([0-9]*)-([0-9]*)$`)

// isPrivateStorageKey 判断对象键是否归属仅鉴权后可读的私有附件前缀（聊天或帖子私有媒体）。
func isPrivateStorageKey(key string) bool {
	return strings.HasPrefix(key, "private/chat/") || strings.HasPrefix(key, "private/post/")
}

// normalizeLocalFileKey 将存储键统一为正斜杠分隔并执行严格的跨平台安全校验。
// 拒绝非法 UTF-8、空段、"."/".."、以点或空格结尾的分段、控制/保留符号及 Windows 设备保留字。
func normalizeLocalFileKey(key string) (string, error) {
	if !utf8.ValidString(key) {
		return "", errLocalFileKey
	}
	key = strings.ReplaceAll(key, `\`, "/")
	for _, part := range strings.Split(key, "/") {
		if part == "" || part == "." || part == ".." || strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") {
			return "", errLocalFileKey
		}
		for _, r := range part {
			if r < 32 || r == 127 || strings.ContainsRune(`<>:"|?*`, r) {
				return "", errLocalFileKey
			}
		}
		// 提取首个点号前的基名并去除尾部空格后转大写，拦截如 "con.txt"、"nul .png" 等 Windows 设备名绕过。
		base := []byte(strings.TrimRight(strings.SplitN(part, ".", 2)[0], " "))
		for i, b := range base {
			if b >= 'a' && b <= 'z' {
				base[i] = b - 'a' + 'A'
			}
		}
		if localDeviceName.Match(base) {
			return "", errLocalFileKey
		}
	}
	return key, nil
}

// parseLocalByteRange 解析单个 HTTP Range 请求头（支持 bytes=start-end、bytes=start- 与 bytes=-suffix）。
// 空请求头返回 (nil, nil) 表示整文件读取；多区间、空文件、倒挂或越界起始位置返回 errLocalRange。
func parseLocalByteRange(header string, size uint64) (*localByteRange, error) {
	header = strings.TrimFunc(header, jsTrimSpace)
	if header == "" {
		return nil, nil
	}
	parts := localRangePattern.FindStringSubmatch(strings.ToLower(header))
	if parts == nil || size == 0 {
		return nil, errLocalRange
	}
	start, end := uint64(0), size-1
	if parts[1] == "" {
		// 后缀范围（bytes=-N）：取文件末尾 N 字节；N 超过文件总长时截断为整文件。
		if parts[2] == "" {
			return nil, errLocalRange
		}
		suffix, err := strconv.ParseUint(parts[2], 10, 64)
		if err != nil || suffix > size {
			suffix = size
		}
		if suffix == 0 {
			return nil, errLocalRange
		}
		start = size - suffix
	} else {
		// 起始范围（bytes=start- 或 bytes=start-end）：超界的 end 钳制为 size-1。
		var err error
		start, err = strconv.ParseUint(parts[1], 10, 64)
		if err != nil || start >= size {
			return nil, errLocalRange
		}
		if parts[2] != "" {
			candidate, err := strconv.ParseUint(parts[2], 10, 64)
			if err == nil && candidate < size {
				end = candidate
			}
		}
	}
	if end < start {
		return nil, errLocalRange
	}
	return &localByteRange{Start: start, End: end}, nil
}
