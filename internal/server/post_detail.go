// 本文件实现帖子详情读取端点（getPostDetail）、详情/列表/发帖共用的帖子水合管道（hydratePost）
// 以及媒体资源多规格预览 URL 归一化逻辑（normalizePostMedia）。
// 支持匿名访问公开帖子与登录态读取浏览者交互状态；仅详情端点在成功水合后递增帖子阅读计数。
package server

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// mediaVariants 描述就绪态图片媒体的三档渐进式加载地址（缩略图、中等尺寸、原图）。
type mediaVariants struct {
	Thumb    string `json:"thumb"`
	Medium   string `json:"medium"`
	Original string `json:"original"`
}

// PostMedia 表示帖子关联的单条媒体资源 DTO；mediumKey/originalKey 为内部存储键校验字段不对外序列化。
type PostMedia struct {
	BlurHash     string         `json:"blurhash,omitempty"`
	Variants     *mediaVariants `json:"variants,omitempty"`
	mediumKey    string
	originalKey  string
	MediaID      int64    `json:"media_id"`
	MediaType    string   `json:"media_type"`
	FileName     string   `json:"file_name"`
	PublicURL    string   `json:"public_url"`
	FileSize     int64    `json:"file_size"`
	MIMEType     string   `json:"mime_type"`
	Width        *float64 `json:"width"`
	Height       *float64 `json:"height"`
	Duration     *float64 `json:"duration"`
	ThumbnailURL *string  `json:"thumbnail_url"`
	AltText      *string  `json:"alt_text"`
	Description  *string  `json:"description"`
	Status       string   `json:"status"`
	CreatedAt    string   `json:"created_at"`
}

// PostStats 汇总帖子的点赞、评论、回复、转发、浏览数及综合互动分。
type PostStats struct {
	LikesCount      float64 `json:"likes_count"`
	CommentsCount   float64 `json:"comments_count"`
	RepliesCount    float64 `json:"replies_count"`
	RetweetsCount   float64 `json:"retweets_count"`
	ViewsCount      float64 `json:"views_count"`
	EngagementScore float64 `json:"engagement_score"`
}

// PostViewerState 表示当前浏览者针对该帖子的点赞、收藏与删除权限状态。
type PostViewerState struct {
	IsLiked      bool `json:"is_liked"`
	IsBookmarked bool `json:"is_bookmarked"`
	CanDelete    bool `json:"can_delete"`
}

// PostDetail 是帖子详情、信息流列表与发帖接口统一返回的完整帖子结构。
type PostDetail struct {
	PostID         int64           `json:"post_id"`
	Author         PublicUser      `json:"author"`
	Content        string          `json:"content"`
	PostType       string          `json:"post_type"`
	Visibility     string          `json:"visibility"`
	Language       string          `json:"language"`
	Location       string          `json:"location"`
	ReplyToPostID  *int64          `json:"reply_to_post_id"`
	RepostOfPostID *int64          `json:"repost_of_post_id"`
	QuotedPostID   *int64          `json:"quoted_post_id"`
	Media          []PostMedia     `json:"media"`
	Tags           []string        `json:"tags"`
	Mentions       []PublicUser    `json:"mentions"`
	Stats          PostStats       `json:"stats"`
	ViewerState    PostViewerState `json:"viewer_state"`
	CreatedAt      string          `json:"created_at"`
	UpdatedAt      string          `json:"updated_at"`
	Poll           *postPoll       `json:"poll,omitempty"`
	Markdown       *string         `json:"markdown,omitempty"`
}

// postDetailStore 抽象帖子主记录及关联作者、媒体、标签、提及和阅读数递增所需的仓储接口。
type postDetailStore interface {
	ReadVisiblePost(context.Context, *int64, int64) (PostDetail, bool, error)
	ReadPostAuthor(context.Context, *int64, int64) (PublicUser, bool, error)
	CheckMediaSchema(context.Context) error
	ReadPostMedia(context.Context, int64) ([]PostMedia, error)
	ReadPostTags(context.Context, int64) ([]string, error)
	ReadPostMentions(context.Context, *int64, int64) ([]PublicUser, error)
	IncrementPostViews(context.Context, int64) error
}

