// 本文件实现知识问答的候选来源发现逻辑：
// 支持优先查询外部索引服务（仅在瞬时失败且显式开启 lexical 降级时回退到词法搜索），
// 以及直接通过 Oracle 与内置条款目录对多类型知识源进行权限过滤词法召回，并采用轮询交错合并保证各类型均衡。
package server

import (
	"context"
	"database/sql"
	"os"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// knowledgeDiscoveryReader 定义按内容类型与关键词执行知识发现查询的读取接口。
type knowledgeDiscoveryReader interface {
	search(context.Context, int64, string, string, int) ([]knowledgeSource, error)
}

// discoverKnowledge 在默认公开知识范围内检索五类来源（帖子、评论、条款、群帖、群评）。
func discoverKnowledge(ctx context.Context, reader knowledgeDiscoveryReader, viewer int64, query string, limit int) ([]knowledgeSource, error) {
	return discoverKnowledgeByKinds(ctx, reader, viewer, query, limit, []string{"post", "comment", "terms", "group_post", "group_comment"})
}

// discoverKnowledgeByKinds 对指定来源类型列表依次执行关键词召回、字段与编码校验及版本号补全，
// 最后按轮询（round-robin）顺序交错合并结果至多 limit 条，避免单一类型挤占全部召回名额。
func discoverKnowledgeByKinds(ctx context.Context, reader knowledgeDiscoveryReader, viewer int64, query string, limit int, kinds []string) ([]knowledgeSource, error) {
	if viewer <= 0 || viewer > 9007199254740991 || !utf8.ValidString(query) || limit < 1 || limit > 20 {
		return nil, errKnowledgeInvalid
	}
	// 清洗查询串并拒绝空串、超长串及 ASCII 控制字符。
	term := strings.TrimFunc(query, jsTrimSpace)
	if term == "" || len(term) > 256 || strings.IndexFunc(term, func(r rune) bool { return r <= 0x1f || r == 0x7f }) >= 0 {
		return nil, errKnowledgeInvalid
	}
	lists := make([][]knowledgeSource, 0, len(kinds))
	for _, kind := range kinds {
		rows, err := reader.search(ctx, viewer, kind, term, limit)
		if err != nil || len(rows) > limit {
			return nil, errSessionStore
		}
		valid := make([]knowledgeSource, 0, len(rows))
		seen := make(map[int64]bool)
		for _, row := range rows {
			// 严校验来源类型、ID 边界、定位字段合法性、条款版本格式、同类型去重及 UTF-8 完整性。
			if row.Kind != kind || !validKnowledgeID(row.ID) || !validKnowledgeLocation(kind, row.ID, row.PostID, row.GroupID) ||
				(kind == "terms" && (row.ID > 8 || !knowledgeVersion.MatchString(row.Version))) ||
				seen[row.ID] || !utf8.ValidString(row.Content) {
				return nil, errSessionStore
			}
			seen[row.ID] = true
			// 忽略空内容及非文档类的超长内容行，防止撑爆后续上下文。
			if row.Content == "" || (kind != knowledgeDocKind && len(row.Content) > 65536) {
				continue
			}
			// 条款与群文档自带权威版本摘要，帖子与评论需按内容实时计算 SHA-256 版本号。
			if kind != "terms" && kind != knowledgeDocKind {
				row.Version = knowledgeSourceVersion(kind, row.ID, row.PostID, row.Content)
			}
			valid = append(valid, row)
		}
		lists = append(lists, valid)
	}
	// 轮询交错合并各类召回列表，保证每种来源都有机会进入最终候选集。
	result := make([]knowledgeSource, 0, limit)
	for i := 0; i < limit && len(result) < limit; i++ {
		for _, list := range lists {
			if i < len(list) && len(result) < limit {
				result = append(result, list[i])
			}
		}
	}
	return result, nil
}

// knowledgeDiscoverPostsSQL 检索当前查看者可见的公开活跃作者帖子，按 post_id 倒序匹配子串。
const knowledgeDiscoverPostsSQL = `SELECT p.post_id AS source_id,p.post_id AS post_id,p.content AS content FROM n_posts p JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1 WHERE p.post_id BETWEEN 1 AND :max_id AND p.visibility='public' AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1 AND DBMS_LOB.GETLENGTH(p.content) BETWEEN 1 AND 65536 AND DBMS_LOB.INSTR(p.content,:term)>0 ORDER BY p.post_id DESC FETCH FIRST :row_limit ROWS ONLY`

// knowledgeDiscoverCommentsSQL 检索公开帖子下的有效评论，额外排除查看者与评论作者存在双向拉黑的记录。
const knowledgeDiscoverCommentsSQL = `SELECT c.comment_id AS source_id,p.post_id AS post_id,c.content AS content FROM n_comments c JOIN n_posts p ON p.post_id=c.post_id JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1 JOIN n_users comment_author ON comment_author.user_id=c.user_id AND comment_author.is_active=1 WHERE c.comment_id BETWEEN 1 AND :max_id AND p.post_id BETWEEN 1 AND :max_id AND c.is_deleted=0 AND p.visibility='public' AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1 AND NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE (b.user_id=:viewer_id AND b.target_user_id=c.user_id) OR (b.target_user_id=:viewer_id AND b.user_id=c.user_id)) AND DBMS_LOB.GETLENGTH(c.content) BETWEEN 1 AND 65536 AND DBMS_LOB.INSTR(c.content,:term)>0 ORDER BY c.comment_id DESC FETCH FIRST :row_limit ROWS ONLY`

// search 针对指定类型执行词法检索：terms 类型从静态条款目录匹配并向数据库核验权威摘要，
// 其余类型路由到对应 Oracle 查询语句（群来源 SQL 从契约加载）。
func (r oracleKnowledgeReader) search(ctx context.Context, viewer int64, kind, term string, limit int) ([]knowledgeSource, error) {
	if kind == "terms" {
		raw := contracts.PublicTermsCatalog()
		catalog, err := parsePublicTermsCatalog(raw)
		if err != nil {
			return nil, errSessionStore
		}
		matches, err := discoverPublicTerms(catalog, term, limit)
		if err != nil {
			return nil, errSessionStore
		}
		// 仅在命中条款时向数据库核验当前权威条款目录摘要，避免未命中时产生多余查询。
		if len(matches) > 0 {
			if _, err = readPublicTermsAuthority(ctx, r.conn, viewer, raw); err != nil {
				return nil, errSessionStore
			}
		}
		result := make([]knowledgeSource, 0, len(matches))
		for _, row := range matches {
			result = append(result, knowledgeSource{Kind: "terms", ID: row.ID, Version: row.Version, Content: strings.Join(append([]string{row.Title}, row.Blocks...), "\n")})
		}
		return result, nil
	}
	var query string
	switch kind {
	case "post":
		query = knowledgeDiscoverPostsSQL
	case "comment":
		query = knowledgeDiscoverCommentsSQL
	case "group_post", "group_comment":
		query = groupKnowledgeQueries()["search_"+kind]
		if query == "" {
			return nil, errSessionStore
		}
	default:
		return nil, errKnowledgeInvalid
	}
	return queryKnowledgeSearch(ctx, r.conn, query, kind, limit, sql.Named("viewer_id", viewer), sql.Named("term", term), sql.Named("row_limit", limit), sql.Named("max_id", knowledgeMaxID))
}

// queryKnowledgeSearch 执行知识发现 SQL 并扫描结果集，群来源额外读取 group_id 列；
// 严格防卫数据库返回行数超过 limit，并显式校验 rows.Err 与 rows.Close。
func queryKnowledgeSearch(ctx context.Context, conn knowledgeQueryer, query, kind string, limit int, args ...any) ([]knowledgeSource, error) {
	rows, err := conn.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, errSessionStore
	}
	defer rows.Close()
	result := make([]knowledgeSource, 0, limit)
	for rows.Next() {
		row := knowledgeSource{Kind: kind}
		if len(result) >= limit {
			return nil, errSessionStore
		}
		var scanErr error
		if isGroupKnowledgeKind(kind) {
			scanErr = rows.Scan(&row.ID, &row.PostID, &row.Content, &row.GroupID)
		} else {
			scanErr = rows.Scan(&row.ID, &row.PostID, &row.Content)
		}
		if scanErr != nil {
			return nil, errSessionStore
		}
		result = append(result, row)
	}
	if rows.Err() != nil || rows.Close() != nil {
		return nil, errSessionStore
	}
	return result, nil
}

