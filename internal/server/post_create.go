// 本文件实现发帖（POST /api/v2/posts）与转发（POST /api/v2/posts/{id}/retweet）共用的 HTTP 处理与入参解析。
// 核心流程：鉴权 -> 按兼容 Nuxt/JS 的 JSON/表单规则解析载荷 -> 执行原子发帖事务（post_create_transaction.go）->
// 派发回复/转发/引用/提及通知（post_create_notification.go）-> 回读并水合完整帖子详情（post_detail.go）。
package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"math/big"
	"net/http"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// postCreateStore 组合发帖事务、通知派发以及帖子详情回读/水合所需的仓储接口。
type postCreateStore interface {
	postDetailStore
	postCreateNoticeStore
	CreatePostAtomic(context.Context, int64, PostCreateInput) (int64, error)
}

var _ postCreateStore = OracleSessions{}

// createPost 统一承接普通发帖与快捷转发两个入口：
// rawRetweet 非空时先解析路径中的原帖 ID 并固定为转发模式；成功后回读完整 PostDetail 并返回 "post created" 或 "retweet created"。
// The two public entry points share parsing, transaction, notification and response mapping.
func createPost(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, rawRetweet string) {
	var user int64
	var repost *int64
	if rawRetweet != "" {
		actor, source, ok := interactionIdentity(w, r, codec, repository, rawRetweet)
		if !ok {
			return
		}
		user, repost = actor, &source
	} else {
		actor, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return
		}
		user = actor
	}
	body, ok := readPostCreateBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	input, message := readPostCreateInput(body, repost)
	if message != "" {
		respond(w, 400, 40001, message, nil)
		return
	}
	store, ok := repository.(postCreateStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	id, err := store.CreatePostAtomic(r.Context(), user, input)
	if err != nil {
		// 将发帖事务中的领域错误（禁言、引用帖失效、媒体不可用、投票/长文校验或 Schema 不可用）映射为对应 HTTP 状态。
		switch {
		case errors.Is(err, errPublishForbidden):
			respond(w, 403, 40301, publishPolicy.Message, nil)
		case errors.Is(err, errPostReferenceUnavailable):
			respond(w, 404, 40401, "帖子不存在", nil)
		case errors.Is(err, errPostMediaUnavailable):
			respond(w, 400, 40001, "媒体不存在或不可用", nil)
		case errors.Is(err, errPostContentEmpty):
			respond(w, 400, 40001, "content 不能为空", nil)
		case errors.Is(err, errPostPollInvalid), errors.Is(err, errPostPollCutoff), errors.Is(err, errPostPollUnavailable):
			failure := postPollFailure(err)
			respond(w, failure.status, failure.status*100+1, failure.message, nil)
		case errors.Is(err, errPostMarkdownInvalid), errors.Is(err, errPostMarkdownUnavailable):
			failure := postMarkdownFailure(err)
			respond(w, failure.status, failure.status*100+1, failure.message, nil)
		default:
			respond(w, 500, 50001, "服务器内部错误", nil)
		}
		return
	}
	// 事务提交后再派发回复/转发/引用/@提及通知，并回读水合后的帖子详情（不递增阅读计数）。
	if err = notifyPostCreated(r.Context(), repository, store, config, user, id, input); err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	post, found, err := store.ReadVisiblePost(r.Context(), &user, id)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 404, 40401, "帖子不存在", nil)
		return
	}
	post, failure := hydratePost(r.Context(), store, &user, post, config.Storage)
	if failure != nil {
		respond(w, failure.status, failure.status*100+1, failure.message, nil)
		return
	}
	message = "post created"
	if input.RepostOfPostID != nil {
		message = "retweet created"
	}
	respond(w, 200, 200, message, post)
}

// readPostCreateBody 读取上限 1 MiB 的发帖请求体：支持 URL 表单与 JSON 对象、拒绝 text/*，
// 使用 UseNumber() + 显式 Float64 转换复刻 JS JSON.parse 对超大数值溢出为 Infinity 的语义，且禁止尾部多余 JSON 令牌。
// JSON.parse accepts valid numeric tokens that overflow to Infinity. Decode
// numbers explicitly so field conversion, not the object reader, decides how
// to handle them. Other Go endpoints retain their existing request policy.
func readPostCreateBody(r *http.Request) (map[string]interface{}, bool) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
	if err != nil || len(raw) > 1<<20 {
		return nil, false
	}
	if strings.HasPrefix(r.Header.Get("Content-Type"), "application/x-www-form-urlencoded") {
		body := parseLoginForm(raw)
		return body, body != nil
	}
	if strings.HasPrefix(r.Header.Get("Content-Type"), "text/") {
		return nil, false
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var body map[string]interface{}
	if decoder.Decode(&body) != nil || body == nil {
		return nil, false
	}
	var trailing interface{}
	if decoder.Decode(&trailing) != io.EOF {
		return nil, false
	}
	for key, value := range body {
		body[key] = postJSONNumbers(value)
	}
	return body, true
}

// postJSONNumbers 递归将解码树中的 json.Number 转换为 float64（溢出时保留 ±Inf 交由下游字段校验过滤）。
func postJSONNumbers(value interface{}) interface{} {
	switch v := value.(type) {
	case json.Number:
		// The decoder validated syntax; range overflow intentionally becomes Inf.
		number, _ := v.Float64()
		return number
	case []interface{}:
		for i, item := range v {
			v[i] = postJSONNumbers(item)
		}
	case map[string]interface{}:
		for key, item := range v {
			v[key] = postJSONNumbers(item)
		}
	}
	return value
}

