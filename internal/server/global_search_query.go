// 本文件实现全局搜索的参数白名单解析、Unicode NFC 文本规范化、ASCII 折叠及 HMAC-SHA256 分页游标编解码。
// 上游供全局搜索 HTTP 路由与结果排序器调用，确保查询参数合法、文本比对口径一致且游标不可篡改或跨身份复用。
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

// historyTimeLayout 定义搜索历史游标与展示使用的微秒级 UTC 时间格式。
const historyTimeLayout = "2006-01-02T15:04:05.000000Z"

// searchKinds 定义综合搜索支持的实体类别及其固定排序优先级。
var searchKinds = []string{"posts", "users", "groups", "tags"}
var errSearchQuery = errors.New("invalid search parameters")
// searchEncoding 采用严格模式无填充 Base64URL，拒绝带多余尾位或非规范编码的游标与密钥。
var searchEncoding = base64.RawURLEncoding.Strict()

// searchDecode 严格解码 Base64URL 字符串，并通过回编比对确保输入是唯一规范表示。
func searchDecode(s string) ([]byte, bool) {
	b, err := searchEncoding.DecodeString(s)
	return b, err == nil && searchEncoding.EncodeToString(b) == s
}

// x/text uses stream-safe NFC and inserts a CGJ after 30 non-starters.
// In the uncommon overflow case retain original CGJs, fully decompose,
// canonically order each run and compose only unblocked pairs (UAX #15).
// searchNFC 执行标准 UAX #15 NFC 规范化：优先使用 norm.NFC，若触发超过 30 个非起始符的流安全 CGJ 插入则退回完整手工合成。
func searchNFC(s string) string {
	normalized := norm.NFC.String(s)
	if strings.Count(normalized, norm.GraphemeJoiner) == strings.Count(s, norm.GraphemeJoiner) {
		return normalized
	}
	// 回退路径：逐个字符完整 NFD 分解，保留原有 CGJ，不额外插入流安全分隔符。
	var units []rune
	for _, r := range s {
		units = append(units, []rune(norm.NFD.String(string(r)))...)
	}
	ccc := func(r rune) uint8 { return norm.NFD.PropertiesString(string(r)).CCC() }
	// 对每段连续非起始组合字符（CCC > 0）按组合类别做稳定升序排列。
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
	// 按 UAX #15 规则仅将未被更高或相同 CCC 阻塞的字符与当前起始符（starter）尝试合并为单个码点。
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
// searchText 去除首尾空白并执行 NFC 规范化，作为搜索词的展示形态。
func searchText(s string) string { return searchNFC(strings.TrimSpace(s)) }

// searchFold 仅将 ASCII 大写字母折叠为小写，避免非 ASCII 大小写转换改变 rune 长度导致高亮偏移错位。
func searchFold(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}, s)
}

// ASCII folding can make an NFC segment composable (e.g. J + caron).
// validSearchTerm 校验规范化后的搜索词是否合法（非空、已裁剪、已折叠、长度<=100 且存在合法的 NFC 原像）。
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

// searchPosition 表示分页游标的定位锚点：搜索分页使用 (kind, class, id)，历史分页使用 (stamp, term)。
type searchPosition struct {
	kind, id, stamp, term string
	class                 int
}

// searchRequest 保存校验通过后的统一全局搜索请求参数与解析出的分页游标。
type searchRequest struct {
	resource, viewer, display, term, kind, window string
	limit                                         int
	after                                         *searchPosition
	clear                                         bool
}

// parseGlobalSearch 按资源白名单解析并校验原始 query 字符串与可选游标，任何非法或多余参数均返回 errSearchQuery。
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
	// 删除搜索历史时只允许单独传入 clear=true 或单独传入 q，二者不可同时存在或同时缺失。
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

// searchMAC 使用服务端密钥对编码后的游标载荷计算 HMAC-SHA256 签名。
func searchMAC(secret []byte, encoded string) []byte {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(encoded))
	return mac.Sum(nil)
}

// cursor 将当前请求上下文与分页位置打包签名，生成绑定到特定资源、查看者与筛选条件的不可篡改游标。
func (q searchRequest) cursor(p searchPosition, secret []byte) string {
	last := []any{p.kind, p.class, p.id}
	if q.resource == "history" {
		last = []any{p.stamp, p.term}
	}
	data, _ := json.Marshal([]any{1, q.resource, q.viewer, q.term, q.kind, q.limit, last})
	encoded := searchEncoding.EncodeToString(data)
	return encoded + "." + searchEncoding.EncodeToString(searchMAC(secret, encoded))
}

// validSearchID 校验不同搜索实体的 ID 形态：标签需去 # 且满足 NFC，其余实体为无前导零的正整数字符串。
func validSearchID(kind, id string) bool {
	if kind == "tags" {
		return id != "" && !strings.HasPrefix(id, "#") && searchNFC(id) == id
	}
	return id != "" && id[0] != '0' && strings.Trim(id, "0123456789") == ""
}

// readCursor 校验游标签名、载荷结构及全部绑定字段（版本号、资源、查看者、搜索词、类别与 limit），返回分页锚点。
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
	// 逐项核对游标头与当前请求完全一致，防止将某查询或某用户的游标重放到其他请求。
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
