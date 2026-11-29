package server

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

const historyTimeLayout = "2006-01-02T15:04:05.000000Z"

var searchKinds = []string{"posts", "users", "groups", "tags"}
var errSearchQuery = errors.New("invalid search parameters")
var searchEncoding = base64.RawURLEncoding.Strict()

func searchDecode(s string) ([]byte, bool) {
	b, err := searchEncoding.DecodeString(s)
	return b, err == nil && searchEncoding.EncodeToString(b) == s
}

func searchText(s string) string { return norm.NFC.String(strings.TrimSpace(s)) }
func searchFold(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}, s)
}

// ASCII folding can make an NFC segment composable (e.g. J + caron).
func validSearchTerm(s string) bool {
	if s == "" || strings.TrimSpace(s) != s || searchFold(s) != s || utf8.RuneCountInString(s) > 100 {
		return false
	}
	for len(s) > 0 {
		n := norm.NFC.NextBoundaryInString(s, true)
		part := s[:n]
		if !norm.NFC.IsNormalString(part) {
			if part[0] < 'a' || part[0] > 'z' || !norm.NFC.IsNormalString(string(part[0]-32)+part[1:]) {
				return false
			}
		}
		s = s[n:]
	}
	return true
}

type searchPosition struct {
	kind, id, stamp, term string
	class                 int
}
type searchRequest struct {
	resource, viewer, display, term, kind, window string
	limit                                         int
	after                                         *searchPosition
	clear                                         bool
}

func parseGlobalSearch(resource, raw, viewer string, secret []byte) (searchRequest, error) {
	q := searchRequest{resource: resource, viewer: viewer, kind: "all", window: "24h", limit: 20}
	allowed := map[string][]string{
		"search": {"q", "type", "cursor", "limit"}, "suggestions": {"q", "limit"},
		"trending": {"window", "limit"}, "history": {"limit", "cursor"}, "delete": {"q", "clear"},
	}
	v, err := url.ParseQuery(raw)
	if err != nil {
		return q, errSearchQuery
	}
	for name, values := range v {
		if !slices.Contains(allowed[resource], name) || len(values) != 1 || !utf8.ValidString(values[0]) || strings.TrimSpace(values[0]) == "" {
			return q, errSearchQuery
		}
	}
	if resource == "search" || resource == "suggestions" || v.Has("q") {
		q.display = searchText(v.Get("q"))
		q.term = searchFold(q.display)
		if q.display == "" || utf8.RuneCountInString(q.display) > 100 {
			return q, errSearchQuery
		}
	}
	if v.Has("limit") {
		raw := v.Get("limit")
		if strings.Trim(raw, "0123456789") != "" {
			return q, errSearchQuery
		}
		q.limit, err = strconv.Atoi(raw)
		if err != nil || q.limit < 1 || q.limit > 50 {
			return q, errSearchQuery
		}
	}
	if v.Has("type") {
		q.kind = v.Get("type")
		if q.kind != "all" && !slices.Contains(searchKinds, q.kind) {
			return q, errSearchQuery
		}
	}
	if v.Has("window") {
		q.window = v.Get("window")
		if q.window != "24h" && q.window != "7d" {
			return q, errSearchQuery
		}
	}
	if resource == "delete" {
		q.clear = v.Get("clear") == "true"
		if len(v) != 1 || (!q.clear && !v.Has("q")) {
			return q, errSearchQuery
		}
	}
	if v.Has("cursor") {
		q.after, err = q.readCursor(v.Get("cursor"), secret)
		if err != nil {
			return q, err
		}
	}
	return q, nil
}

func searchMAC(secret []byte, encoded string) []byte {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(encoded))
	return mac.Sum(nil)
}

func (q searchRequest) cursor(p searchPosition, secret []byte) string {
	last := []any{p.kind, p.class, p.id}
	if q.resource == "history" {
		last = []any{p.stamp, p.term}
	}
	data, _ := json.Marshal([]any{1, q.resource, q.viewer, q.term, q.kind, q.limit, last})
	encoded := searchEncoding.EncodeToString(data)
	return encoded + "." + searchEncoding.EncodeToString(searchMAC(secret, encoded))
}

func validSearchID(kind, id string) bool {
	if kind == "tags" {
		return id != "" && !strings.HasPrefix(id, "#") && norm.NFC.IsNormalString(id)
	}
	return id != "" && id[0] != '0' && strings.Trim(id, "0123456789") == ""
}

func (q searchRequest) readCursor(token string, secret []byte) (*searchPosition, error) {
	if len(token) > 2048 {
		return nil, errSearchQuery
	}
	body, sig, ok := strings.Cut(token, ".")
	digest, valid := searchDecode(sig)
	if !ok || !valid || !hmac.Equal(searchMAC(secret, body), digest) {
		return nil, errSearchQuery
	}
	b, valid := searchDecode(body)
	var fields []json.RawMessage
	if !valid || !utf8.Valid(b) || json.Unmarshal(b, &fields) != nil || len(fields) != 7 {
		return nil, errSearchQuery
	}
	for i, want := range []any{float64(1), q.resource, q.viewer, q.term, q.kind, float64(q.limit)} {
		var value any
		if json.Unmarshal(fields[i], &value) != nil || value != want {
			return nil, errSearchQuery
		}
	}
	var last []json.RawMessage
	if json.Unmarshal(fields[6], &last) != nil {
		return nil, errSearchQuery
	}
	var p searchPosition
	if q.resource == "history" {
		if len(last) != 2 || json.Unmarshal(last[0], &p.stamp) != nil || json.Unmarshal(last[1], &p.term) != nil {
			return nil, errSearchQuery
		}
		t, err := time.Parse(historyTimeLayout, p.stamp)
		if err != nil || t.Format(historyTimeLayout) != p.stamp || !validSearchTerm(p.term) {
			return nil, errSearchQuery
		}
	} else {
		p.class = -1
		if len(last) != 3 || json.Unmarshal(last[0], &p.kind) != nil || json.Unmarshal(last[1], &p.class) != nil || json.Unmarshal(last[2], &p.id) != nil || !slices.Contains(searchKinds, p.kind) || p.class < 0 || p.class > 2 || !validSearchID(p.kind, p.id) || (q.kind != "all" && p.kind != q.kind) {
			return nil, errSearchQuery
		}
	}
	return &p, nil
}
