// AI 知识源的数据模型、内容版本指纹计算、候选引用校验与权威回源（hydration）实现。
// 支持公开帖子、公开评论、社区条款目录以及群帖/群评论等知识载体，
// 通过内联可见性/拉黑 SQL 过滤与 64 位 SHA-256 Version 比对保证推理与历史回读不泄露越权或已变更资料。
package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// 知识源校验错误、64 位十六进制内容版本正则以及允许的最大源 ID 上限。
var errKnowledgeInvalid = errors.New("invalid knowledge source")
var knowledgeVersion = regexp.MustCompile(`^[0-9a-f]{64}$`)

const knowledgeMaxID int64 = 999999999999999

// knowledgeCandidate 表示单个知识源的轻量版本引用（用于回源校验与消息持久化依赖记录）。
type knowledgeCandidate struct {
	Kind     string `json:"kind"`
	ID       int64  `json:"id"`
	Version  string `json:"version"`
	GroupID  int64  `json:"-"`
	Revision int64  `json:"-"`
}

// knowledgeSource 表示已水化的完整知识条目，含正文内容、内容版本哈希及可选索引分块位置。
type knowledgeSource struct {
	Kind     string `json:"kind"`
	ID       int64  `json:"id"`
	PostID   int64  `json:"post_id,omitempty"`
	GroupID  int64  `json:"group_id,omitempty"`
	Content  string `json:"content"`
	Version  string `json:"version"`
	Chunk    *int   `json:"-"`
	Revision int64  `json:"-"`
	Title    string `json:"-"`
	indexed  bool
}

// knowledgeReader 抽象按单条候选引用回源读取当前权威内容的接口。
type knowledgeReader interface {
	get(context.Context, int64, knowledgeCandidate) (knowledgeSource, bool, error)
}

// knowledgeSourceVersion 使用固定协议前缀与空字节分隔符拼接类型、ID、帖子 ID 及正文后求 SHA-256，
// 生成防篡改内容版本指纹，用于检测知识源是否发生修改。
func knowledgeSourceVersion(kind string, id, postID int64, content string) string {
	h := sha256.New()
	fmt.Fprintf(h, "neko-ai-source-v1\x00%s\x00%d\x00%d\x00", kind, id, postID)
	h.Write([]byte(content))
	return hex.EncodeToString(h.Sum(nil))
}

// validKnowledgeID 判断知识源主键或关联 ID 落在 [1, knowledgeMaxID] 合法正整数区间。
func validKnowledgeID(id int64) bool { return id > 0 && id <= knowledgeMaxID }

// isGroupKnowledgeKind 判断知识源类型是否属于群内帖子或群内评论。
func isGroupKnowledgeKind(kind string) bool {
	return kind == "group_post" || kind == "group_comment"
}

// validKnowledgeLocation 校验不同知识类型下 (id, postID, groupID) 的定位不变量：
// 文档仅关联 groupID、条款两者皆 0、帖子要求 id == postID、群知识要求有效 groupID。
func validKnowledgeLocation(kind string, id, postID, groupID int64) bool {
	if kind == knowledgeDocKind {
		return postID == 0 && validKnowledgeID(groupID)
	}
	if kind == "terms" {
		return postID == 0 && groupID == 0
	}
	if !validKnowledgeID(postID) || ((kind == "post" || kind == "group_post") && id != postID) {
		return false
	}
	if isGroupKnowledgeKind(kind) {
		return groupID > 0 && groupID <= maxKnowledgeGroupID
	}
	return groupID == 0
}

// groupKnowledgeQueries 懒加载解析嵌入的群知识源 SQL 映射（按 group_post / group_comment 索引）。
var groupKnowledgeQueries = sync.OnceValue(func() map[string]string {
	var queries map[string]string
	if json.Unmarshal([]byte(contracts.AIGroupKnowledgeSource), &queries) != nil {
		return nil
	}
	return queries
})

