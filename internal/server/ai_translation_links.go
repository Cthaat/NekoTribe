// ai_translation_links.go 实现翻译译文的链接防注入检查（基于 R3 字面链接文法）。
// 通过提取原文与译文中的全部字面链接 token 并按多重集逐一核销，确保模型输出不会新增或篡改链接。
package server

import "strings"

// translationLinkTokens 按 R3 链接文法扫描文本并提取所有字面链接 token：
// 要求前导边界非单词字符、以 http:// / https:// / www. 开头，利用栈匹配嵌套括号并在遇到未配对闭括号或分隔符时截断，
// 最后剥离末尾常见句末标点。
// The R3 link grammar compares literal tokens rather than normalized URLs.
func translationLinkTokens(text string) []string {
	var tokens []string
	var stack []byte
	for start := 0; start < len(text); {
		n := translationLinkPrefix(text[start:])
		// 检查前缀命中、左侧不是标识符字符，且前缀后紧跟合法链接起始字符（字母/数字或 IPv6 的 '['）。
		if n == 0 || start > 0 && translationLinkWord(text[start-1]) ||
			start+n >= len(text) || !translationLinkStart(text[start+n]) {
			start++
			continue
		}
		stack = stack[:0]
		end := start + n
	tokenBody:
		for ; end < len(text); end++ {
			c := text[end]
			// 遇到非可见 ASCII、引号、尖括号或反引号时立即结束当前链接扫描。
			if c < '!' || c > '~' || strings.ContainsRune("\"'<>\x60", rune(c)) {
				break
			}
			switch c {
			case '(', '[', '{':
				stack = append(stack, c)
			case ')', ']', '}':
				// ASCII 中 ']' 与 '[' 相差 2、'}' 与 '{' 相差 2，用于匹配对应开括号；未配对则视为链接外围括号并终止。
				want := byte('(')
				if c != ')' {
					want = c - 2
				}
				if len(stack) == 0 || stack[len(stack)-1] != want {
					break tokenBody
				}
				stack = stack[:len(stack)-1]
			}
		}
		token := strings.TrimRight(text[start:end], ".,;:!?")
		if len(token) > n {
			tokens = append(tokens, token)
			start = end
		} else {
			start++
		}
	}
	return tokens
}

// translationLinkPrefix 以 ASCII 大小写无关方式检测字符串是否以 http://、https:// 或 www. 开头，返回命中前缀长度。
func translationLinkPrefix(s string) int {
	for _, prefix := range [...]string{"http://", "https://", "www."} {
		if len(s) < len(prefix) {
			continue
		}
		match := true
		for i := range len(prefix) {
			c := s[i]
			if c >= 'A' && c <= 'Z' {
				c += 'a' - 'A'
			}
			if c != prefix[i] {
				match = false
				break
			}
		}
		if match {
			return len(prefix)
		}
	}
	return 0
}

// translationLinkStart 判断链接前缀之后的首字符是否为 ASCII 字母、数字或 '['（IPv6 字面量）。
func translationLinkStart(c byte) bool {
	return c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '['
}

// translationLinkWord 判断前缀之前的字符是否属于词内字符，避免将普通标识符中间片段误判为链接。
func translationLinkWord(c byte) bool {
	return c != '[' && translationLinkStart(c) || c == '_' || c == '.' || c == '-'
}

// permitsTranslationLinks 校验译文中的字面链接 token 多重集是否为原文的子集，
// 防止提示词注入或模型幻觉在译文中插入新链接或超量重复链接。
func permitsTranslationLinks(original, output string) bool {
	counts := make(map[string]int)
	for _, token := range translationLinkTokens(original) {
		counts[token]++
	}
	for _, token := range translationLinkTokens(output) {
		if counts[token] == 0 {
			return false
		}
		counts[token]--
	}
	return true
}
