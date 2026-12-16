// session_list.go 实现用户在线会话列表分页查询接口（GET /api/v2/auth/sessions）。
// 兼容旧版 Nuxt/H3 查询串与 JS 数字解析语义，并在 Oracle 单次查询中同时计算总数与当前页区间。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"math"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// SessionPage 表示经边界钳制后的会话分页参数及 1-based 行号窗口 [Start, End]。
type SessionPage struct{ Page, PageSize, Start, End float64 }

// SessionItem 表示返回给前端的单条在线设备会话视图。
type SessionItem struct {
	SessionID      string `json:"session_id"`
	DeviceInfo     string `json:"device_info"`
	IPAddress      string `json:"ip_address"`
	LastAccessedAt string `json:"last_accessed_at"`
	CreatedAt      string `json:"created_at"`
	IsCurrent      bool   `json:"is_current"`
}

// sessionListRepository 抽象按用户分页检索未吊销会话的仓储契约。
type sessionListRepository interface {
	ListSessions(context.Context, int64, SessionPage) ([]SessionItem, int64, error)
}

var decimalNumber = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`)
var radixNumber = regexp.MustCompile(`^0(?:[xX][0-9a-fA-F]+|[bB][01]+|[oO][0-7]+)$`)

// parseSessionQuery 按 H3 语义解析查询字符串，非法百分号编码仍保留键值以正确识别重复参数。
// H3 keeps a parameter when percent decoding fails, so it still counts as a
// duplicate. net/url.ParseQuery drops malformed parameters instead.
func parseSessionQuery(raw string) url.Values {
	values := make(url.Values)
	decode := func(value string) string {
		value = strings.ReplaceAll(value, "+", " ")
		decoded, err := url.PathUnescape(value)
		if err != nil || !utf8.ValidString(decoded) {
			return value
		}
		return decoded
	}
	for _, part := range strings.Split(raw, "&") {
		if part == "" {
			continue
		}
		key, value, _ := strings.Cut(part, "=")
		if key == "" {
			continue
		}
		values.Add(decode(key), decode(value))
	}
	return values
}

// sessionQueryNumber 按 JS Number() 规则解析单值正数查询参数（支持十进制/科学计数法及 0x/0b/0o 前缀）。
// 若参数缺失、重复、非正数、NaN/Inf 或格式非法，统一回退到 fallback。
func sessionQueryNumber(values url.Values, key string, fallback float64) float64 {
	v := values[key]
	if len(v) != 1 {
		return fallback
	}
	text := strings.TrimFunc(v[0], jsTrimSpace)
	var number float64
	if radixNumber.MatchString(text) {
		radix := 16
		switch text[1] {
		case 'b', 'B':
			radix = 2
		case 'o', 'O':
			radix = 8
		}
		// 使用 big.Int 解析任意长度进制字面量再转 float64，与 JS 数值解析保持一致。
		n, ok := new(big.Int).SetString(text[2:], radix)
		if !ok {
			return fallback
		}
		number, _ = new(big.Float).SetInt(n).Float64()
	} else if decimalNumber.MatchString(text) {
		n, err := strconv.ParseFloat(text, 64)
		if err != nil {
			return fallback
		}
		number = n
	} else {
		return fallback
	}
	if math.IsInf(number, 0) || math.IsNaN(number) || number <= 0 {
		return fallback
	}
	return number
}

// sessionPagination 计算分页参数并钳制安全上限（page: 1..10000，page_size: 1..100）。
func sessionPagination(values url.Values) SessionPage {
	page := math.Min(math.Max(sessionQueryNumber(values, "page", 1), 1), 10000)
	size := math.Min(math.Max(sessionQueryNumber(values, "page_size", 20), 1), 100)
	return SessionPage{Page: page, PageSize: size, Start: (page-1)*size + 1, End: page * size}
}

// sessionListSQL 使用 CTE 与 LEFT JOIN 在单次扫描中返回总数与分页窗口；
// 即使请求页码越界仍返回一行含准确 total 的记录，避免二次 COUNT 查询。
const sessionListSQL = `WITH eligible AS (
  SELECT session_id, device_info, ip_address, last_accessed_at, created_at,
         ROW_NUMBER() OVER (ORDER BY last_accessed_at DESC, session_id ASC) AS rn
  FROM n_auth_sessions
  WHERE user_id = :user_id AND revoked_at IS NULL
)
SELECT t.total, e.session_id, e.device_info, e.ip_address, e.last_accessed_at, e.created_at
FROM (SELECT COUNT(*) AS total FROM eligible) t
LEFT JOIN eligible e ON e.rn BETWEEN :start_row AND :end_row
ORDER BY e.rn`

// ListSessions 在独占连接上查询指定用户的未吊销会话分页列表与总条数。
// 连接或结果集关闭失败时会清空返回值并上报 errSessionStore，确保不向上游暴露半截结果。
func (s OracleSessions) ListSessions(ctx context.Context, user int64, page SessionPage) (items []SessionItem, total int64, err error) {
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return nil, 0, errSessionStore
	}
	defer func() {
		if e := conn.Close(); e != nil {
			items = nil
			total = 0
			err = errSessionStore
		}
	}()
	rows, e := conn.QueryContext(ctx, sessionListSQL, sql.Named("user_id", user), sql.Named("start_row", page.Start), sql.Named("end_row", page.End))
	if e != nil {
		return nil, 0, errSessionStore
	}
	defer func() {
		if e := rows.Close(); e != nil {
			items = nil
			total = 0
			err = errSessionStore
		}
	}()
	items = make([]SessionItem, 0)
	for rows.Next() {
		var id, device, ip sql.NullString
		var last, created sql.NullTime
		if e = rows.Scan(&total, &id, &device, &ip, &last, &created); e != nil {
			return nil, 0, errSessionStore
		}
		// 当结果为空或页码越界时 LEFT JOIN 仅产出带 total 的空会话行，需跳过构建条目。
		if !id.Valid {
			continue
		}
		item := SessionItem{SessionID: id.String, DeviceInfo: device.String, IPAddress: ip.String}
		if value := profileDate(last); value != nil {
			item.LastAccessedAt = *value
		}
		if value := profileDate(created); value != nil {
			item.CreatedAt = *value
		}
		items = append(items, item)
	}
	if rows.Err() != nil {
		return nil, 0, errSessionStore
	}
	return items, total, nil
}

// listSessions 处理当前用户的在线会话分页查询请求，并为每条记录标记 is_current 标识。
func listSessions(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) {
	token := accessToken(r)
	if token == "" {
		respond(w, 401, 40101, "请先登录", nil)
		return
	}
	claims, err := codec.Verify(token, auth.Access)
	if err != nil {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	affected, err := repository.Touch(r.Context(), claims)
	if err != nil || affected != 1 {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	store, ok := repository.(sessionListRepository)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	page := sessionPagination(parseSessionQuery(r.URL.RawQuery))
	items, total, err := store.ListSessions(r.Context(), claims.UserID, page)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if items == nil {
		items = []SessionItem{}
	}
	for i := range items {
		items[i].IsCurrent = items[i].SessionID == claims.SessionID
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(struct {
		Code    int           `json:"code"`
		Message string        `json:"message"`
		Data    []SessionItem `json:"data"`
		Meta    interface{}   `json:"meta"`
	}{200, "success", items, map[string]interface{}{"page": page.Page, "page_size": page.PageSize, "total": total, "has_next": page.End < float64(total)}})
}