// readPostCreateInput 将原始请求体字段规整为 PostCreateInput 并执行业务校验：
// 1. 校验 visibility 白名单；2. 快捷转发分支禁止携带 poll/markdown；
// 3. 兼容 snake_case 与 camelCase 别名；4. 强制 reply/repost/quote 至多传一个；
// 5. 仅普通帖子允许附带 poll/markdown；6. 非转发帖必须包含非空白正文或至少一个媒体 ID。
func readPostCreateInput(body map[string]interface{}, repost *int64) (PostCreateInput, string) {
	input := PostCreateInput{Content: registrationString(body["content"]), Visibility: "public"}
	switch body["visibility"].(type) {
	case string, float64, bool:
		input.Visibility = registrationString(body["visibility"])
	}
	switch input.Visibility {
	case "public", "followers", "mentioned", "private":
	default:
		return input, "visibility 参数错误"
	}
	if repost != nil {
		if _, present := body["poll"]; present {
			return input, "只有普通帖子可以附带投票"
		}
		if _, present := body["markdown"]; present {
			return input, "只有普通帖子可以附带长文"
		}
		input.RepostOfPostID = repost
		return input, ""
	}
	input.Location = registrationString(body["location"])
	input.MediaIDs = postNumberArray(postBodyField(body, "media_ids", "mediaIds"))
	input.Tags = postStringArray(postBodyField(body, "tag_names", "tagNames"))
	input.Mentions = postNumberArray(postBodyField(body, "mention_user_ids", "mentionUserIds"))
	// 三个引用字段彼此互斥，只允许指定其中一个以确定帖子类型（reply / repost / quote）。
	refs := []struct {
		primary, fallback string
		target            **int64
	}{
		{"reply_to_post_id", "replyToPostId", &input.ReplyToPostID},
		{"repost_of_post_id", "repostOfPostId", &input.RepostOfPostID},
		{"quoted_post_id", "quotedPostId", &input.QuotedPostID},
	}
	count := 0
	for _, ref := range refs {
		id, ok := optionalCommentParent(postBodyField(body, ref.primary, ref.fallback))
		if !ok {
			return input, "id 参数错误"
		}
		*ref.target = id
		if id != nil {
			count++
		}
	}
	if count > 1 {
		return input, "引用字段只能传一个"
	}
	if value, present := body["poll"]; present {
		if count != 0 {
			return input, "只有普通帖子可以附带投票"
		}
		poll, err := parsePostPollCreation(value)
		if err != nil {
			return input, "poll 参数错误"
		}
		input.Poll = poll
	}
	if value, present := body["markdown"]; present {
		if count != 0 {
			return input, "只有普通帖子可以附带长文"
		}
		markdown, err := parsePostMarkdown(value)
		if err != nil {
			return input, "markdown 参数错误"
		}
		input.Markdown = markdown
	}
	// 非转发帖允许纯媒体发帖，但正文全空白且无媒体时拒绝提交。
	if input.RepostOfPostID == nil && strings.TrimFunc(input.Content, jsTrimSpace) == "" && len(input.MediaIDs) == 0 {
		return input, "content 不能为空"
	}
	return input, ""
}

// postBodyField 优先读取主字段名（snake_case），键缺失时回退到兼容别名（camelCase）。
func postBodyField(body map[string]interface{}, primary, fallback string) interface{} {
	if value, found := body[primary]; found {
		return value
	}
	return body[fallback]
}

// postArray 统一解包 JSON 数组与 URL 表单多值字段（[]string）。
func postArray(value interface{}) []interface{} {
	switch values := value.(type) {
	case []interface{}:
		return values
	case []string: // Repeated URL-encoded fields, as returned by readLoginBody.
		out := make([]interface{}, len(values))
		for i, value := range values {
			out[i] = value
		}
		return out
	default:
		return nil
	}
}

// postStringArray 将数组元素转为字符串并按 JS 空白规则裁剪，忽略空白项。
func postStringArray(value interface{}) []string {
	result := []string{}
	for _, item := range postArray(value) {
		if text := strings.TrimFunc(registrationString(item), jsTrimSpace); text != "" {
			result = append(result, text)
		}
	}
	return result
}

// postNumberArray 提取数组中的所有有限数值元素，跳过非法、NaN 或 Infinity 项。
func postNumberArray(value interface{}) []float64 {
	result := []float64{}
	for _, item := range postArray(value) {
		if number, ok := postNullableNumber(item); ok {
			result = append(result, number)
		}
	}
	return result
}

// postNullableNumber 复刻 Nuxt / JavaScript Number() 的有限数解析规则：
// 支持十进制与 0x/0b/0o 进制字符串，纯空白非空串按 JS 规则得 0，不提前截断小数以防误命中其他整型 ID。
// Preserve Nuxt's finite Number conversion; do not truncate fractions into different IDs.
func postNullableNumber(value interface{}) (float64, bool) {
	var number float64
	switch v := value.(type) {
	case float64:
		number = v
	case string:
		if v == "" {
			return 0, false
		}
		text := strings.TrimFunc(v, jsTrimSpace)
		if text == "" {
			return 0, true
		}
		// 兼容 JS 支持的二进制（0b）、八进制（0o）与十六进制（0x）数字字面量。
		if radixNumber.MatchString(text) {
			radix := 16
			switch text[1] {
			case 'b', 'B':
				radix = 2
			case 'o', 'O':
				radix = 8
			}
			n, ok := new(big.Int).SetString(text[2:], radix)
			if !ok {
				return 0, false
			}
			number, _ = new(big.Float).SetInt(n).Float64()
		} else if decimalNumber.MatchString(text) {
			n, err := strconv.ParseFloat(text, 64)
			if err != nil && !errors.Is(err, strconv.ErrRange) {
				return 0, false
			}
			number = n
		} else {
			return 0, false
		}
	default:
		return 0, false
	}
	return number, !math.IsInf(number, 0) && !math.IsNaN(number)
}
