// 文件职责：加载共享的消息搜索契约（contracts.ChatMessageSearch），并解析/生成频道内与私聊内通用的消息搜索条件与 SQL 谓词。
// 核心流程：启动时反序列化并校验搜索契约 -> 解析查询串中的 q/sender_id/start_at/end_at 参数 ->
// 将 RFC3339 时间边界归一化为 Oracle 时间戳字符串 -> 动态拼装模板化 SQL 过滤子句与命名绑定参数。
// 上下游交互：被 chat_message_history.go、私聊历史查询以及 chat_global_search*.go 共享复用，确保跨后端搜索语义一致。
package server

import (
	"database/sql"
	"encoding/json"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// chatMessageSearchDefinition 映射共享搜索契约 JSON，约束最大关键词字节数与各维度 SQL 谓词模板。
type chatMessageSearchDefinition struct {
	MaxKeywordBytes int `json:"max_keyword_bytes"`
	SQL             map[string]string
}

// chatMessageSearchContract 在包初始化时加载并强校验搜索契约，若契约损坏或缺失必需 SQL 模板则直接 panic fail-fast。
var chatMessageSearchContract = func() chatMessageSearchDefinition {
	var contract chatMessageSearchDefinition
	if json.Unmarshal(contracts.ChatMessageSearch, &contract) != nil || contract.MaxKeywordBytes <= 0 {
		panic("invalid chat message search contract")
	}
	for _, key := range []string{"keyword", "channel_sender", "direct_sender", "start", "end"} {
		if contract.SQL[key] == "" {
			panic("incomplete chat message search contract")
		}
	}
	return contract
}()

// chatMessageSearchWindowSQL 为采用 ROW_NUMBER 分页的消息搜索结果提供外层窗口截取与时间正序排序尾句。
const chatMessageSearchWindowSQL = `
) WHERE rn BETWEEN :start_row AND :end_row
ORDER BY created_at ASC,message_id ASC`

// chatSearchTimePattern 严格限定 ISO-8601/RFC3339 带时区偏移的时间字符串格式，拒绝无时区歧义输入。
var chatSearchTimePattern = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$`)

// chatMessageSearch 保存已校验的单会话/单频道消息检索过滤条件。
type chatMessageSearch struct {
	keyword string
	sender  int64
	start   string
	end     string
}

// active 返回当前是否存在任一生效的搜索过滤条件；用于判断历史列表第 1 页是否应自动标记已读。
func (search chatMessageSearch) active() bool {
	return search != (chatMessageSearch{})
}

// parseChatMessageSearch 从原始 QueryString 提取并校验 q/sender_id/start_at/end_at 参数，
// 忽略分页等非搜索参数，同时拒绝重复搜索键、非法 UTF-8、越界 ID 以及 start_at >= end_at。
func parseChatMessageSearch(query string) (chatMessageSearch, bool) {
	var filter chatMessageSearch
	seen := make(map[string]bool, 4)
	for _, parameter := range strings.Split(query, "&") {
		rawKey, rawValue, _ := strings.Cut(parameter, "=")
		key, _ := url.QueryUnescape(rawKey)
		if key != "q" && key != "sender_id" && key != "start_at" && key != "end_at" {
			continue
		}
		value, err := url.QueryUnescape(rawValue)
		if err != nil || !utf8.ValidString(value) || seen[key] {
			return chatMessageSearch{}, false
		}
		seen[key] = true
		switch key {
		case "q":
			// 与前端 JS String.prototype.trim 保持一致的空白裁剪规则，并校验 UTF-8 字节上限。
			filter.keyword = strings.TrimFunc(value, jsTrimSpace)
			if len(filter.keyword) > chatMessageSearchContract.MaxKeywordBytes {
				return chatMessageSearch{}, false
			}
		case "sender_id":
			sender, err := strconv.ParseInt(value, 10, 64)
			if err != nil || !publicID.MatchString(value) || sender > maxSocketID {
				return chatMessageSearch{}, false
			}
			filter.sender = sender
		case "start_at":
			filter.start = normalizeChatSearchTime(value)
			if filter.start == "" {
				return chatMessageSearch{}, false
			}
		case "end_at":
			filter.end = normalizeChatSearchTime(value)
			if filter.end == "" {
				return chatMessageSearch{}, false
			}
		}
	}
	if filter.start != "" && filter.end != "" && filter.start >= filter.end {
		return chatMessageSearch{}, false
	}
	return filter, true
}

// normalizeChatSearchTime 校验 RFC3339 时间戳并转换为 Oracle 传统会话过滤所用的时间戳文本，拒绝 0000 年等 Oracle 非法年份。
func normalizeChatSearchTime(value string) string {
	if !chatSearchTimePattern.MatchString(value) || strings.HasPrefix(value, "0000") {
		return ""
	}
	instant, err := time.Parse(time.RFC3339Nano, value)
	if err != nil || instant.UTC().Year() < 1 || instant.UTC().Year() > 9999 {
		return ""
	}
	return oracleTimestampValue(instant)
}

// predicates 根据生效的过滤条件与目标表别名/发送者列模板键（channel_sender 或 direct_sender），
// 生成可拼接在 WHERE 子句后的 AND 条件片段及对应的命名绑定参数列表。
func (search chatMessageSearch) predicates(alias, senderKey string) (string, []any) {
	var clauses strings.Builder
	var binds []any
	add := func(key, name string, value any) {
		clauses.WriteByte('\n')
		clauses.WriteString(strings.ReplaceAll(chatMessageSearchContract.SQL[key], "{message}", alias))
		binds = append(binds, sql.Named(name, value))
	}
	if search.keyword != "" {
		add("keyword", "search_keyword", search.keyword)
	}
	if search.sender != 0 {
		add(senderKey, "search_sender", search.sender)
	}
	if search.start != "" {
		add("start", "search_start", search.start)
	}
	if search.end != "" {
		add("end", "search_end", search.end)
	}
	return clauses.String(), binds
}
