package server

import (
	"io"
	"os"
	"strings"
	"unicode/utf8"
)

// Uses the same deployment-owned, atomically replaced roster as unread
// summaries. The startup platform accounts are only an authorization ceiling.
func currentPostRevisionReviewers(path string, ceiling moderationPolicy) moderationPolicy {
	if path == "" || len(ceiling.Accounts) == 0 {
		return moderationPolicy{}
	}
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
	for name := range live.Accounts {
		if !ceiling.Accounts[name] {
			return moderationPolicy{}
		}
	}
	return live
}