// postSegment 提取 /api/v2/posts/<segment> 的单段后缀，排除嵌套子路径以及静态路由 "trending"。
func postSegment(path string) (string, bool) {
	const prefix = "/api/v2/posts/"
	if !strings.HasPrefix(path, prefix) {
		return "", false
	}
	id := strings.TrimPrefix(path, prefix)
	return id, id != "" && !strings.Contains(id, "/") && id != "trending"
}

// getPostDetail 处理 GET /api/v2/posts/{id} 请求：
// 支持匿名查看公开帖（但非数字段匿名请求先返回 401 以保护私有子路由语义）与登录态查看；
// 完整水合帖子所有关联字段后递增一次阅读量并返回。
func getPostDetail(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, raw string) {
	w.Header().Set("Cache-Control", "private, no-store")
	token := accessToken(r)
	var viewer *int64
	if token == "" {
		// 匿名访问仅放行合法数字 ID 段，非数字路径段统一按未登录 401 响应。
		if !publicID.MatchString(raw) {
			respond(w, 401, 40101, "请先登录", nil)
			return
		}
	} else {
		claims, err := codec.Verify(token, auth.Access)
		if err != nil {
			respond(w, 401, 40101, "Token无效或已过期", nil)
			return
		}
		if n, err := repository.Touch(r.Context(), claims); err != nil || n != 1 {
			respond(w, 401, 40101, "Token无效或已过期", nil)
			return
		}
		viewer = &claims.UserID
	}
	decoded, err := url.PathUnescape(raw)
	if err != nil || !publicID.MatchString(decoded) {
		respond(w, 400, 40001, "id 参数错误", nil)
		return
	}
	id, err := strconv.ParseInt(decoded, 10, 64)
	if err != nil || id > 9007199254740991 {
		respond(w, 400, 40001, "id 参数错误", nil)
		return
	}
	store, ok := repository.(postDetailStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	post, found, err := store.ReadVisiblePost(r.Context(), viewer, id)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 404, 40401, "帖子不存在", nil)
		return
	}
	post, failure := hydratePost(r.Context(), store, viewer, post, config.Storage)
	if failure != nil {
		respond(w, failure.status, failure.status*100+1, failure.message, nil)
		return
	}
	// 仅在详情水合完全成功后才递增阅读量，避免错误请求或列表展示虚增 views_count。
	if err = store.IncrementPostViews(r.Context(), id); err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	respond(w, 200, 200, "success", post)
}

// postFailure 封装帖子水合与草稿/投票/长文子模块的 HTTP 状态码与用户提示文案。
// Shared mapper for list and detail; only detail increments the view counter.
type postFailure struct {
	status  int
	message string
}

