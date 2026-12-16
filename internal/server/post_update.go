// 本文件实现普通帖子编辑的 HTTP 入口、请求体字段解析校验与响应水合。
// 实际数据库事务更新由 post_update_transaction.go 完成；本文件负责将各类领域错误映射为规范 HTTP 状态码。
package server

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// PostUpdateInput 以指针字段表达局部更新语义：字段为 nil 表示客户端未传入、保持原值；
// markdown 为非 nil 但其 body 为 nil 时表示显式移除帖子附带的长文。
type PostUpdateInput struct {
	Content    *string    `json:"content,omitempty"`
	Visibility *string    `json:"visibility,omitempty"`
	Language   *string    `json:"language,omitempty"`
	Location   *string    `json:"location,omitempty"`
	MediaIDs   *[]float64 `json:"media_ids,omitempty"`
	Tags       *[]string  `json:"tag_names,omitempty"`
	Mentions   *[]float64 `json:"mention_user_ids,omitempty"`
	markdown   *postMarkdownEdit
}

// postLanguagePattern 约束帖子语言代码为小写 ISO-639-1 及可选地区/文字子标签（如 zh、en-us）。
var postLanguagePattern = regexp.MustCompile(`^[a-z]{2}(-[a-z0-9]{2,7})?$`)

// readPostUpdateInput 解析并校验编辑请求体中的显式字段，兼容 snake_case 与 camelCase 键名；
// 校验失败时在第二个返回值中返回面向用户的中文错误提示。
func readPostUpdateInput(body map[string]interface{}) (PostUpdateInput, string) {
	input := PostUpdateInput{}
	if value, present := body["markdown"]; present {
		// 显式传入 markdown: null 表示清空长文；非 null 时按长文规则校验正文。
		input.markdown = &postMarkdownEdit{}
		if value != nil {
			markdown, err := parsePostMarkdown(value)
			if err != nil {
				return input, "markdown 参数错误"
			}
			input.markdown.body = markdown
		}
	}
	if value, present := body["content"]; present {
		v := registrationString(value)
		input.Content = &v
	}
	if value, present := body["visibility"]; present {
		v := registrationString(value)
		switch v {
		case "public", "followers", "mentioned", "private":
			input.Visibility = &v
		default:
			return input, "visibility 参数错误"
		}
	}
	if value, present := body["language"]; present {
		v := strings.ToLower(strings.TrimFunc(registrationString(value), jsTrimSpace))
		if v == "" {
			v = "zh"
		}
		if !postLanguagePattern.MatchString(v) {
			return input, "language 参数错误"
		}
		input.Language = &v
	}
	if value, present := body["location"]; present {
		v := registrationString(value)
		input.Location = &v
	}
	// 媒体、标签与提及数组均兼容后端下划线与前端驼峰两种命名。
	if postHasField(body, "media_ids", "mediaIds") {
		v := postNumberArray(postBodyField(body, "media_ids", "mediaIds"))
		input.MediaIDs = &v
	}
	if postHasField(body, "tag_names", "tagNames") {
		v := postStringArray(postBodyField(body, "tag_names", "tagNames"))
		input.Tags = &v
	}
	if postHasField(body, "mention_user_ids", "mentionUserIds") {
		v := postNumberArray(postBodyField(body, "mention_user_ids", "mentionUserIds"))
		input.Mentions = &v
	}
	return input, ""
}
// postHasField 检查请求 JSON 对象中是否包含主字段名或兼容别名。
func postHasField(body map[string]interface{}, primary, fallback string) bool {
	_, a := body[primary]
	_, b := body[fallback]
	return a || b
}

// postUpdateStore 组合帖子原子更新与详情回读能力，用于更新后返回完整水合视图。
type postUpdateStore interface {
	postDetailStore
	UpdatePostAtomic(context.Context, int64, int64, PostUpdateInput) error
}

var _ postUpdateStore = OracleSessions{}

// updatePost 处理普通帖子编辑请求：
// 1. 鉴权并解析帖子 ID 及 JSON 请求体；
// 2. 执行原子更新并将各类权限/资源/Schema 错误转换为对应的 HTTP 响应；
// 3. 更新成功后重新查询并水合帖子详情返回给调用方。
func updatePost(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, raw string) {
	actor, id, ok := interactionIdentity(w, r, codec, repository, raw)
	if !ok {
		return
	}
	body, ok := readPostCreateBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	input, message := readPostUpdateInput(body)
	if message != "" {
		respond(w, 400, 40001, message, nil)
		return
	}
	store, ok := repository.(postUpdateStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if err := store.UpdatePostAtomic(r.Context(), actor, id, input); err != nil {
		// 按业务错误类型精准映射状态码；编辑历史不可用复用 bookmarkJSONWriter 的 503 响应格式。
		switch {
		case errors.Is(err, errPostRevisionsUnavailable):
			bookmarkJSONWriter{w, r.URL.EscapedPath()}.writeError(503, 50301, "编辑历史暂不可用")
		case errors.Is(err, errPublishForbidden):
			respond(w, 403, 40301, publishPolicy.Message, nil)
		case errors.Is(err, errPostReferenceUnavailable):
			respond(w, 404, 40401, "帖子不存在", nil)
		case errors.Is(err, errPostUpdateNotOwner):
			respond(w, 422, 42201, "只能修改自己的帖子", nil)
		case errors.Is(err, errPostUpdateMedia):
			respond(w, 400, 40001, "附件不存在或无权使用", nil)
		case errors.Is(err, errPostContentEmpty):
			respond(w, 400, 40001, "content 不能为空", nil)
		case errors.Is(err, errPostMarkdownInvalid), errors.Is(err, errPostMarkdownUnavailable):
			failure := postMarkdownFailure(err)
			respond(w, failure.status, failure.status*100+1, failure.message, nil)
		default:
			respond(w, 500, 50001, "服务器内部错误", nil)
		}
		return
	}
	post, found, err := store.ReadVisiblePost(r.Context(), &actor, id)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 404, 40401, "帖子不存在", nil)
		return
	}
	post, failure := hydratePost(r.Context(), store, &actor, post, config.Storage)
	if failure != nil {
		respond(w, failure.status, failure.status*100+1, failure.message, nil)
		return
	}
	respond(w, 200, 200, "post updated", post)
}
