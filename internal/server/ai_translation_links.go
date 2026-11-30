package server

import "strings"

// The R3 link grammar compares literal tokens rather than normalized URLs.
func translationLinkTokens(text string) []string {
	var tokens []string
	var stack []byte
	for start := 0; start < len(text); {
		n := translationLinkPrefix(text[start:])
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
			if c < '!' || c > '~' || strings.ContainsRune("\"'<>"+string(0x60), rune(c)) {
				break
			}
			switch c {
			case '(', '[', '{':
				stack = append(stack, c)
			case ')', ']', '}':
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

func translationLinkStart(c byte) bool {
	return c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '['
}

func translationLinkWord(c byte) bool {
	return c != '[' && translationLinkStart(c) || c == '_' || c == '.' || c == '-'
}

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