// validateKnowledgeCandidates 校验查看者 ID、候选上限（20 条）、各类知识源的专属字段约束、
// 版本哈希格式及 (kind, id) 唯一性。
func validateKnowledgeCandidates(viewer int64, candidates []knowledgeCandidate) error {
	if viewer <= 0 || viewer > 9007199254740991 || len(candidates) > 20 {
		return errKnowledgeInvalid
	}
	seen := make(map[string]bool, len(candidates))
	for _, c := range candidates {
		validKind := c.Kind == "post" || c.Kind == "comment" || c.Kind == "terms" || isGroupKnowledgeKind(c.Kind)
		validKind = (validKind && c.GroupID == 0 && c.Revision == 0) ||
			(c.Kind == knowledgeDocKind && validKnowledgeLocation(c.Kind, c.ID, 0, c.GroupID) && validKnowledgeID(c.Revision))
		if !validKind || !validKnowledgeID(c.ID) || (c.Kind == "terms" && c.ID > 8) || !knowledgeVersion.MatchString(c.Version) {
			return errKnowledgeInvalid
		}
		key := fmt.Sprintf("%s:%d", c.Kind, c.ID)
		if seen[key] {
			return errKnowledgeInvalid
		}
		seen[key] = true
	}
	return nil
}

// hydrateKnowledge 逐条回源查询候选知识源，校验位置不变量、内容 UTF-8 合法性与长度上限，
// 并核验群文档归属/修订号及其他类型的 SHA-256 Version；仅返回仍可见且版本精确匹配的条目。
func hydrateKnowledge(ctx context.Context, reader knowledgeReader, viewer int64, candidates []knowledgeCandidate) ([]knowledgeSource, error) {
	if err := validateKnowledgeCandidates(viewer, candidates); err != nil {
		return nil, err
	}
	result := make([]knowledgeSource, 0, len(candidates))
	for _, c := range candidates {
		row, found, err := reader.get(ctx, viewer, c)
		if err != nil {
			return nil, errSessionStore
		}
		if !found {
			continue
		}
		if row.Kind != c.Kind || row.ID != c.ID || !validKnowledgeLocation(row.Kind, row.ID, row.PostID, row.GroupID) || !utf8.ValidString(row.Content) {
			return nil, errSessionStore
		}
		if row.Content == "" || (c.Kind != knowledgeDocKind && len(row.Content) > 65536) {
			continue
		}
		version := row.Version
		if c.Kind == knowledgeDocKind && (c.GroupID != row.GroupID || c.Revision != row.Revision) {
			continue
		}
		// 条款与群文档由数据源直接提供版本哈希；帖子与评论按实时回源正文重新计算指纹以检测编辑变更。
		if c.Kind != "terms" && c.Kind != knowledgeDocKind {
			version = knowledgeSourceVersion(c.Kind, c.ID, row.PostID, row.Content)
		}
		if version == c.Version {
			row.Version = version
			result = append(result, row)
		}
	}
	return result, nil
}

// 公开帖子与评论的权威回源 SQL：内联作者活跃态、未删除、公开可见性、正文长度、fn_can_view_post 权限以及双向拉黑过滤。
const knowledgePostSQL = `SELECT p.post_id AS source_id,p.post_id AS post_id,p.content AS content FROM n_posts p JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1 WHERE p.post_id=:source_id AND p.post_id BETWEEN 1 AND :max_id AND p.visibility='public' AND p.is_deleted=0 AND DBMS_LOB.GETLENGTH(p.content) BETWEEN 1 AND 65536 AND fn_can_view_post(:viewer_id,p.post_id)=1`
const knowledgeCommentSQL = `SELECT c.comment_id AS source_id,p.post_id AS post_id,c.content AS content FROM n_comments c JOIN n_posts p ON p.post_id=c.post_id JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1 JOIN n_users comment_author ON comment_author.user_id=c.user_id AND comment_author.is_active=1 WHERE c.comment_id=:source_id AND p.post_id BETWEEN 1 AND :max_id AND c.is_deleted=0 AND DBMS_LOB.GETLENGTH(c.content) BETWEEN 1 AND 65536 AND p.visibility='public' AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1 AND NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE (b.user_id=:viewer_id AND b.target_user_id=c.user_id) OR (b.target_user_id=:viewer_id AND b.user_id=c.user_id))`

// knowledgeQueryer 最小化抽象 sql.Conn / sql.Tx 共有的 QueryContext 方法。
type knowledgeQueryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// oracleKnowledgeReader 以无锁模式从 Oracle 及嵌入式条款目录回源读取知识源。
type oracleKnowledgeReader struct{ conn knowledgeQueryer }

// Only use on an active transaction whose commit or rollback releases the lock.
// lockedKnowledgeReader 在写事务中以加锁模式复核条款权威源，防止提交期间条款切换。
type lockedKnowledgeReader struct{ conn knowledgeQueryer }

