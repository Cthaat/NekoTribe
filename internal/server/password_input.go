// 本文件实现与前端 Nuxt / Zod v3 规则保持一致的认证输入校验函数，
// 包括新邮箱格式校验、注册用户名长度校验以及新密码长度校验（按 JS UTF-16 码元计数）。
package server

import (
	"regexp"
	"strings"
)

// newEmailPattern 对齐 Zod v3 邮箱正则；因 Go RE2 引擎不支持前瞻断言，首尾点号与连续点号在 validNewEmail 中单独拦截。
// Zod/v3 email's ASCII pattern; RE2 has no lookahead, so guard dots separately.
var newEmailPattern = regexp.MustCompile(`^[A-Za-z0-9_'+\-.]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$`)

// validNewEmail 校验新注册或换绑邮箱格式，禁止前导点号与连续双点号。
func validNewEmail(value string) bool {
	return !strings.HasPrefix(value, ".") && !strings.Contains(value, "..") && newEmailPattern.MatchString(value)
}

// validRegistrationName 按 JavaScript String.length（UTF-16 码元数，补充平面字符计为 2）校验注册名至少 2 个码元。
func validRegistrationName(value string) bool {
	length := 0
	for _, r := range value {
		length++
		// 超出基本多文种平面的 Unicode 字符（如 Emoji）在 UTF-16 中占代理对（2 个码元）。
		if r > 0xffff {
			length++
		}
		if length >= 2 {
			return true
		}
	}
	return false
}

// validNewPassword 对齐 Nuxt 新密码最小长度策略（经 loginString 去除 JS 空白后 UTF-16 码元数 >= 6）；
// 仅用于注册、改密与重置密码，历史旧密码登录路径不得调用此策略以免拦截老账号。
// Match the existing Nuxt new-password String.length rule after loginString's
// JS trim. Old-password login must not call this policy.
func validNewPassword(password string) bool {
	length := 0
	for _, r := range password {
		length++
		if r > 0xffff {
			length++
		}
		if length >= 6 {
			return true
		}
	}
	return false
}
