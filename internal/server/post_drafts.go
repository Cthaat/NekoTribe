// 本文件定义帖子草稿的契约配置、领域错误、数据模型及草稿载荷 JSON 解析/规范化逻辑。
// 下游供 post_draft_repository.go、post_draft_sweep.go 及草稿 HTTP 路由共用，
// 确保普通帖与群组帖草稿在入库和回读时执行一致的严格白名单字段校验。
package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// postDraftPolicy 对应 contracts.PostDrafts 中声明的清扫周期、分页上限、载荷大小与 SQL 模板。
type postDraftPolicy struct {
	SweepInterval int               `json:"sweep_interval_seconds"`
	SweepBatch    int               `json:"sweep_batch_size"`
	DefaultLimit  int               `json:"default_list_limit"`
	MaxLimit      int               `json:"max_list_limit"`
	MaxPayload    int               `json:"max_payload_bytes"`
	SQL           map[string]string `json:"sql"`
}

// postDrafts 在包初始化时加载并校验草稿契约，配置不合法时直接 panic 阻止带病启动。
var postDrafts = func() postDraftPolicy {
	var policy postDraftPolicy
	if json.Unmarshal(contracts.PostDrafts, &policy) != nil || policy.SweepBatch < 1 || policy.SweepInterval < 1 ||
		policy.DefaultLimit < 1 || policy.MaxLimit < policy.DefaultLimit || policy.MaxPayload < 1 {
		panic("invalid post draft contract")
	}
	return policy
}()

// 草稿模块的哨兵错误，用于向 HTTP 层与清扫器传达精确的业务冲突和可用性状态。
var (
	errPostDraftInvalid     = errors.New("post draft input invalid")
	errPostDraftMissing     = errors.New("post draft not found")
	errPostDraftPublished   = errors.New("post draft already published")
	errPostDraftUnavailable = errors.New("post draft schema unavailable")
	errPostDraftSchedule    = errors.New("post draft schedule must be in the future")
	errPostDraftPollCutoff  = errors.New("post draft poll must close after its scheduled time")
)

// postDraftRecord 是草稿对外序列化结构，同时保留未导出的归属与已解析输入供内部事务发布使用。
type postDraftRecord struct {
	ID          int64           `json:"draft_id"`
	Payload     json.RawMessage `json:"payload"`
	Status      string          `json:"status"`
	ScheduledAt *string         `json:"scheduled_at"`
	PublishedID *int64          `json:"published_post_id"`
	LastError   *string         `json:"last_error"`
	UpdatedAt   string          `json:"updated_at"`
	owner       int64
	group       *int64
	input       postDraftPayload
}

// postDraftList 表示按游标分页返回的草稿列表响应。
type postDraftList struct {
	Items      []postDraftRecord `json:"items"`
	NextBefore *int64            `json:"next_before_id"`
}

// postDraftQuery 封装草稿列表的游标、群组过滤和单页条数限制。
type postDraftQuery struct {
	before, group *int64
	limit         int
}

// postDraftAction 描述一次草稿变更意图（create/edit/remove/schedule/unschedule/publish）。
type postDraftAction struct {
	kind string
	id   int64
	when time.Time
	body postDraftPayload
}

// postDraftPayload 同时持有规范化后的原始 JSON 以及对应普通帖或群组帖的结构化发帖参数。
type postDraftPayload struct {
	json    json.RawMessage
	regular PostCreateInput
	group   groupPostMutation
}