// hydratePost 按固定顺序补全帖子的作者资料、媒体列表（含 URL 与多规格预览校验）、标签、@提及列表，
// 以及按接口能力断言可选加载的投票（postPollHydrator）和长文（postMarkdownHydrator）。
func hydratePost(ctx context.Context, store postDetailStore, viewer *int64, post PostDetail, storage StorageURLPolicy) (PostDetail, *postFailure) {
	author, found, err := store.ReadPostAuthor(ctx, viewer, post.Author.UserID)
	if err != nil {
		return post, &postFailure{500, "服务器内部错误"}
	}
	if !found {
		return post, &postFailure{404, "用户不存在"}
	}
	author.AvatarURL, err = normalizeAvatarURL(storage, author.AvatarURL)
	if err != nil {
		return post, &postFailure{500, "服务器内部错误"}
	}
	post.Author = author
	// 读取媒体前先确认媒体表结构就绪，未就绪时统一返回 503 降级。
	if err = store.CheckMediaSchema(ctx); err != nil {
		return post, &postFailure{503, "服务暂不可用，请稍后重试。"}
	}
	post.Media, err = store.ReadPostMedia(ctx, post.PostID)
	if err != nil {
		return post, &postFailure{500, "服务器内部错误"}
	}
	for i := range post.Media {
		if err := normalizePostMedia(storage, &post.Media[i]); err != nil {
			return post, &postFailure{500, "服务器内部错误"}
		}
	}
	post.Tags, err = store.ReadPostTags(ctx, post.PostID)
	if err != nil {
		return post, &postFailure{500, "服务器内部错误"}
	}
	post.Mentions, err = store.ReadPostMentions(ctx, viewer, post.PostID)
	if err != nil {
		return post, &postFailure{500, "服务器内部错误"}
	}
	for i := range post.Mentions {
		post.Mentions[i].AvatarURL, err = normalizeAvatarURL(storage, post.Mentions[i].AvatarURL)
		if err != nil {
			return post, &postFailure{500, "服务器内部错误"}
		}
	}
	// 通过可选接口断言按需挂载投票与长文内容，保持对精简测试桩与旧版仓储的兼容。
	if polls, ok := store.(postPollHydrator); ok {
		post.Poll, err = polls.ReadAttachedPostPoll(ctx, viewer, post.PostID)
		if err != nil {
			return post, postPollFailure(err)
		}
	}
	if markdown, ok := store.(postMarkdownHydrator); ok {
		post.Markdown, err = markdown.ReadAttachedPostMarkdown(ctx, post.PostID)
		if err != nil {
			return post, postMarkdownFailure(err)
		}
	}
	return post, nil
}

// normalizePostMedia 规整单条媒体的公开访问地址与渐进式预览集（BlurHash + thumb/medium/original）：
// 1. 私有媒体代理路径保留原路径并清空缩略图/变体，防止绕过鉴权暴露存储路径；
// 2. 公开媒体仅在状态为 ready 且原图/缩略图/中图存储键通过 validPreviewSet 一致性校验时才下发 BlurHash 与 Variants。
func normalizePostMedia(storage StorageURLPolicy, media *PostMedia) error {
	hash := media.BlurHash
	media.BlurHash, media.Variants = "", nil
	// 私有媒体走受鉴权内容代理接口，直接短路返回并不输出公开缩略图或直链变体。
	if media.MediaID > 0 && media.PublicURL == privateMediaContentPath(media.MediaID) {
		media.ThumbnailURL = nil
		return nil
	}
	public, err := normalizeAvatarURL(storage, media.PublicURL)
	if err != nil {
		return err
	}
	media.PublicURL = public
	if media.ThumbnailURL == nil || *media.ThumbnailURL == "" {
		media.ThumbnailURL = nil
		return nil
	}
	// 存在 BlurHash 或中图键时严格核对预览组完整性；任一键不匹配或未就绪则撤回缩略图，回退为原图展示。
	if hash != "" || media.mediumKey != "" {
		thumb, err := mediaManagedKey(storage, *media.ThumbnailURL)
		original, origErr := mediaManagedKey(storage, public)
		if err != nil || origErr != nil || original != media.originalKey || media.Status != "ready" ||
			!validPreviewSet(media.originalKey, thumb, media.mediumKey, hash) {
			media.ThumbnailURL = nil
			return nil
		}
	}
	thumbnail, err := normalizeAvatarURL(storage, *media.ThumbnailURL)
	if err != nil {
		return err
	}
	media.ThumbnailURL = &thumbnail
	if hash != "" {
		medium, e := normalizeAvatarURL(storage, "/storage/"+media.mediumKey)
		if e != nil {
			return e
		}
		media.BlurHash = hash
		media.Variants = &mediaVariants{thumbnail, medium, public}
	}
	return nil
}