// Callers must authenticate the viewer before passing their identity.
// discoverKnowledgeSources 优先请求外部索引服务；仅在发生瞬时故障且显式配置
// AI_KNOWLEDGE_INDEX_FALLBACK=lexical（同时上下文未取消）时回退到本地词法检索，否则 fail-closed。
func (s OracleSessions) discoverKnowledgeSources(ctx context.Context, viewer int64, query string, limit int) ([]knowledgeSource, error) {
	if address := os.Getenv("AI_KNOWLEDGE_INDEX_URL"); address != "" {
		indexed, indexErr := discoverIndexedKnowledge(ctx, viewer, address, query, limit)
		if indexErr != errKnowledgeIndexTransient {
			return indexed, indexErr
		}
		if os.Getenv("AI_KNOWLEDGE_INDEX_FALLBACK") != "lexical" || ctx.Err() != nil {
			return nil, errKnowledgeProvider
		}
	}
	return s.discoverLexicalKnowledgeSources(ctx, viewer, query, limit)
}

// discoverLexicalKnowledgeSources 借用独立数据库连接执行公共范围词法发现，并在关闭连接失败时清除结果以防部分状态泄漏。
func (s OracleSessions) discoverLexicalKnowledgeSources(ctx context.Context, viewer int64, query string, limit int) (result []knowledgeSource, err error) {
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
	return discoverKnowledge(ctx, oracleKnowledgeReader{conn}, viewer, query, limit)
}