// get 以加锁模式执行知识源回源读取。
func (r lockedKnowledgeReader) get(ctx context.Context, viewer int64, c knowledgeCandidate) (knowledgeSource, bool, error) {
	return (oracleKnowledgeReader{r.conn}).getMode(ctx, viewer, c, true)
}

// get 以无锁只读模式执行知识源回源读取。
func (r oracleKnowledgeReader) get(ctx context.Context, viewer int64, c knowledgeCandidate) (knowledgeSource, bool, error) {
	return r.getMode(ctx, viewer, c, false)
}

// getMode 根据候选类型路由至嵌入式条款目录（带权威版本校验）或对应 Oracle SQL 查询。
func (r oracleKnowledgeReader) getMode(ctx context.Context, viewer int64, c knowledgeCandidate, lock bool) (knowledgeSource, bool, error) {
	if c.Kind == "terms" {
		raw := contracts.PublicTermsCatalog()
		if _, err := readPublicTermsAuthorityMode(ctx, r.conn, viewer, raw, lock); err != nil {
			return knowledgeSource{}, false, errSessionStore
		}
		catalog, err := parsePublicTermsCatalog(raw)
		if err != nil {
			return knowledgeSource{}, false, errSessionStore
		}
		rows, err := hydratePublicTerms(catalog, []publicTermsReference{{Kind: "terms", ID: c.ID, Version: c.Version}})
		if err != nil {
			return knowledgeSource{}, false, errSessionStore
		}
		if len(rows) == 0 {
			return knowledgeSource{}, false, nil
		}
		content := strings.Join(append([]string{rows[0].Title}, rows[0].Blocks...), "\n")
		return knowledgeSource{Kind: "terms", ID: rows[0].ID, Version: rows[0].Version, Content: content}, true, nil
	}
	var query string
	switch c.Kind {
	case "post":
		query = knowledgePostSQL
	case "comment":
		query = knowledgeCommentSQL
	case "group_post", "group_comment":
		query = groupKnowledgeQueries()[c.Kind]
		if query == "" {
			return knowledgeSource{}, false, errSessionStore
		}
	default:
		return knowledgeSource{}, false, errKnowledgeInvalid
	}
	return queryKnowledgeSource(ctx, r.conn, query, c.Kind, sql.Named("source_id", c.ID), sql.Named("viewer_id", viewer), sql.Named("max_id", knowledgeMaxID))
}

// queryKnowledgeSource 执行单条知识源查询，严格要求结果集至多 1 行（出现重复行即视为存储异常）。
func queryKnowledgeSource(ctx context.Context, conn knowledgeQueryer, query, kind string, args ...any) (knowledgeSource, bool, error) {
	rows, err := conn.QueryContext(ctx, query, args...)
	if err != nil {
		return knowledgeSource{}, false, errSessionStore
	}
	defer rows.Close()
	if !rows.Next() {
		if rows.Err() != nil {
			return knowledgeSource{}, false, errSessionStore
		}
		if rows.Close() != nil {
			return knowledgeSource{}, false, errSessionStore
		}
		return knowledgeSource{}, false, nil
	}
	result := knowledgeSource{Kind: kind}
	var scanErr error
	if isGroupKnowledgeKind(kind) {
		scanErr = rows.Scan(&result.ID, &result.PostID, &result.Content, &result.GroupID)
	} else {
		scanErr = rows.Scan(&result.ID, &result.PostID, &result.Content)
	}
	if scanErr != nil {
		return knowledgeSource{}, false, errSessionStore
	}
	if rows.Next() || rows.Err() != nil || rows.Close() != nil {
		return knowledgeSource{}, false, errSessionStore
	}
	return result, true, nil
}

// Callers must authenticate the viewer before passing their identity.
// hydrateKnowledgeSources 使用独立连接批量回源校验候选知识源，并确保连接关闭错误不被吞掉。
func (s OracleSessions) hydrateKnowledgeSources(ctx context.Context, viewer int64, candidates []knowledgeCandidate) (result []knowledgeSource, err error) {
	if err = validateKnowledgeCandidates(viewer, candidates); err != nil {
		return nil, err
	}
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return nil, errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			result = nil
			err = errSessionStore
		}
	}()
	return hydrateKnowledge(ctx, oracleKnowledgeReader{conn}, viewer, candidates)
}
