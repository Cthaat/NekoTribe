// 本文件负责从部署托管的审核员名册文件安全加载当前有效的帖子修订历史审核员集合。
// 采用 fail-closed 策略：任何文件类型异常、超限、编码异常或越权账号均会导致整体回退为空权限集合。
package server

import (
	"io"
	"os"
	"strings"
	"unicode/utf8"
)

// Uses the same deployment-owned, atomically replaced roster as unread
// summaries. The startup platform accounts are only an authorization ceiling.
// currentPostRevisionReviewers 读取原子替换的审核员名册文件并与启动时权限上限 ceiling 校验子集关系；
// 若文件非普通文件、超过 64KB、含非法 UTF-8/NUL 字节或包含越权账号，一律返回空策略。
func currentPostRevisionReviewers(path string, ceiling moderationPolicy) moderationPolicy {
	if path == "" || len(ceiling.Accounts) == 0 {
		return moderationPolicy{}
	}
	// 打开前后各执行一次常规文件检查，避免目录、命名管道或设备文件导致阻塞或非预期读取。
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return moderationPolicy{}
	}
	f, err := os.Open(path)
	if err != nil {
		return moderationPolicy{}
	}
	defer f.Close()
	info, err = f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return moderationPolicy{}
	}
	const maxBytes = 1 << 16
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || len(data) > maxBytes || !utf8.Valid(data) || strings.IndexByte(string(data), 0) >= 0 {
		return moderationPolicy{}
	}
	live := conversationPolicy("", string(data))
	// 动态名册中的每个账号都必须处于启动授权上限之内，否则视为名册被污染并整体拒绝。
	for name := range live.Accounts {
		if !ceiling.Accounts[name] {
			return moderationPolicy{}
		}
	}
	return live
}
