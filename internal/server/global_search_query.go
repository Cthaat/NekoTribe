package server

import (
	"cmp"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"sort"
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

// x/text uses stream-safe NFC and inserts a CGJ after 30 non-starters.
// In the uncommon overflow case retain original CGJs, fully decompose,
// canonically order each run and compose only unblocked pairs (UAX #15).
func searchNFC(s string) string {
	normalized := norm.NFC.String(s)
	if strings.Count(normalized, norm.GraphemeJoiner) == strings.Count(s, norm.GraphemeJoiner) {
		return normalized
	}
	var units []rune
	for _, r := range s {
		units = append(units, []rune(norm.NFD.String(string(r)))...)
	}
	ccc := func(r rune) uint8 { return norm.NFD.PropertiesString(string(r)).CCC() }
	for start := 0; start < len(units); {
		if ccc(units[start]) == 0 {
			start++
			continue
		}
		end := start + 1
		for end < len(units) && ccc(units[end]) != 0 {
			end++
		}
		marks := units[start:end]
		sort.SliceStable(marks, func(i, j int) bool { return ccc(marks[i]) < ccc(marks[j]) })
		start = end
	}
	out := units[:0]
	starter, lastClass := -1, uint8(0)
	for _, r := range units {
		class := ccc(r)
		if starter >= 0 && (lastClass == 0 || lastClass < class) {
			pair := norm.NFC.String(string(out[starter]) + string(r))
			if composed, n := utf8.DecodeRuneInString(pair); n == len(pair) {
				out[starter] = composed
				continue
			}
		}
		if class == 0 {
			starter = len(out)
		}
		out = append(out, r)
		lastClass = class
	}
	return string(out)
}
func searchText(s string) string { return searchNFC(strings.TrimSpace(s)) }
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
	// Only an ASCII letter has two possible preimages. In either case it is
	// a starter, so the spans between consecutive ASCII letters are independent.
	if searchNFC(s) == s {
		return true
	}
	check := func(span string) bool {
		if searchNFC(span) == span {
			return true
		}
		if span[0] < 'a' || span[0] > 'z' {
			return false
		}
		upper := strings.ToUpper(span[:1]) + span[1:]
		return searchNFC(upper) == upper
	}
	start := 0
	for i, r := range s {
		if i > 0 && r >= 'a' && r <= 'z' {
			if !check(s[start:i]) {
				return false
			}
			start = i
		}
	}
	return check(s[start:])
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
	q := searchRequest{resource: resource, viewer: viewer}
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
	rawLimit := cmp.Or(v.Get("limit"), "20")
	q.limit, err = strconv.Atoi(rawLimit)
	q.kind = cmp.Or(v.Get("type"), "all")
	q.window = cmp.Or(v.Get("window"), "24h")
	if err != nil || strings.Trim(rawLimit, "0123456789") != "" || q.limit < 1 || q.limit > 50 {
		return q, errSearchQuery
	}
	if q.kind != "all" && !slices.Contains(searchKinds, q.kind) || q.window != "24h" && q.window != "7d" {
		return q, errSearchQuery
	}
	if resource == "delete" {
		q.clear = v.Get("clear") == "true"
		if len(v) != 1 || (!q.clear && !v.Has("q")) {
			return q, errSearchQuery
		}
	}
	if v.Has("cursor") {
		q.after, err = q.readCursor(v.Get("cursor"), secret)
	}
	return q, err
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
		return id != "" && !strings.HasPrefix(id, "#") && searchNFC(id) == id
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