// parsePostDraft 解析并规范化草稿 JSON 载荷：
// 1. 校验体积上限及必填键 content / group_id；
// 2. 解析可选 poll 与 markdown 并统一投票截止时间为标准 UTC 字符串；
// 3. 按 group_id 是否为 null 分流校验普通帖/群组帖字段，最终以无 HTML 转义格式重编码并复核字节数。
func parsePostDraft(raw []byte) (postDraftPayload, error) {
	var body map[string]any
	if len(raw) > postDrafts.MaxPayload || json.Unmarshal(raw, &body) != nil || body == nil {
		return postDraftPayload{}, errPostDraftInvalid
	}
	content, ok := body["content"].(string)
	group, hasGroup := body["group_id"]
	if !ok || len(content) > 4000 || !hasGroup {
		return postDraftPayload{}, errPostDraftInvalid
	}
	out := postDraftPayload{regular: PostCreateInput{Content: content}}
	var poll *postPollCreation
	if value, exists := body["poll"]; exists {
		var err error
		poll, err = parsePostPollCreation(value)
		if err != nil {
			return postDraftPayload{}, errPostDraftInvalid
		}
		// 回写为规范化的 poll 对象，保证入库 JSON 格式统一且剔除多余键。
		body["poll"] = map[string]any{
			"options": poll.options, "multiple": poll.multiple, "closes_at": poll.closesAt.Format(postUTCDateLayout),
		}
	}
	var markdown *string
	if value, exists := body["markdown"]; exists {
		var err error
		markdown, err = parsePostMarkdown(value)
		if err != nil {
			return postDraftPayload{}, err
		}
	}
	if group == nil {
		// group_id 显式为 null 时按普通帖草稿处理。
		out.regular.Poll = poll
		out.regular.Markdown = markdown
		if err := parseRegularPostDraft(body, &out.regular); err != nil {
			return postDraftPayload{}, err
		}
	} else {
		// group_id 非空时按群组帖草稿处理，并按 JS 空白规则裁剪正文首尾。
		groupID, valid := chatSendID(group)
		if !valid {
			return postDraftPayload{}, errPostDraftInvalid
		}
		out.group = groupPostMutation{action: "create", group: groupID, content: strings.TrimFunc(content, jsTrimSpace), poll: poll, markdown: markdown}
		if err := parseGroupPostDraft(body, &out.group); err != nil {
			return postDraftPayload{}, err
		}
	}
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	// Encode 末尾会追加 '\n'，判断体积上限与切片截取时需扣除该换行符。
	if err := encoder.Encode(body); err != nil || encoded.Len()-1 > postDrafts.MaxPayload {
		return postDraftPayload{}, errPostDraftInvalid
	}
	out.json = encoded.Bytes()[:encoded.Len()-1]
	return out, nil
}

// parseRegularPostDraft 校验普通帖草稿的扩展字段白名单（可见性、媒体/提及 ID 列表、标签、位置），
// 遇到任何未识别字段立即拒绝，防止前端透传不受支持的属性。
func parseRegularPostDraft(body map[string]any, draft *PostCreateInput) error {
	for field, value := range body {
		switch field {
		case "group_id", "content", "poll", "markdown":
		case "visibility":
			visibility, ok := value.(string)
			if !ok || !slices.Contains([]string{"public", "followers", "mentioned", "private"}, visibility) {
				return errPostDraftInvalid
			}
			draft.Visibility = visibility
		case "media_ids", "mention_user_ids":
			limit, destination := 4, &draft.MediaIDs
			if field == "mention_user_ids" {
				limit, destination = 50, &draft.Mentions
			}
			items, ok := value.([]any)
			if !ok || len(items) > limit {
				return errPostDraftInvalid
			}
			for _, item := range items {
				id, ok := chatSendID(item)
				if !ok {
					return errPostDraftInvalid
				}
				*destination = append(*destination, float64(id))
			}
		case "tag_names":
			tags, ok := postDraftStrings(value, 20, 100)
			if !ok {
				return errPostDraftInvalid
			}
			draft.Tags = tags
		case "location":
			location, ok := value.(string)
			if !ok || len(location) > 100 {
				return errPostDraftInvalid
			}
			draft.Location = location
		default:
			return errPostDraftInvalid
		}
	}
	return nil
}

// parseGroupPostDraft 校验群组帖草稿的扩展字段白名单（公告标识、媒体 URL 列表）。
// 媒体 URL 禁止内嵌逗号，过滤空串后按逗号拼接为数据库存储格式并限制总字节数不超过 2000。
func parseGroupPostDraft(body map[string]any, draft *groupPostMutation) error {
	for field, value := range body {
		switch field {
		case "group_id", "content", "poll", "markdown":
		case "is_announcement":
			announcement, ok := value.(bool)
			if !ok {
				return errPostDraftInvalid
			}
			draft.announcement = announcement
		case "media_urls":
			urls, ok := postDraftStrings(value, 4, 2000)
			if !ok || len(strings.Join(urls, ",")) > 2000 {
				return errPostDraftInvalid
			}
			stored := make([]string, 0, len(urls))
			for _, raw := range urls {
				url := strings.TrimFunc(raw, jsTrimSpace)
				if strings.Contains(url, ",") {
					return errPostDraftInvalid
				}
				if url != "" {
					stored = append(stored, url)
				}
			}
			draft.media = strings.Join(stored, ",")
		default:
			return errPostDraftInvalid
		}
	}
	return nil
}

// postDraftStrings 校验 JSON 数组全部为字符串，且满足最大元素个数与单个元素的最大字节长度约束。
func postDraftStrings(value any, maxItems, maxBytes int) ([]string, bool) {
	items, ok := value.([]any)
	if !ok || len(items) > maxItems {
		return nil, false
	}
	values := make([]string, 0, len(items))
	for _, item := range items {
		value, ok := item.(string)
		if !ok || len(value) > maxBytes {
			return nil, false
		}
		values = append(values, value)
	}
	return values, true
}
